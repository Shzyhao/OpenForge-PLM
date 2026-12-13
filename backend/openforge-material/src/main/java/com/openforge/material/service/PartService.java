package com.openforge.material.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.sql.LikeEscape;
import com.openforge.material.client.NumberClient;
import com.openforge.material.dto.CreatePartRequest;
import com.openforge.material.dto.PageResponse;
import com.openforge.material.dto.UpdatePartRequest;
import com.openforge.material.entity.Part;
import com.openforge.material.entity.PartCategory;
import com.openforge.material.entity.PartVersion;
import com.openforge.material.mapper.PartMapper;
import com.openforge.material.mapper.PartVersionMapper;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;

/** 物料主数据：草稿 CRUD + 属性模板校验 + 状态机 + 发布版本快照。 */
@Slf4j
@Service
@RequiredArgsConstructor
public class PartService {

    static final String NUMBER_RULE_KEY = "part";

    private final PartMapper partMapper;
    private final PartVersionMapper partVersionMapper;
    private final CategoryService categoryService;
    private final AttrTemplateService attrTemplateService;
    private final NumberClient numberClient;
    /** Spring 配置的 ObjectMapper（含 JavaTimeModule，支持 LocalDateTime 快照序列化） */
    private final ObjectMapper objectMapper;
    private final com.openforge.common.event.EventPublisher eventPublisher;
    private final com.openforge.material.client.MaterialNotifyClient notifyClient;
    private final com.openforge.material.mapper.BomRecycleMapper bomRecycleMapper;

    public Part create(CreatePartRequest request) {
        PartCategory category = categoryService.requireCategory(request.getCategoryId());
        attrTemplateService.validate(category.getAttrTemplate(), request.getAttrs());
        // 批三-A：携带分类编码取号——规则配置了分类码段时按分类独立计数；未配置则该参数被忽略（新旧并存）
        String partNumber = numberClient.next(NUMBER_RULE_KEY, category.getCategoryCode());

        Part part = new Part();
        part.setPartNumber(partNumber);
        part.setName(request.getName());
        part.setNameEn(request.getNameEn());
        part.setType(request.getType());
        part.setCategoryId(category.getId());
        part.setAttrs(request.getAttrs());
        part.setUnit(request.getUnit());
        part.setLifecycleState("DRAFT");
        part.setVersion("A/1");
        part.setSecurityLevel("PUBLIC");
        part.setTenantId(com.openforge.common.tenant.TenantContext.getTenantId());
        part.setDeleted(0);
        partMapper.insert(part);
        return part;
    }

    public Part detail(Long id) {
        Part part = partMapper.selectById(id);
        if (part == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "物料不存在");
        }
        return part;
    }

    public PageResponse<Part> page(long page, long pageSize, Long categoryId, String name, String type,
                                   String lifecycleState) {
        LambdaQueryWrapper<Part> wrapper = new LambdaQueryWrapper<Part>()
                .orderByDesc(Part::getId);
        if (categoryId != null) {
            PartCategory category = categoryService.requireCategory(categoryId);
            List<Long> categoryIds = categoryService.selfAndDescendantIds(category);
            wrapper.in(Part::getCategoryId, categoryIds);
        }
        if (name != null && !name.isBlank()) {
            // 关键字里的 % 与 _ 按字面匹配
            wrapper.like(Part::getName, LikeEscape.escape(name.trim()));
        }
        if (type != null && !type.isBlank()) {
            wrapper.eq(Part::getType, type);
        }
        if (lifecycleState != null && !lifecycleState.isBlank()) {
            wrapper.eq(Part::getLifecycleState, lifecycleState);
        }
        Page<Part> result = partMapper.selectPage(Page.of(page, Math.min(pageSize, 200)), wrapper);
        return new PageResponse<>(result.getRecords(), result.getTotal(), result.getCurrent(), result.getSize());
    }

    /** 状态分布统计（报表）。 */
    public java.util.Map<String, Long> stats() {
        return partMapper.selectList(new LambdaQueryWrapper<Part>().select(Part::getLifecycleState))
                .stream()
                .collect(java.util.stream.Collectors.groupingBy(
                        Part::getLifecycleState, java.util.stream.Collectors.counting()));
    }

    /** 仅草稿可编辑（非草稿走变更流程，开发文档 3.3）。 */
    public Part updateDraft(Long id, UpdatePartRequest request) {
        Part part = requireDraft(id);
        PartCategory category = categoryService.requireCategory(part.getCategoryId());
        String newAttrs = request.getAttrs() != null ? request.getAttrs() : part.getAttrs();
        attrTemplateService.validate(category.getAttrTemplate(), newAttrs);
        if (request.getName() != null && !request.getName().isBlank()) {
            part.setName(request.getName());
        }
        if (request.getNameEn() != null) {
            part.setNameEn(request.getNameEn());
        }
        if (request.getUnit() != null) {
            part.setUnit(request.getUnit());
        }
        if (request.getAttrs() != null) {
            part.setAttrs(newAttrs);
        }
        // 写带草稿条件（v1.31 P0-6）：防编辑与流转并发——原整行 updateById 会把并发已发布
        // 的物料降级回 DRAFT（写的是读时的旧状态）
        int updated = partMapper.update(part, new LambdaQueryWrapper<Part>()
                .eq(Part::getId, id).eq(Part::getLifecycleState, "DRAFT"));
        if (updated == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "物料已离开草稿状态，编辑被拒绝");
        }
        return part;
    }

    /** 仅草稿可删除；作为 BOM 父件（含回收站中的 BOM）时拒绝。 */
    public void deleteDraft(Long id) {
        requireDraft(id);
        // 父件引用护栏（2026-11-29 五域审查）：草稿件可建 BOM，删掉父件后 BOM 成孤儿——
        // 其展开/反查抛 4001；彻底删除后永久悬空。须先处理对应 BOM（数据完整优先于删除便利：
        // 已发布 BOM 走升版/废止不可删，故其父件物料在本设计下确实不可删，提示语给出路径）
        int parentOf = bomRecycleMapper.bomParentRefCount(id);
        if (parentOf > 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION,
                    "物料是 " + parentOf + " 个 BOM 的父件，不可删除（草稿 BOM 请先删除，"
                            + "已发布 BOM 走升版/废止）；如确需删除请联系管理员评估数据影响");
        }
        // 删除带草稿条件（v1.31 P0-6）：防 deleteDraft 与 approve 并发删除已发布物料
        int deleted = partMapper.delete(new LambdaQueryWrapper<Part>()
                .eq(Part::getId, id).eq(Part::getLifecycleState, "DRAFT"));
        if (deleted == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "物料已离开草稿状态，删除被拒绝");
        }
    }

    // ===== 状态机（M3 由流程引擎驱动，M2 为轻量直接流转） =====

    /** DRAFT → REVIEWING */
    public Part submit(Long id, Long operatorId) {
        return transition(id, "REVIEWING", operatorId);
    }

    /** REVIEWING → DRAFT（驳回） */
    public Part reject(Long id, Long operatorId) {
        return transition(id, "DRAFT", operatorId);
    }

    /** REVIEWING → RELEASED，发布时固化版本快照。 */
    @Transactional
    public Part approve(Long id, Long operatorId) {
        Part part = transition(id, "RELEASED", operatorId);
        PartVersion version = new PartVersion();
        version.setPartId(part.getId());
        version.setVersion(part.getVersion());
        version.setState("RELEASED");
        version.setReleasedBy(operatorId);
        try {
            version.setSnapshot(objectMapper.writeValueAsString(part));
        } catch (Exception e) {
            throw new BizException(ErrorCode.INTERNAL_ERROR, "快照序列化失败");
        }
        partVersionMapper.insert(version);
        log.info("part released: id={}, number={}, version={}", part.getId(), part.getPartNumber(), part.getVersion());
        return part;
    }

    /**
     * 变更执行入口（刀2 统一变更中心）：仅承接 禁用（RELEASED→FROZEN）/启用（FROZEN→RELEASED），
     * 其余流转走 submit/approve/reject；状态机校验复用 PART。
     */
    public Part applyLifecycle(Long id, String target, Long operatorId) {
        if (!"FROZEN".equals(target) && !"RELEASED".equals(target)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "变更执行仅支持 禁用(FROZEN)/启用(RELEASED)");
        }
        return transition(id, target, operatorId);
    }

    private Part transition(Long id, String target, Long operatorId) {
        Part part = detail(id);
        StateMachine.requireTransition(StateMachine.PART, part.getLifecycleState(), target);
        // 流转前置状态条件更新（v1.31 P0-6）：并发流转/编辑只有一人成功——原整行 updateById
        // 带读时旧字段，可互相覆盖对方已提交的状态
        java.time.LocalDateTime now = java.time.LocalDateTime.now();
        int moved = partMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<Part>()
                .eq(Part::getId, id)
                .eq(Part::getLifecycleState, part.getLifecycleState())
                .set(Part::getLifecycleState, target)
                .set(Part::getUpdatedAt, now)
                // internal 变更执行路径 operatorId=null：条件 set 保留原操作者，不置空（审查 P3）
                .set(operatorId != null, Part::getUpdatedBy, operatorId));
        if (moved == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION,
                    "状态已并发变更，请刷新后重试: id=" + id);
        }
        // 返回对象与库对齐（审查 P3：updated_at 旧值随 approve 快照序列化入库不一致）
        part.setLifecycleState(target);
        part.setUpdatedAt(now);
        if (operatorId != null) {
            part.setUpdatedBy(operatorId);
        }
        if ("RELEASED".equals(target)) {
            publishReleased(part);
        }
        return part;
    }

    /**
     * part.released（B2 设计 §5 material 事件域，v1.16.0 交付）：覆盖审批发布与变更启用两条
     * RELEASED 路径。事务活跃时 afterCommit 发送（回滚不留事件），失败由 EventPublisher
     * 落 outbox/熔断，不阻断业务。
     */
    private void publishReleased(Part part) {
        Runnable emit = () -> {
            java.util.Map<String, Object> payload = java.util.Map.of(
                    "partId", part.getId(),
                    "partNumber", part.getPartNumber() == null ? "" : part.getPartNumber(),
                    "partName", part.getName() == null ? "" : part.getName(),
                    "version", part.getVersion() == null ? "" : part.getVersion());
            // 总线关闭时回退 auth 站内信订阅通知（v1.24 §4；订阅 fan-out 由 auth 侧解析）
            if (!eventPublisher.publish("openforge-material", "part.released", payload)) {
                notifyClient.deliver("part.released", payload);
            }
        };
        // v1.27 P1#2：afterCommit 收敛到 common AfterCommit（语义不变——回滚不发、无事务直发）
        com.openforge.common.event.AfterCommit.run(emit);
    }

    private Part requireDraft(Long id) {
        Part part = detail(id);
        if (!"DRAFT".equals(part.getLifecycleState())) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "仅草稿状态的物料可编辑/删除，已发布物料请走变更流程");
        }
        return part;
    }
}
