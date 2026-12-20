package com.openforge.auth.service;

import com.openforge.auth.client.WorkflowHandoverClient;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;

/**
 * 用户启停与流程交接的衔接（2026-12-20，用户定：停用时可选指定交接人，重新启用时撤销交接关系）。
 * 这里调流程服务全是 HTTP，必须落在数据库事务之外——{@link UserAdminService#changeStatus} 那边先调这里，再开事务改状态。
 * 租户一律按**被交接的用户**走（tenantId）：交接关系与委托规则在流程侧按租户过滤，落在操作者的租户下对方就查不到。
 * 没部署流程服务的形态（注册中心里没有 workflow）：没有审批可交接——查回来是零、撤销跳过、指定则明确说用不到、
 * 委托规则无从失效。
 */
@Service
@RequiredArgsConstructor
public class HandoverCoordinator {

    /** 模块注册中心里的流程模块键。 */
    static final String WORKFLOW_MODULE = "workflow";

    private final WorkflowHandoverClient workflowClient;
    private final ModuleRegistryService moduleRegistry;

    /** 名下没办完的事。显式查询：流程服务不可用照实报错，不替操作者猜「他名下没事」。 */
    public WorkflowHandoverClient.Pending pending(Long userId, Long tenantId) {
        if (!workflowDeployed()) {
            return new WorkflowHandoverClient.Pending(0, 0, null);
        }
        return workflowClient.pending(userId, tenantId);
    }

    /**
     * 让某人发出的委托规则全部失效（用户 2026-12-20 定：停用即失效，不管停用时有没有指定交接人；删除同理）。
     * 失败照实上抛——调用方把它放在改状态之前，失效不了就不停用 / 不删。
     */
    public int expireDelegations(Long userId, Long tenantId) {
        if (!workflowDeployed()) {
            return 0;
        }
        return workflowClient.expireDelegations(userId, tenantId);
    }

    /** 指定 / 更换交接人。失败照实上抛，语义由调用方定（停用途中 / 给已停用的用户补交接）。 */
    public WorkflowHandoverClient.Result handover(Long fromUserId, Long toUserId, Long operatorId, String reason,
                                                  Long tenantId) {
        if (!workflowDeployed()) {
            throw new BizException(ErrorCode.MODULE_NOT_FOUND, "没有部署流程模块，用不到审批交接");
        }
        return workflowClient.handover(fromUserId, toUserId, operatorId, reason, tenantId);
    }

    /**
     * 启用之前撤销交接关系，返回此前有没有交接关系。没部署流程服务就没有交接关系可撤，跳过；
     * 部署了却调不通就拦下这次启用——否则人启用之后，他的审批还会接着派给交接人。
     */
    public boolean revokeBeforeEnable(Long userId, Long tenantId) {
        if (!workflowDeployed()) {
            return false;
        }
        return workflowClient.revoke(userId, tenantId);
    }

    private boolean workflowDeployed() {
        return moduleRegistry.findByKey(WORKFLOW_MODULE) != null;
    }
}
