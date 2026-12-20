package com.openforge.auth.dto;

import java.util.List;

/**
 * 审批人引用解析结果（流程定义部署前校验、运行期预检共用）：只列存在的角色与用户，没出现的就是不存在。
 * 角色带启停——停用后该角色的编码不再下发，角色任务没人能认领；
 * 用户带可用性——active=false 时 disabledCode 说明是账号停用（2003）还是所属租户停用（2007）。
 */
public record PrincipalsResolved(List<ResolvedRole> roles, List<ResolvedUser> users) {

    public record ResolvedRole(String roleCode, boolean enabled) {
    }

    public record ResolvedUser(Long userId, boolean active, Integer disabledCode) {
    }
}
