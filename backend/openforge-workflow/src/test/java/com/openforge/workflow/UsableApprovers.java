package com.openforge.workflow;

import com.openforge.security.PrincipalQueryClient;
import com.openforge.security.PrincipalResolution;

import java.util.ArrayList;
import java.util.Collection;
import java.util.List;

import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.Mockito.when;

/**
 * 审批人目录桩：部署前校验与运行期预检查到的角色 / 用户一律按「存在且在用」应答。
 * 真实角色与账号在 auth 侧，引擎测试只关心流程语义；拒绝路径由 WorkflowApproverValidationTest 与
 * WorkflowRuntimeApproverPrecheckTest 专门钉。
 */
final class UsableApprovers {

    private UsableApprovers() {
    }

    static void stubAll(PrincipalQueryClient client) {
        when(client.resolve(anyCollection(), anyCollection())).thenAnswer(inv -> {
            Collection<String> roleCodes = inv.getArgument(0);
            Collection<Long> userIds = inv.getArgument(1);
            List<PrincipalResolution.ResolvedRole> roles = new ArrayList<>();
            roleCodes.forEach(code -> roles.add(new PrincipalResolution.ResolvedRole(code, true)));
            List<PrincipalResolution.ResolvedUser> users = new ArrayList<>();
            userIds.forEach(id -> users.add(new PrincipalResolution.ResolvedUser(id, true, null)));
            return new PrincipalResolution(roles, users);
        });
    }
}
