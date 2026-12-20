package com.openforge.workflow.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.tenant.TenantContext;
import com.openforge.security.PrincipalQueryClient;
import com.openforge.security.PrincipalResolution;
import com.openforge.workflow.engine.ProcessDefinition;
import com.openforge.workflow.entity.WorkflowHandover;
import com.openforge.workflow.entity.WorkflowInstance;
import com.openforge.workflow.entity.WorkflowTask;
import com.openforge.workflow.mapper.WorkflowHandoverMapper;
import com.openforge.workflow.mapper.WorkflowInstanceMapper;
import com.openforge.workflow.mapper.WorkflowTaskMapper;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * 审批交接（2026-12-20，用户定）：用户停用之后，名下的审批要有交接人接手。
 * workflow_handover 记「谁的事现在由谁接」——停用时可选指定交接人，之后可对已停用的用户补指定 / 更换。
 * 引擎给审批节点建任务时（{@link WorkflowEngine#createTasks}）、推进前预检审批人时
 * （{@link WorkflowEngine#checkApprovers}）都经 {@link #ownerOf} 把已交出去的人换成交接人。
 * 交接做三件事：名下未办理的待办改派给交接人（transferred_from 留痕、通知交接人）、记下交接关系
 * （在途流程之后走到他这一步时任务直接派给交接人）、他发出的委托规则一并失效——账号停用即进不来系统，
 * 委托不再是兜底（用户 2026-12-20 定，预检同样不认委托）。用户重新启用时撤销交接关系（已转出去的待办不收回）。
 * 租户：交接关系落在**被交接的人**所属的租户下——auth 调过来时 X-User-Tenant 带的是他的租户（不是操作者的），
 * 引擎之后在他所在租户的实例里才查得到这条交接；委托规则的失效同理。
 */
@Service
@RequiredArgsConstructor
public class HandoverService {

    /** 交接链最多追几跳：正常只有一跳（交接人必须是在用账号），多跳只防数据被手工改坏时打转。 */
    private static final int MAX_HOPS = 8;

    private final WorkflowHandoverMapper handoverMapper;
    private final WorkflowTaskMapper taskMapper;
    private final WorkflowInstanceMapper instanceMapper;
    private final DelegateService delegateService;
    private final PrincipalQueryClient principalQueryClient;
    private final TransactionTemplate transactionTemplate;
    private final ObjectMapper objectMapper;
    private final TaskEventPublisher taskEvents;

    /** 名下没办完的事：未办理的待办数、在途流程里之后还要走到他这一步的实例数；handoverTo = 现任交接人（没有为 null）。 */
    public record Pending(long openTasks, long runningInstances, Long handoverTo) {
    }

    public record Result(long fromUserId, long toUserId, int transferredTasks, long runningInstances) {
    }

    public Pending pending(Long userId) {
        if (userId == null) {
            return new Pending(0, 0, null);
        }
        Long openTasks = taskMapper.selectCount(new LambdaQueryWrapper<WorkflowTask>()
                .eq(WorkflowTask::getAssigneeId, userId)
                .isNull(WorkflowTask::getAction));
        long running = instanceMapper.selectList(new LambdaQueryWrapper<WorkflowInstance>()
                        .eq(WorkflowInstance::getState, "RUNNING"))
                .stream()
                // 先按 id 的数字粗筛一遍，免得每个在途实例都解析一遍定义快照（停用弹窗每开一次查一次）
                .filter(inst -> inst.getDefSnapshot() != null && inst.getDefSnapshot().contains(String.valueOf(userId)))
                .filter(inst -> awaitingUserAfterCurrent(inst, userId))
                .count();
        return new Pending(openTasks == null ? 0 : openTasks, running, handoverOf(userId));
    }

    /** 现任交接人；没有交接返回 null。 */
    public Long handoverOf(Long userId) {
        if (userId == null) {
            return null;
        }
        WorkflowHandover row = handoverMapper.selectOne(new LambdaQueryWrapper<WorkflowHandover>()
                .eq(WorkflowHandover::getFromUserId, userId)
                .last("LIMIT 1"));
        return row == null ? null : row.getToUserId();
    }

    /** 这件事现在该谁办：没有交接就是本人；交接人自己也已交接则继续往下（防环）。 */
    public Long ownerOf(Long userId) {
        Long current = userId;
        Set<Long> seen = new HashSet<>();
        for (int hop = 0; hop < MAX_HOPS && seen.add(current); hop++) {
            Long next = handoverOf(current);
            if (next == null || next.equals(current)) {
                break;
            }
            current = next;
        }
        return current;
    }

    /**
     * 指定 / 更换交接人。查交接人是否可用是一次 HTTP，放在事务之外；事务内只做落库与改派。
     * 已经是现任交接人时不重复改派（幂等）。
     */
    public Result handover(Long fromUserId, Long toUserId, Long operatorId, String reason) {
        if (fromUserId == null || toUserId == null || fromUserId <= 0 || toUserId <= 0) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "缺少交接双方");
        }
        if (fromUserId.equals(toUserId)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "交接人不能是本人");
        }
        if (toUserId.equals(handoverOf(fromUserId))) {
            delegateService.disableAllFrom(fromUserId); // 交接关系不用动，他发出的委托规则照旧再失效一遍（幂等）
            return new Result(fromUserId, toUserId, 0, pending(fromUserId).runningInstances());
        }
        assertUsable(toUserId);
        return transactionTemplate.execute(status -> {
            WorkflowHandover existing = handoverMapper.selectOne(new LambdaQueryWrapper<WorkflowHandover>()
                    .eq(WorkflowHandover::getFromUserId, fromUserId)
                    .last("LIMIT 1"));
            if (existing == null) {
                WorkflowHandover row = new WorkflowHandover();
                row.setTenantId(TenantContext.getTenantId());
                row.setFromUserId(fromUserId);
                row.setToUserId(toUserId);
                row.setReason(reason);
                row.setCreatedBy(operatorId);
                handoverMapper.insert(row);
            } else {
                handoverMapper.update(null, new LambdaUpdateWrapper<WorkflowHandover>()
                        .eq(WorkflowHandover::getId, existing.getId())
                        .set(WorkflowHandover::getToUserId, toUserId)
                        .set(WorkflowHandover::getReason, reason)
                        .set(WorkflowHandover::getCreatedBy, operatorId));
            }
            // 名下未办理的待办改派：定点更新并带「仍未办理」的条件——与同一刻的办理互斥，谁先到谁算
            int transferred = 0;
            List<WorkflowTask> open = taskMapper.selectList(new LambdaQueryWrapper<WorkflowTask>()
                    .eq(WorkflowTask::getAssigneeId, fromUserId)
                    .isNull(WorkflowTask::getAction));
            for (WorkflowTask task : open) {
                int updated = taskMapper.update(null, new LambdaUpdateWrapper<WorkflowTask>()
                        .eq(WorkflowTask::getId, task.getId())
                        .isNull(WorkflowTask::getAction)
                        .set(WorkflowTask::getAssigneeId, toUserId)
                        // 最初是谁的待办只记一次：A → B 之后 B 又交接给 C，这批待办仍标 A
                        .set(task.getTransferredFrom() == null, WorkflowTask::getTransferredFrom, fromUserId));
                if (updated == 0) {
                    continue;
                }
                transferred++;
                WorkflowTask moved = taskMapper.selectById(task.getId());
                WorkflowInstance inst = moved == null ? null : instanceMapper.selectById(moved.getInstanceId());
                if (moved != null && inst != null) {
                    taskEvents.publish("task.created", inst, moved.getNodeName(), moved); // 交接人收到待办通知
                }
            }
            // 他发出的委托规则一并失效
            delegateService.disableAllFrom(fromUserId);
            return new Result(fromUserId, toUserId, transferred, pending(fromUserId).runningInstances());
        });
    }

    /** 撤销交接关系（用户重新启用时）：已转出去的待办不收回。返回此前有没有交接关系。 */
    public boolean revoke(Long fromUserId) {
        if (fromUserId == null) {
            return false;
        }
        return handoverMapper.delete(new LambdaQueryWrapper<WorkflowHandover>()
                .eq(WorkflowHandover::getFromUserId, fromUserId)) > 0;
    }

    /** 在途实例从当前节点往后（各分支都算，条件按所有可能走；驳回回退的目标也会重新建任务）是否还会停到由 userId 审批的节点。 */
    private boolean awaitingUserAfterCurrent(WorkflowInstance inst, Long userId) {
        ProcessDefinition definition;
        try {
            definition = objectMapper.readValue(inst.getDefSnapshot(), ProcessDefinition.class);
        } catch (Exception e) {
            return false;
        }
        if (definition == null || definition.nodes() == null || definition.edges() == null
                || inst.getCurrentNode() == null) {
            return false;
        }
        Set<String> seen = new HashSet<>();
        Deque<String> queue = new ArrayDeque<>();
        definition.edges().stream().filter(e -> inst.getCurrentNode().equals(e.from()))
                .forEach(e -> queue.add(e.to()));
        // 当前节点自己驳回时会退回的目标也要算——遍历从它的出边开始，访问不到它自己
        definition.nodes().stream()
                .filter(n -> inst.getCurrentNode().equals(n.id()) && n.rejectTo() != null)
                .forEach(n -> queue.add(n.rejectTo()));
        while (!queue.isEmpty()) {
            String nextId = queue.poll();
            if (!seen.add(nextId)) {
                continue;
            }
            ProcessDefinition.NodeDef node = definition.nodes().stream()
                    .filter(n -> nextId.equals(n.id())).findFirst().orElse(null);
            if (node == null) {
                continue;
            }
            if ("APPROVAL".equals(node.type()) && references(node, userId)) {
                return true;
            }
            if (node.rejectTo() != null) {
                queue.add(node.rejectTo());
            }
            definition.edges().stream().filter(e -> nextId.equals(e.from()))
                    .forEach(e -> queue.add(e.to()));
        }
        return false;
    }

    private boolean references(ProcessDefinition.NodeDef node, Long userId) {
        ProcessDefinition.AssigneeDef assignee = node.assignee();
        if (assignee == null || assignee.type() == null) {
            return false;
        }
        String wanted = String.valueOf(userId);
        return switch (assignee.type()) {
            case "USER" -> assignee.value() != null && wanted.equals(assignee.value().trim());
            case "USERS" -> assignee.values() != null
                    && assignee.values().stream().anyMatch(v -> v != null && wanted.equals(v.trim()));
            default -> false;
        };
    }

    /** 交接人必须现在就能办（存在、在用，且在调用方的可见范围内）——查目录是 HTTP，调用方须在事务之外调。 */
    private void assertUsable(Long userId) {
        PrincipalResolution resolved = principalQueryClient.resolve(List.of(), List.of(userId));
        PrincipalResolution.ResolvedUser user = resolved == null || resolved.users() == null ? null
                : resolved.users().stream().filter(u -> u.userId().equals(userId)).findFirst().orElse(null);
        if (user == null) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "交接人不存在: " + userId);
        }
        if (!user.active()) {
            boolean tenantDisabled = Integer.valueOf(ErrorCode.TENANT_DISABLED.getCode()).equals(user.disabledCode());
            throw new BizException(ErrorCode.INVALID_ARGUMENT,
                    (tenantDisabled ? "交接人所属租户已停用: " : "交接人账号已停用: ") + userId);
        }
    }
}
