package com.openforge.auth.service;

import com.openforge.auth.entity.SysOrg;
import com.openforge.auth.entity.SysRole;
import com.openforge.auth.entity.SysUser;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.tenant.TenantContext;

/**
 * 租户边界守卫（R10 既定口径的统一落点）：平台租户(0)操作者管理全部租户，其余租户的操作者仅限本租户；
 * 跨租户资源一律按"不存在"应答，避免存在性泄露。
 *
 * 2026-11-29 五域审查实锤：此前仅 UserAdminService 自守，RBAC 与组织全程不校验——非平台租户的管理员
 * 可把其他租户的用户拉进角色、改动平台共享角色的权限定义、浏览/改动全平台的组织树。
 */
final class TenantGuard {

    private TenantGuard() {
    }

    /** 当前请求是否受租户边界约束（平台租户 0 与无租户上下文的内部调用不受限）。 */
    static boolean restricted() {
        return TenantContext.getTenantId() != TenantContext.DEFAULT_TENANT;
    }

    /** 资源归属租户是否落在当前操作者的可见范围内。 */
    static boolean inScope(Long tenantId) {
        return !restricted() || (tenantId != null && tenantId == TenantContext.getTenantId());
    }

    /** 目标用户必须在操作者租户范围内；跨租户按"用户不存在"应答。 */
    static void assertUserInScope(SysUser target) {
        if (!inScope(target.getTenantId())) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "用户不存在");
        }
    }

    /**
     * 角色定义（名称/成员绑定以外的属性、权限矩阵、删除）仅归属租户可维护；
     * 平台共享角色（tenant 0，含 ADMINS/ENGINEER/VIEWER 内置角色）仅平台租户可改——
     * 非平台租户管理员可给自己的用户分配这些角色，但改动其定义会影响全部租户。
     */
    static void assertRoleManageable(SysRole role) {
        if (!inScope(role.getTenantId())) {
            throw new BizException(ErrorCode.FORBIDDEN, "平台共享角色仅平台管理员可维护");
        }
    }

    /** 组织必须在操作者租户范围内；跨租户按"组织不存在"应答。 */
    static void assertOrgInScope(SysOrg org) {
        if (!inScope(org.getTenantId())) {
            throw new BizException(ErrorCode.ORG_NOT_FOUND);
        }
    }
}
