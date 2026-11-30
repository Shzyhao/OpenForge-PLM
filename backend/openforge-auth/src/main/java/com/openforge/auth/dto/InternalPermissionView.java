package com.openforge.auth.dto;

import java.util.List;

/**
 * 服务间权限视图：账号类型 + 角色 + 权限点（消费方按 userType=SUPER 做免检判断）。
 * active=false 表示账号或所属租户已停用——此时 userType/roles/permissions 一律为空集，
 * 消费方必须直接拒绝（2026-11-29 五域审查：停用账号的旧 JWT 此前仍可通过权限校验）。
 * 缺省（null）按在用处理，兼容未携带该字段的旧视图。
 */
public record InternalPermissionView(Long userId, String userType, List<String> roles, List<String> permissions,
                                     Boolean active) {

    public InternalPermissionView(Long userId, String userType, List<String> roles, List<String> permissions) {
        this(userId, userType, roles, permissions, Boolean.TRUE);
    }

    public boolean inactive() {
        return Boolean.FALSE.equals(active);
    }
}
