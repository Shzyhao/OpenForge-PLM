package com.openforge.workflow.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.tenant.TenantContext;
import com.openforge.workflow.entity.WorkflowDelegate;
import com.openforge.workflow.mapper.WorkflowDelegateMapper;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.LocalDateTime;
import java.util.List;

/**
 * 审批委托（v1.23 设计 §2）：规则CRUD + 生效规则查询。
 * 查询期虚拟收件箱语义——规则停用/过期即刻失效，不动存量任务。
 */
@Service
@RequiredArgsConstructor
public class DelegateService {

    private final WorkflowDelegateMapper delegateMapper;
    private final com.openforge.security.PrincipalQueryClient principalQueryClient;

    /**
     * 不带事务：建规则之前要按目录查委托人现在能不能办，那是 HTTP。停用 / 删除即令委托规则失效（用户 2026-12-20 定）——
     * 网关对账号状态有缓存，刚被停用的人拿着旧令牌还进得来；这里按目录的当下状态拦，不给「停用之后新建的规则」留口子。
     */
    public WorkflowDelegate create(Long principalId, Long agentId, String defKey,
                                   LocalDateTime startTime, LocalDateTime endTime, String remark) {
        if (principalId == null) {
            throw new BizException(ErrorCode.UNAUTHORIZED, "未识别当前用户");
        }
        if (agentId == null || agentId <= 0) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "被委托人必填且须为有效用户 ID");
        }
        if (agentId.equals(principalId)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "不能委托给自己");
        }
        if (startTime == null) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "开始时间必填");
        }
        if (endTime != null && endTime.isBefore(startTime)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "结束时间不能早于开始时间");
        }
        requireUsablePrincipal(principalId);
        WorkflowDelegate rule = new WorkflowDelegate();
        rule.setTenantId(TenantContext.getTenantId());
        rule.setPrincipalId(principalId);
        rule.setAgentId(agentId);
        rule.setDefKey(defKey == null || defKey.isBlank() ? null : defKey.trim());
        rule.setStartTime(startTime);
        rule.setEndTime(endTime);
        rule.setEnabled(1);
        rule.setRemark(remark);
        delegateMapper.insert(rule);
        return rule;
    }

    /**
     * 委托人须现在就能办：账号停用 / 所在租户停用 / 不在当前范围内都建不了规则；
     * 目录不可达同样拒绝（fail-closed，与运行期预检一致）。
     */
    private void requireUsablePrincipal(Long principalId) {
        com.openforge.security.PrincipalResolution resolved =
                principalQueryClient.resolve(List.of(), List.of(principalId));
        com.openforge.security.PrincipalResolution.ResolvedUser user =
                resolved == null || resolved.users() == null ? null
                        : resolved.users().stream().filter(u -> principalId.equals(u.userId())).findFirst().orElse(null);
        if (user == null) {
            throw new BizException(ErrorCode.FORBIDDEN, "账号不存在或不在当前范围内，不能新建委托规则");
        }
        if (!user.active()) {
            boolean tenantDisabled = Integer.valueOf(ErrorCode.TENANT_DISABLED.getCode()).equals(user.disabledCode());
            throw new BizException(ErrorCode.FORBIDDEN,
                    tenantDisabled ? "所在租户已停用，不能新建委托规则" : "账号已停用，不能新建委托规则");
        }
    }

    /** 我发出 + 指给我的规则（租户内）。 */
    public List<WorkflowDelegate> mine(Long userId) {
        LambdaQueryWrapper<WorkflowDelegate> wrapper = new LambdaQueryWrapper<WorkflowDelegate>()
                .orderByDesc(WorkflowDelegate::getId);
        Long tenantId = TenantContext.getTenantId();
        if (tenantId != null && tenantId != 0L) {
            wrapper.eq(WorkflowDelegate::getTenantId, tenantId);
        }
        wrapper.and(w -> w.eq(WorkflowDelegate::getPrincipalId, userId)
                .or().eq(WorkflowDelegate::getAgentId, userId));
        return delegateMapper.selectList(wrapper);
    }

    /** 撤销规则：仅委托人本人可撤销，他人（含被委托人）按不存在应答（R10 语义）。 */
    @Transactional
    public void delete(Long id, Long userId) {
        WorkflowDelegate rule = delegateMapper.selectById(id);
        Long tenantId = TenantContext.getTenantId();
        if (rule == null || userId == null || !userId.equals(rule.getPrincipalId())
                || (tenantId != null && tenantId != 0L && !tenantId.equals(rule.getTenantId()))) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "委托规则不存在");
        }
        delegateMapper.deleteById(id);
    }

    /** userId 当前生效的"被委托"规则（tenant 内，enabled 且时间窗命中）。 */
    public List<WorkflowDelegate> activeForAgent(Long agentId) {
        if (agentId == null) {
            return List.of();
        }
        LocalDateTime now = LocalDateTime.now();
        LambdaQueryWrapper<WorkflowDelegate> wrapper = new LambdaQueryWrapper<WorkflowDelegate>()
                .eq(WorkflowDelegate::getAgentId, agentId)
                .eq(WorkflowDelegate::getEnabled, 1)
                .le(WorkflowDelegate::getStartTime, now)
                .and(w -> w.isNull(WorkflowDelegate::getEndTime).or().ge(WorkflowDelegate::getEndTime, now))
                .orderByDesc(WorkflowDelegate::getId);
        Long tenantId = TenantContext.getTenantId();
        if (tenantId != null && tenantId != 0L) {
            wrapper.eq(WorkflowDelegate::getTenantId, tenantId);
        }
        return delegateMapper.selectList(wrapper);
    }

    /**
     * 某人发出的委托规则全部失效，返回失效的条数。账号停用 / 删除、审批交接时由 auth 调过来——
     * 停用即意味着进不来系统，委托不再是兜底（用户 2026-12-20 定）。
     */
    public int disableAllFrom(Long principalId) {
        if (principalId == null) {
            return 0;
        }
        return delegateMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<WorkflowDelegate>()
                .eq(WorkflowDelegate::getPrincipalId, principalId)
                .eq(WorkflowDelegate::getEnabled, 1)
                .set(WorkflowDelegate::getEnabled, 0));
    }

    /** 任务代办办理权限：principal→agent 是否有覆盖该 defKey 的生效规则。 */
    public boolean hasActiveDelegation(Long principalId, Long agentId, String instanceDefKey) {
        if (principalId == null || agentId == null || principalId.equals(agentId)) {
            return false;
        }
        for (WorkflowDelegate rule : activeForAgent(agentId)) {
            if (!principalId.equals(rule.getPrincipalId())) {
                continue;
            }
            if (rule.getDefKey() == null || rule.getDefKey().equals(instanceDefKey)) {
                return true;
            }
        }
        return false;
    }
}
