package com.openforge.auth.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.openforge.auth.entity.SysRole;
import com.openforge.auth.entity.SysUser;
import com.openforge.auth.entity.SysUserRole;
import com.openforge.auth.mapper.RoleMapper;
import com.openforge.auth.mapper.UserMapper;
import com.openforge.auth.mapper.UserRoleMapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.Collections;
import java.util.List;

@Service
@RequiredArgsConstructor
public class RbacService {

    private final RoleMapper roleMapper;
    private final UserRoleMapper userRoleMapper;
    private final UserMapper userMapper;
    private final com.openforge.auth.mapper.RolePermissionMapper rolePermissionMapper;
    private final SecurityLogService securityLogService;

    public List<SysRole> listRoles() {
        List<SysRole> all = roleMapper.selectList(null);
        // 租户边界：非平台租户仅见本租户角色与平台共享角色（tenant 0，分配成员时需要）
        if (TenantGuard.restricted()) {
            long tenantId = com.openforge.common.tenant.TenantContext.getTenantId();
            return all.stream()
                    .filter(r -> r.getTenantId() != null
                            && (r.getTenantId() == tenantId || r.getTenantId() == com.openforge.common.tenant.TenantContext.DEFAULT_TENANT))
                    .toList();
        }
        return all;
    }

    public SysRole createRole(String roleCode, String roleName) {
        return createRole(roleCode, roleName, null);
    }

    /** 描述与名称同属角色定义：创建时一并落库（此前创建接口不收，前端新建表单里的描述填了即丢）。 */
    public SysRole createRole(String roleCode, String roleName, String description) {
        Long existing = roleMapper.selectCount(
                new LambdaQueryWrapper<SysRole>().eq(SysRole::getRoleCode, roleCode));
        if (existing != null && existing > 0) {
            throw new BizException(ErrorCode.ROLE_CODE_ALREADY_EXISTS);
        }
        SysRole role = new SysRole();
        role.setRoleCode(roleCode);
        role.setRoleName(roleName);
        role.setDescription(description);
        role.setBuiltin(0);
        role.setEnabled(1);
        role.setTenantId(com.openforge.common.tenant.TenantContext.getTenantId());
        roleMapper.insert(role);
        return role;
    }

    /** 编辑角色（方案 B3）：名称/描述可改；内置角色编码不可变（无编码修改入口即天然满足）。 */
    public SysRole updateRole(Long id, String roleName, String description) {
        SysRole role = roleMapper.selectById(id);
        if (role == null) {
            throw new BizException(ErrorCode.ROLE_NOT_FOUND);
        }
        TenantGuard.assertRoleManageable(role);
        if (roleName != null && !roleName.isBlank()) {
            role.setRoleName(roleName);
        }
        if (description != null) {
            role.setDescription(description);
        }
        roleMapper.updateById(role);
        return role;
    }

    /**
     * 角色启停（2026-11-29 五域审查）：sys_role.enabled 自 V14 起就定义为"停用后权限失效但绑定保留"，
     * 但此前既无启停入口、权限解析也不读它——半建成字段。停用后该角色的权限点与角色编码不再下发，
     * 成员绑定保留，重新启用即恢复。
     */
    @Transactional
    public SysRole toggleRole(Long id, Long operatorId, boolean enable) {
        SysRole role = requireRole(id);
        TenantGuard.assertRoleManageable(role);
        // 管理员组是次级管理员的引导角色：停用它等于一次性锁死全部管理员，仅固定 admin 可操作
        if (!enable && "ADMINS".equals(role.getRoleCode())) {
            assertAdminsMemberChangeAllowed(operatorId, role);
        }
        roleMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<SysRole>()
                .eq(SysRole::getId, id)
                .set(SysRole::getEnabled, enable ? 1 : 0));
        role.setEnabled(enable ? 1 : 0);
        securityLogService.audit(null, enable ? "ROLE_ENABLE" : "ROLE_DISABLE", "ROLE",
                String.valueOf(id), (enable ? "启用" : "停用") + "角色 " + role.getRoleCode());
        return role;
    }

    /** 删除角色（方案 B4）：内置角色与仍有成员绑定的角色拒绝删除。 */
    @Transactional
    public void deleteRole(Long id) {
        SysRole role = roleMapper.selectById(id);
        if (role == null) {
            throw new BizException(ErrorCode.ROLE_NOT_FOUND);
        }
        TenantGuard.assertRoleManageable(role);
        if (role.getBuiltin() != null && role.getBuiltin() == 1) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "内置角色不可删除");
        }
        Long members = userRoleMapper.selectCount(
                new LambdaQueryWrapper<SysUserRole>().eq(SysUserRole::getRoleId, id));
        if (members != null && members > 0) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "角色仍有 " + members + " 名成员，请先移除后再删除");
        }
        rolePermissionMapper.delete(
                new LambdaQueryWrapper<com.openforge.auth.entity.SysRolePermission>()
                        .eq(com.openforge.auth.entity.SysRolePermission::getRoleId, id));
        roleMapper.deleteById(id);
    }

    // ===== 成员管理（方案 B5） =====

    /** 角色成员简表（2026-11-29 五域审查：原返回 SysUser 实体，连邮箱等管理字段一并下发）。
     *  非平台租户仅见本租户成员——平台共享角色（如 ADMINS）的成员来自全部租户。 */
    public List<com.openforge.auth.dto.UserBriefResponse> members(Long roleId) {
        requireRole(roleId);
        List<Long> userIds = userRoleMapper.selectList(
                        new LambdaQueryWrapper<SysUserRole>().eq(SysUserRole::getRoleId, roleId))
                .stream().map(SysUserRole::getUserId).toList();
        if (userIds.isEmpty()) {
            return List.of();
        }
        return userMapper.selectBatchIds(userIds).stream()
                .filter(u -> TenantGuard.inScope(u.getTenantId()))
                .map(u -> new com.openforge.auth.dto.UserBriefResponse(
                        u.getId(), u.getUsername(), u.getDisplayName(), u.getOrgId()))
                .toList();
    }

    @Transactional
    public void addMembers(Long roleId, Long operatorId, List<Long> userIds) {
        SysRole role = requireRole(roleId);
        assertAdminsMemberChangeAllowed(operatorId, role);
        for (Long userId : userIds) {
            SysUser user = userMapper.selectById(userId);
            // 租户边界：不存在与跨租户统一按"用户不存在"应答（不泄露他租户账号存在性）
            if (user == null) {
                throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "用户不存在: " + userId);
            }
            TenantGuard.assertUserInScope(user);
            Long exists = userRoleMapper.selectCount(new LambdaQueryWrapper<SysUserRole>()
                    .eq(SysUserRole::getUserId, userId).eq(SysUserRole::getRoleId, roleId));
            if (exists == null || exists == 0) {
                SysUserRole ur = new SysUserRole();
                ur.setUserId(userId);
                ur.setRoleId(roleId);
                userRoleMapper.insert(ur);
            }
        }
    }

    @Transactional
    public void removeMember(Long roleId, Long operatorId, Long userId) {
        SysRole role = requireRole(roleId);
        assertAdminsMemberChangeAllowed(operatorId, role);
        SysUser target = userMapper.selectById(userId);
        if (target != null && !TenantGuard.inScope(target.getTenantId())) {
            // 跨租户目标：静默不处理（与"用户不存在"同样无副作用，且应答无差别）
            return;
        }
        userRoleMapper.delete(new LambdaQueryWrapper<SysUserRole>()
                .eq(SysUserRole::getRoleId, roleId).eq(SysUserRole::getUserId, userId));
    }

    /** ADMINS 组完整性（2026-11-28 复核④实锤）：持 role:assign 者可对任意角色增删成员——
     *  可把普通用户提权进管理员组、或把固定 admin 移出管理员组。ADMINS 成员变更仅 SUPER 可操作。 */
    private void assertAdminsMemberChangeAllowed(Long operatorId, SysRole role) {
        if (!"ADMINS".equals(role.getRoleCode())) {
            return;
        }
        SysUser operator = operatorId == null ? null : userMapper.selectById(operatorId);
        if (operator == null || !"SUPER".equals(operator.getUserType())) {
            throw new BizException(ErrorCode.FORBIDDEN, "管理员组（ADMINS）成员仅固定 admin 可维护");
        }
    }

    private SysRole requireRole(Long roleId) {
        SysRole role = roleMapper.selectById(roleId);
        if (role == null) {
            throw new BizException(ErrorCode.ROLE_NOT_FOUND);
        }
        return role;
    }

    /** 全量覆盖式分配：先清空再插入（事务内）。
     *  2026-11-28 子代理审查实锤（复核④同族）：持 role:assign 可给自己绑 ADMINS、或清空 admin
     *  的角色——目标/新增角色含 ADMINS 时仅 SUPER 可操作。 */
    @Transactional
    public void assignRoles(Long userId, Long operatorId, List<Long> roleIds) {
        // 目标用户必须存在且在操作者租户范围内（此前不校验：可为不存在的 id 落下孤儿绑定，
        // 且能把其他租户的用户拉进任意角色）
        SysUser target = userMapper.selectById(userId);
        if (target == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "用户不存在");
        }
        TenantGuard.assertUserInScope(target);
        if (roleIds != null && !roleIds.isEmpty()) {
            SysRole admins = roleMapper.selectOne(new LambdaQueryWrapper<SysRole>()
                    .eq(SysRole::getRoleCode, "ADMINS"));
            if (admins != null && roleIds.contains(admins.getId())) {
                assertAdminsMemberChangeAllowed(operatorId, admins);
            }
        }
        if (roleIds == null || roleIds.isEmpty()) {
            userRoleMapper.delete(new LambdaQueryWrapper<SysUserRole>().eq(SysUserRole::getUserId, userId));
            return;
        }
        Long validCount = roleMapper.selectCount(
                new LambdaQueryWrapper<SysRole>().in(SysRole::getId, roleIds));
        if (validCount == null || validCount != roleIds.stream().distinct().count()) {
            throw new BizException(ErrorCode.ROLE_NOT_FOUND);
        }
        userRoleMapper.delete(new LambdaQueryWrapper<SysUserRole>().eq(SysUserRole::getUserId, userId));
        roleIds.stream().distinct().forEach(roleId -> {
            SysUserRole ur = new SysUserRole();
            ur.setUserId(userId);
            ur.setRoleId(roleId);
            userRoleMapper.insert(ur);
        });
        securityLogService.audit(null, "ROLE_ASSIGN", "USER",
                String.valueOf(userId), "覆盖式分配角色: " + roleIds);
    }

    /** 用户信息 + 角色编码列表（/users/me 用）。用户不存在返回 null 由调用方决定响应。
     *  停用角色（enabled=0）不下发——与权限点解析口径一致。 */
    public List<String> getRoleCodesOfUser(Long userId) {
        List<SysUserRole> bindings = userRoleMapper.selectList(
                new LambdaQueryWrapper<SysUserRole>().eq(SysUserRole::getUserId, userId));
        if (bindings.isEmpty()) {
            return Collections.emptyList();
        }
        List<Long> roleIds = bindings.stream().map(SysUserRole::getRoleId).toList();
        return roleMapper.selectBatchIds(roleIds).stream()
                .filter(r -> !Integer.valueOf(0).equals(r.getEnabled()))
                .map(SysRole::getRoleCode).toList();
    }

    public SysUser findUser(Long userId) {
        return userMapper.selectById(userId);
    }
}
