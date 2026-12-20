package com.openforge.security;

import java.util.List;

/**
 * 审批人引用的解析结果（结构同 auth 的内部接口应答）：只含存在的角色与用户，没出现的就是不存在。
 * 角色带启停；用户 active=false 时 disabledCode 区分账号停用（2003）与所属租户停用（2007）。
 */
public record PrincipalResolution(List<ResolvedRole> roles, List<ResolvedUser> users) {

    public record ResolvedRole(String roleCode, boolean enabled) {
    }

    public record ResolvedUser(Long userId, boolean active, Integer disabledCode) {
    }
}
