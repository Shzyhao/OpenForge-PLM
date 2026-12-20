package com.openforge.auth.service;

import com.openforge.auth.client.WorkflowHandoverClient;
import com.openforge.auth.entity.SysModule;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/** 用户启停与流程交接的衔接：按流程模块有没有部署分流，租户一律按被交接的用户走。 */
@ExtendWith(MockitoExtension.class)
class HandoverCoordinatorTest {

    @Mock
    private WorkflowHandoverClient workflowClient;

    @Mock
    private ModuleRegistryService moduleRegistry;

    private HandoverCoordinator coordinator() {
        return new HandoverCoordinator(workflowClient, moduleRegistry);
    }

    @Test
    @DisplayName("流程模块注册了：启用之前调流程服务撤销该用户的交接关系（按他的租户），带回「此前有没有」")
    void revokeCallsWorkflowWhenTheModuleIsRegistered() {
        when(moduleRegistry.findByKey("workflow")).thenReturn(new SysModule());
        when(workflowClient.revoke(8L, 5L)).thenReturn(true);
        when(workflowClient.expireDelegations(8L, 5L)).thenReturn(2);

        assertThat(coordinator().revokeBeforeEnable(8L, 5L)).isTrue();
        assertThat(coordinator().expireDelegations(8L, 5L)).isEqualTo(2);
    }

    @Test
    @DisplayName("没部署流程服务（注册中心里没有 workflow）：撤销跳过、名下没办完的事查回来是零、补交接明确说用不到")
    void everythingIsSkippedWhenWorkflowIsNotDeployed() {
        when(moduleRegistry.findByKey("workflow")).thenReturn(null);

        assertThat(coordinator().revokeBeforeEnable(8L, 5L)).isFalse();
        assertThat(coordinator().expireDelegations(8L, 5L)).isZero();
        assertThat(coordinator().pending(8L, 5L)).isEqualTo(new WorkflowHandoverClient.Pending(0, 0, null));
        assertThatThrownBy(() -> coordinator().handover(8L, 1L, 9L, null, 5L))
                .isInstanceOf(BizException.class)
                .satisfies(e -> assertThat(((BizException) e).getErrorCode()).isEqualTo(ErrorCode.MODULE_NOT_FOUND))
                .hasMessage("没有部署流程模块，用不到审批交接");

        verifyNoInteractions(workflowClient);
    }
}
