package com.openforge.security;

import java.util.List;

/**
 * 权限视图（与 auth 的 InternalPermissionView 结构对应；userType=SUPER 为固定 admin 免检）。
 * active=false 表示账号或所属租户已停用，拦截器必须直接拒绝；
 * 缺省（null）按在用处理，兼容未携带该字段的旧视图。
 */
public record PermissionView(Long userId, String userType, List<String> roles, List<String> permissions,
                             Boolean active) {

    public PermissionView(Long userId, String userType, List<String> roles, List<String> permissions) {
        this(userId, userType, roles, permissions, Boolean.TRUE);
    }

    public boolean inactive() {
        return Boolean.FALSE.equals(active);
    }
}
