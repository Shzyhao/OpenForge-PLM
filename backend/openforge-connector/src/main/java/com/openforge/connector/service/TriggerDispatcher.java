package com.openforge.connector.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.common.api.BizException;
import com.openforge.common.tenant.TenantContext;
import com.openforge.connector.dto.InvokeResponse;
import com.openforge.connector.entity.ConnDefinition;
import com.openforge.connector.entity.ConnTriggerDlq;
import com.openforge.connector.mapper.ConnDefinitionMapper;
import com.openforge.connector.mapper.ConnTriggerDlqMapper;
import com.openforge.connector.spec.TriggerSpecs;
import lombok.extern.slf4j.Slf4j;
import org.slf4j.MDC;
import org.springframework.stereotype.Service;

import java.time.LocalDateTime;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * 触发执行分发（P2-2 §12.2）：EVENT/CRON 触发统一经此执行——失败即落 sys_connector_dlq
 * 应用级死信（对齐 B2 语义；broker %DLQ% 因幂等行先于业务插入实际不可达，见 AbstractEventConsumer）。
 * 调用方负责设置/清理 TenantContext（调度与消费线程跨租户逐连接器回填）。
 */
@Slf4j
@Service
public class TriggerDispatcher {

    private final ConnDefinitionMapper definitionMapper;
    private final ConnTriggerDlqMapper dlqMapper;
    private final ExecutionGateway executionGateway;
    private final ObjectMapper objectMapper;

    public TriggerDispatcher(ConnDefinitionMapper definitionMapper,
                             ConnTriggerDlqMapper dlqMapper,
                             ExecutionGateway executionGateway,
                             ObjectMapper objectMapper) {
        this.definitionMapper = definitionMapper;
        this.dlqMapper = dlqMapper;
        this.executionGateway = executionGateway;
        this.objectMapper = objectMapper;
    }

    /**
     * 事件分发：跨租户取 EVENT 触发的已发布连接器，按 topic+tag 匹配逐个执行。
     * 事件 payload 覆盖静态 params（事件数据为权威输入）。返回命中执行数。
     */
    public int dispatchEvent(String topic, String eventType, Map<String, Object> payload, String eventId) {
        return dispatchEvent(topic, eventType, payload, eventId, null);
    }

    /** 事件分发（2026-11-28 子代理审查实锤：EVENT 订阅跨租户广播——租户 A 的事件会带 A 的数据
     *  流入 B 租户订阅的同 topic 连接器）。按信封租户严格匹配；平台(0)连接器仅消费平台(0)事件。 */
    public int dispatchEvent(String topic, String eventType, Map<String, Object> payload,
                             String eventId, Long tenantId) {
        List<ConnDefinition> triggers = definitionMapper.selectPublishedByTriggerType(TriggerSpecs.TYPE_EVENT);
        int fired = 0;
        for (ConnDefinition def : triggers) {
            if (tenantId != null && !tenantId.equals(def.getTenantId())) {
                continue;
            }
            TriggerSpecs.TriggerConfig cfg = TriggerSpecs.parseRuntime(
                    def.getTriggerType(), def.getTriggerJson(), objectMapper);
            if (!TriggerSpecs.TYPE_EVENT.equals(cfg.type())
                    || !topic.equals(cfg.topic()) || !eventType.equals(cfg.tag())) {
                continue;
            }
            Map<String, Object> params = new HashMap<>(cfg.params());
            params.putAll(payload == null ? Map.of() : payload);
            TenantContext.setTenantId(def.getTenantId());
            MDC.put(com.openforge.common.trace.TraceIdFilter.MDC_KEY,
                    "evt-" + UUID.randomUUID().toString().substring(0, 8));
            try {
                executeTrigger(def, params, TriggerSpecs.TYPE_EVENT, eventId);
                fired++;
            } finally {
                TenantContext.clear();
                MDC.clear();
            }
        }
        return fired;
    }

    /**
     * 单连接器触发执行：执行成功仅落执行日志；失败（含 BizException 调用错误
     * 与上游失败结果）落死信。状态非 PUBLISHED（调度间隙被停用）静默跳过。
     * 单步/链经 ExecutionGateway 自动分派（P3 刀1：触发作用于整链）。
     */
    public boolean executeTrigger(ConnDefinition def, Map<String, Object> params,
                                  String triggerType, String source) {
        if (!"PUBLISHED".equals(def.getStatus())) {
            log.debug("触发跳过（连接器非发布态）: connCode={}, status={}", def.getConnCode(), def.getStatus());
            return false;
        }
        Attempt attempt = attempt(def, params, triggerType);
        if (attempt.success()) {
            return true;
        }
        recordDlq(def, triggerType, source, params, attempt.error());
        return false;
    }

    /** 一次触发执行（触发路径与死信重放共用）：返回是否成功与失败原因，不落死信。 */
    private record Attempt(boolean success, String error) {
    }

    private Attempt attempt(ConnDefinition def, Map<String, Object> params, String triggerType) {
        try {
            InvokeResponse response = executionGateway.execute(def.getConnType(), def.getSpecJson(),
                    def.getCurrentVersion(), def.getId(), params, triggerType);
            return new Attempt("SUCCESS".equals(response.getStatus()), response.getError());
        } catch (BizException e) {
            return new Attempt(false, e.getMessage());
        }
    }

    /** 死信落库（尽力而为：落库失败仅告警，不反噬触发线程）。 */
    private void recordDlq(ConnDefinition def, String triggerType, String source,
                           Map<String, Object> params, String error) {
        try {
            ConnTriggerDlq dlq = new ConnTriggerDlq();
            dlq.setTenantId(TenantContext.getTenantId());
            dlq.setConnId(def.getId());
            dlq.setConnCode(def.getConnCode());
            dlq.setConnVersion(def.getCurrentVersion());
            dlq.setTriggerType(triggerType);
            dlq.setSource(source == null ? null
                    : source.substring(0, Math.min(source.length(), 128)));
            dlq.setPayloadJson(objectMapper.writeValueAsString(params));
            dlq.setErrorMsg(error == null ? null : error.substring(0, Math.min(error.length(), 1000)));
            dlq.setRetryCount(0);
            dlq.setStatus("PENDING");
            dlqMapper.insert(dlq);
            log.warn("触发执行失败已落死信: connCode={}, trigger={}, source={} — {}",
                    def.getConnCode(), triggerType, source, error);
        } catch (Exception e) {
            log.error("死信落库失败: connCode={}", def.getConnCode(), e);
        }
    }

    /** 重放：原样重投 payload；成功置 RESOLVED，仍失败 retry_count+1 保持 PENDING。
     *  ① 仅 PENDING 可重放（原不校验状态——已解决/已丢弃的记录可反复重放，对外部系统重复调用）；
     *  ② 重放失败只更新本记录（原走触发路径会再落一条新死信）；
     *  ③ 并发互斥靠**认领式条件更新**（PENDING→APPLYING 原子占位，2026-11-30 子代理审查：
     *  原 JVM 锁 map 在等待者入队时被 finally 提前摘除，第三请求可新建锁与在途重放并发）。
     *  版本语义：使用连接器**当前发布版本**执行；实际执行版本以执行日志为准。 */
    public Map<String, Object> replay(Long dlqId) {
        // 请求路径显式带租户条件（Mapper 级豁免只服务调度/清理——#151 跨租户越权修复）
        ConnTriggerDlq dlq = dlqMapper.selectOne(new LambdaQueryWrapper<ConnTriggerDlq>()
                .eq(ConnTriggerDlq::getId, dlqId)
                .eq(ConnTriggerDlq::getTenantId, com.openforge.common.tenant.TenantContext.getTenantId()));
        if (dlq == null) {
            throw new BizException(com.openforge.common.api.ErrorCode.INVALID_ARGUMENT, "死信记录不存在: " + dlqId);
        }
        if (!"PENDING".equals(dlq.getStatus())) {
            throw new BizException(com.openforge.common.api.ErrorCode.INVALID_ARGUMENT,
                    "仅待处理（PENDING）的死信可重放，当前状态: " + dlq.getStatus());
        }
        ConnDefinition def = definitionMapper.selectById(dlq.getConnId());
        if (def == null) {
            throw new BizException(com.openforge.common.api.ErrorCode.CONN_NOT_FOUND,
                    "连接器已不存在: " + dlq.getConnCode());
        }
        Map<String, Object> params;
        try {
            params = objectMapper.readValue(dlq.getPayloadJson(),
                    new TypeReference<Map<String, Object>>() {
                    });
        } catch (Exception e) {
            throw new BizException(com.openforge.common.api.ErrorCode.CONN_SPEC_INVALID, "死信 payload 不可解析");
        }
        // 认领（原子）：PENDING → APPLYING。并发第二请求 affected=0 直接拒绝；
        // discard 的条件更新同样只认 PENDING，在途重放期间不可丢弃。
        // 悬挂兜底：认领时盖 replayed_at 时间戳——重放执行中进程崩溃会把记录卡在 APPLYING，
        // 超过 60s 的 APPLYING 允许重新认领（重放是秒级外部调用，远小于该阈值）
        LocalDateTime claimAt = LocalDateTime.now();
        int claimed = dlqMapper.update(null, new LambdaUpdateWrapper<ConnTriggerDlq>()
                .eq(ConnTriggerDlq::getId, dlqId)
                .eq(ConnTriggerDlq::getTenantId, dlq.getTenantId())
                .and(w -> w.eq(ConnTriggerDlq::getStatus, "PENDING")
                        .or(a -> a.eq(ConnTriggerDlq::getStatus, "APPLYING")
                                .lt(ConnTriggerDlq::getReplayedAt, claimAt.minusSeconds(STALE_APPLYING_SECONDS))))
                .set(ConnTriggerDlq::getStatus, "APPLYING")
                .set(ConnTriggerDlq::getReplayedAt, claimAt));
        if (claimed == 0) {
            throw new BizException(com.openforge.common.api.ErrorCode.INVALID_ARGUMENT, "该死信已被处理，请刷新后查看");
        }
        boolean success;
        String failure;
        if (!"PUBLISHED".equals(def.getStatus())) {
            success = false;
            failure = "连接器未处于发布态（" + def.getStatus() + "），无法重放";
        } else {
            Attempt attempt = attempt(def, params, dlq.getTriggerType());
            success = attempt.success();
            failure = attempt.error();
        }
        if (success) {
            dlqMapper.update(null, new LambdaUpdateWrapper<ConnTriggerDlq>()
                    .eq(ConnTriggerDlq::getId, dlqId)
                    .eq(ConnTriggerDlq::getTenantId, dlq.getTenantId())
                    .eq(ConnTriggerDlq::getStatus, "APPLYING")
                    .set(ConnTriggerDlq::getStatus, "RESOLVED")
                    .set(ConnTriggerDlq::getReplayedAt, LocalDateTime.now()));
        } else {
            // 回到 PENDING；重放失败原因以最新一次为准（执行日志另有完整记录）
            dlqMapper.update(null, new LambdaUpdateWrapper<ConnTriggerDlq>()
                    .eq(ConnTriggerDlq::getId, dlqId)
                    .eq(ConnTriggerDlq::getTenantId, dlq.getTenantId())
                    .eq(ConnTriggerDlq::getStatus, "APPLYING")
                    .set(ConnTriggerDlq::getStatus, "PENDING")
                    .set(ConnTriggerDlq::getRetryCount, (dlq.getRetryCount() == null ? 0 : dlq.getRetryCount()) + 1)
                    .set(ConnTriggerDlq::getErrorMsg, failure == null ? null
                            : failure.substring(0, Math.min(failure.length(), 1000))));
        }
        return Map.of("dlqId", dlqId, "connCode", dlq.getConnCode(),
                "status", success ? "SUCCESS" : "FAILED",
                "retryCount", (dlq.getRetryCount() == null ? 0 : dlq.getRetryCount()) + (success ? 0 : 1));
    }

    /** APPLYING 认领超过该秒数未落终态 → 视为悬挂可重新认领（重放是秒级外部调用） */
    static final int STALE_APPLYING_SECONDS = 60;

    /** 死信分页（status 可选过滤；租户行级过滤自动生效）。 */
    public com.openforge.connector.dto.PageResponse<com.openforge.connector.dto.DlqResponse> dlqPage(
            String status, long page, long pageSize) {
        LambdaQueryWrapper<ConnTriggerDlq> wrapper = new LambdaQueryWrapper<ConnTriggerDlq>()
                .eq(ConnTriggerDlq::getTenantId, com.openforge.common.tenant.TenantContext.getTenantId())
                .orderByDesc(ConnTriggerDlq::getId);
        if (status != null && !status.isBlank()) {
            wrapper.eq(ConnTriggerDlq::getStatus, status);
        }
        var result = dlqMapper.selectPage(
                com.baomidou.mybatisplus.extension.plugins.pagination.Page.of(page, Math.min(pageSize, 200)),
                wrapper);
        return com.openforge.connector.dto.PageResponse.from(result, com.openforge.connector.dto.DlqResponse::from);
    }

    /** 人工丢弃（保留记录供追溯，status=DISCARDED）。仅 PENDING 可丢弃——已解决的记录不得被改写成丢弃。 */
    public void discard(Long dlqId) {
        LambdaQueryWrapper<ConnTriggerDlq> scope = new LambdaQueryWrapper<ConnTriggerDlq>()
                .eq(ConnTriggerDlq::getId, dlqId)
                .eq(ConnTriggerDlq::getTenantId, com.openforge.common.tenant.TenantContext.getTenantId());
        ConnTriggerDlq dlq = dlqMapper.selectOne(scope);
        if (dlq == null) {
            throw new BizException(com.openforge.common.api.ErrorCode.INVALID_ARGUMENT, "死信记录不存在: " + dlqId);
        }
        if (!"PENDING".equals(dlq.getStatus())) {
            throw new BizException(com.openforge.common.api.ErrorCode.INVALID_ARGUMENT,
                    "仅待处理（PENDING）的死信可丢弃，当前状态: " + dlq.getStatus());
        }
        // 条件更新：与并发重放互斥（重放成功置 RESOLVED 后不得再被改成 DISCARDED）；租户条件随行（#151）
        int updated = dlqMapper.update(null, new LambdaUpdateWrapper<ConnTriggerDlq>()
                .eq(ConnTriggerDlq::getId, dlqId)
                .eq(ConnTriggerDlq::getTenantId, com.openforge.common.tenant.TenantContext.getTenantId())
                .eq(ConnTriggerDlq::getStatus, "PENDING")
                .set(ConnTriggerDlq::getStatus, "DISCARDED")
                .set(ConnTriggerDlq::getReplayedAt, LocalDateTime.now()));
        if (updated == 0) {
            throw new BizException(com.openforge.common.api.ErrorCode.INVALID_ARGUMENT, "该死信状态已变更，请刷新后查看");
        }
    }
}
