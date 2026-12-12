package com.openforge.auth.controller;

import com.openforge.auth.dto.AssignRolesRequest;
import com.openforge.auth.dto.CreateRoleRequest;
import com.openforge.auth.entity.SysRole;
import com.openforge.auth.service.PermissionService;
import com.openforge.auth.service.RbacService;
import com.openforge.common.annotation.RequirePermission;
import com.openforge.common.api.ApiResponse;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Size;
import lombok.RequiredArgsConstructor;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.Map;

/**
 * 角色管理接口。
 */
@RestController
@RequestMapping("/api/v1/roles")
@RequiredArgsConstructor
public class RoleController {

    private final RbacService rbacService;
    private final PermissionService permissionService;

    @GetMapping
    public ApiResponse<List<SysRole>> list() {
        return ApiResponse.ok(rbacService.listRoles());
    }

    @PostMapping
    @RequirePermission("role:create")
    public ApiResponse<SysRole> create(@Valid @RequestBody CreateRoleRequest request) {
        return ApiResponse.ok(rbacService.createRole(
                request.getRoleCode(), request.getRoleName(), request.getDescription()));
    }

    /** 编辑角色（B3）：名称/描述。长度与创建同一口径——此前入参不校验，超长值要到落库才被列宽拦下。 */
    @PutMapping("/{id}")
    @RequirePermission("role:create")
    public ApiResponse<SysRole> update(@PathVariable Long id,
                                       @Valid @RequestBody UpdateRoleRequest request) {
        return ApiResponse.ok(rbacService.updateRole(id, request.getRoleName(), request.getDescription()));
    }

    /** 删除角色（B4）：内置/有成员拒绝。 */
    @DeleteMapping("/{id}")
    @RequirePermission("role:create")
    public ApiResponse<Void> delete(@PathVariable Long id) {
        rbacService.deleteRole(id);
        return ApiResponse.ok();
    }

    /** 角色启停（2026-11-29 五域审查：enabled 列半建成——此前无入口且权限解析不读）。停用后权限立即失效，绑定保留。 */
    @PostMapping("/{id}/disable")
    @RequirePermission("role:create")
    public ApiResponse<Void> disable(@PathVariable Long id, HttpServletRequest httpRequest) {
        rbacService.toggleRole(id, currentUserId(httpRequest), false);
        return ApiResponse.ok();
    }

    @PostMapping("/{id}/enable")
    @RequirePermission("role:create")
    public ApiResponse<Void> enable(@PathVariable Long id, HttpServletRequest httpRequest) {
        rbacService.toggleRole(id, currentUserId(httpRequest), true);
        return ApiResponse.ok();
    }

    // ===== 成员管理（B5） =====

    /** 成员简表（2026-11-29 五域审查：原无权限注解且返回 SysUser 实体——任意登录用户可枚举
     *  全部角色成员的邮箱等管理字段）。读门控与成员变更同码位；响应仅含 id/账号/显示名/组织。 */
    @GetMapping("/{id}/members")
    @RequirePermission("role:assign")
    public ApiResponse<List<com.openforge.auth.dto.UserBriefResponse>> members(@PathVariable Long id) {
        return ApiResponse.ok(rbacService.members(id));
    }

    @PostMapping("/{id}/members")
    @RequirePermission("role:assign")
    public ApiResponse<Void> addMembers(@PathVariable Long id,
                                        @RequestBody Map<String, List<Long>> body,
                                        HttpServletRequest httpRequest) {
        rbacService.addMembers(id, currentUserId(httpRequest), body.getOrDefault("userIds", List.of()));
        return ApiResponse.ok();
    }

    @DeleteMapping("/{id}/members/{userId}")
    @RequirePermission("role:assign")
    public ApiResponse<Void> removeMember(@PathVariable Long id, @PathVariable Long userId,
                                          HttpServletRequest httpRequest) {
        rbacService.removeMember(id, currentUserId(httpRequest), userId);
        return ApiResponse.ok();
    }

    // ===== 角色权限矩阵（B6/C 组） =====

    /** 角色权限矩阵读取（2026-11-29 五域审查：读门控漏网）——与矩阵保存同码位。 */
    @GetMapping("/{id}/permissions")
    @RequirePermission("perm:manage")
    public ApiResponse<List<String>> rolePermissions(@PathVariable Long id) {
        return ApiResponse.ok(permissionService.getPermissionCodesOfRole(id));
    }

    /** 角色权限矩阵保存（覆盖式）。 */
    @PutMapping("/{id}/permissions")
    @RequirePermission("perm:manage")
    public ApiResponse<Void> bindPermissions(@PathVariable Long id,
                                             @RequestBody Map<String, List<Long>> body) {
        permissionService.bindRolePermissions(id, body.getOrDefault("permissionIds", List.of()));
        return ApiResponse.ok();
    }

    @lombok.Data
    public static class UpdateRoleRequest {
        /** 可省略或留空（= 不改名）；给了就与创建同上限。 */
        @Size(max = 128)
        private String roleName;

        /** sys_role.description VARCHAR(255)。 */
        @Size(max = 255)
        private String description;
    }

    @PutMapping("/users/{userId}")
    @RequirePermission("role:assign")
    public ApiResponse<Void> assign(@PathVariable Long userId,
                                    @Valid @RequestBody AssignRolesRequest request,
                                    HttpServletRequest httpRequest) {
        rbacService.assignRoles(userId, currentUserId(httpRequest), request.getRoleIds());
        return ApiResponse.ok();
    }

    private Long currentUserId(HttpServletRequest request) {
        String header = request.getHeader("X-User-Id");
        if (header == null) {
            return null;
        }
        try {
            return Long.valueOf(header);
        } catch (NumberFormatException e) {
            return null;
        }
    }
}
