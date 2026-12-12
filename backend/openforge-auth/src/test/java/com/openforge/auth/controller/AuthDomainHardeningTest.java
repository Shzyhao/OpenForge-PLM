package com.openforge.auth.controller;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.openforge.auth.dto.CreateUserRequest;
import com.openforge.auth.entity.SysModule;
import com.openforge.auth.entity.SysOrg;
import com.openforge.auth.entity.SysPermission;
import com.openforge.auth.entity.SysRole;
import com.openforge.auth.entity.SysUser;
import com.openforge.auth.mapper.ModuleMapper;
import com.openforge.auth.mapper.PermissionMapper;
import com.openforge.auth.mapper.RoleMapper;
import com.openforge.auth.service.OrgService;
import com.openforge.auth.service.PermissionService;
import com.openforge.auth.service.RbacService;
import com.openforge.auth.service.SecurityLogService;
import com.openforge.auth.service.UserAdminService;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.tenant.TenantContext;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.test.web.servlet.MockMvc;

import java.time.LocalDateTime;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.hamcrest.Matchers.containsString;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * auth 域加固（2026-11-29 五域审查遗留项）：心跳不写审计 / 模块启停定点更新 /
 * 组织与 RBAC 租户边界 / 角色成员简表与读门控 / 角色启停生效 / 登录日志 IP 取最后一跳。
 */
@SpringBootTest
@AutoConfigureMockMvc
class AuthDomainHardeningTest {

    private static final Long ADMIN_ID = 1L;

    @Autowired
    private MockMvc mockMvc;
    @Autowired
    private SecurityLogService securityLogService;
    @Autowired
    private ModuleMapper moduleMapper;
    @Autowired
    private OrgService orgService;
    @Autowired
    private RbacService rbacService;
    @Autowired
    private PermissionService permissionService;
    @Autowired
    private UserAdminService userAdminService;
    @Autowired
    private RoleMapper roleMapper;
    @Autowired
    private PermissionMapper permissionMapper;

    private long auditCount(String action, String targetId) {
        return securityLogService.auditLogs(1, 500, action).getRecords().stream()
                .filter(a -> targetId.equals(a.getTargetId())).count();
    }

    private void registerModule(String key, String version) throws Exception {
        mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                        .post("/api/v1/internal/modules")
                        .header("X-Internal-Token", "openforge-internal-dev-token")
                        .contentType("application/json")
                        .content("{\"moduleKey\":\"" + key + "\",\"moduleType\":\"BUSINESS\",\"displayName\":\"探针\","
                                + "\"version\":\"" + version + "\",\"routes\":[\"/api/v1/" + key + "-route\"],\"dependencies\":[]}"))
                .andExpect(jsonPath("$.code").value(0));
    }

    @Test
    @DisplayName("模块注册审计：首次注册与版本变更留痕，纯心跳不再落审计行（原每模块每天 1440 行）")
    void heartbeatNoLongerWritesAudit() throws Exception {
        String key = "hb_audit_probe";
        try {
            registerModule(key, "1.0.0");
            registerModule(key, "1.0.0"); // 心跳：同版本重注册
            assertThat(auditCount("MODULE_REGISTER", key)).isEqualTo(1);

            registerModule(key, "1.0.1"); // 重新部署：版本变更留痕
            assertThat(auditCount("MODULE_REGISTER", key)).isEqualTo(2);
            assertThat(auditCount("MODULE_HEARTBEAT", key)).isZero();
        } finally {
            moduleMapper.delete(new LambdaQueryWrapper<SysModule>().eq(SysModule::getModuleKey, key));
        }
    }

    @Test
    @DisplayName("模块启停只改 status：不覆盖并发心跳刚写入的心跳时间/服务地址/版本")
    void moduleToggleIsTargetedUpdate() throws Exception {
        String key = "toggle_probe";
        try {
            registerModule(key, "1.0.0");
            SysModule module = moduleMapper.selectOne(
                    new LambdaQueryWrapper<SysModule>().eq(SysModule::getModuleKey, key));
            // 模拟 disable 读到快照之后、写入之前到达的一次心跳（秒级精度，避开 H2 时间戳往返截断）
            LocalDateTime lateHeartbeat = LocalDateTime.now().plusMinutes(5)
                    .truncatedTo(java.time.temporal.ChronoUnit.SECONDS);
            moduleMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<SysModule>()
                    .eq(SysModule::getId, module.getId())
                    .set(SysModule::getHeartbeatAt, lateHeartbeat)
                    .set(SysModule::getServiceUri, "http://localhost:9999")
                    .set(SysModule::getVersion, "9.9.9"));

            mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                            .post("/api/v1/modules/" + key + "/disable")
                            .header("X-User-Id", String.valueOf(ADMIN_ID)))
                    .andExpect(jsonPath("$.code").value(0));
            mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                            .post("/api/v1/modules/" + key + "/enable")
                            .header("X-User-Id", String.valueOf(ADMIN_ID)))
                    .andExpect(jsonPath("$.code").value(0));

            SysModule after = moduleMapper.selectById(module.getId());
            assertThat(after.getStatus()).isEqualTo("ENABLED");
            assertThat(after.getHeartbeatAt()).isEqualTo(lateHeartbeat);
            assertThat(after.getServiceUri()).isEqualTo("http://localhost:9999");
            assertThat(after.getVersion()).isEqualTo("9.9.9");
        } finally {
            moduleMapper.delete(new LambdaQueryWrapper<SysModule>().eq(SysModule::getModuleKey, key));
        }
    }

    @Test
    @DisplayName("组织租户边界：非平台租户只见/只管本租户组织；跨租户按组织不存在应答")
    void orgTreeIsTenantScoped() {
        SysOrg createdMine = null;
        SysOrg createdForeign = null;
        try {
            TenantContext.setTenantId(7101L);
            createdMine = orgService.createOrg("probe_org_mine", "本租户组织", null, 0);
            TenantContext.setTenantId(7102L);
            createdForeign = orgService.createOrg("probe_org_foreign", "他租户组织", null, 0);
            final SysOrg mine = createdMine;
            final SysOrg foreign = createdForeign;

            TenantContext.setTenantId(7101L);
            assertThat(orgService.fullTree()).extracting("id").contains(mine.getId()).doesNotContain(foreign.getId());
            assertThatThrownBy(() -> orgService.updateOrg(foreign.getId(), "越权改名", null))
                    .isInstanceOf(BizException.class)
                    .extracting(e -> ((BizException) e).getErrorCode())
                    .isEqualTo(ErrorCode.ORG_NOT_FOUND);
            assertThatThrownBy(() -> orgService.createOrg("probe_org_child", "子组织", foreign.getId(), 0))
                    .isInstanceOf(BizException.class)
                    .extracting(e -> ((BizException) e).getErrorCode())
                    .isEqualTo(ErrorCode.ORG_NOT_FOUND);

            // 平台租户不受限：可见全部
            TenantContext.clear();
            assertThat(orgService.fullTree()).extracting("id").contains(mine.getId(), foreign.getId());
        } finally {
            TenantContext.clear();
            for (SysOrg org : new SysOrg[]{createdMine, createdForeign}) {
                if (org != null) {
                    orgService.deleteOrg(org.getId());
                }
            }
        }
    }

    @Test
    @DisplayName("创建角色：请求体里的描述随定义落库（此前创建接口不收，前端新建表单填了即丢）")
    void createRoleEndpointPersistsDescription() throws Exception {
        String code = "probe_create_role_" + System.nanoTime();
        mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                        .post("/api/v1/roles")
                        .header("X-User-Id", String.valueOf(ADMIN_ID))
                        .contentType("application/json")
                        .content("{\"roleCode\":\"" + code + "\",\"roleName\":\"创建探针角色\","
                                + "\"description\":\"创建探针描述\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.description").value("创建探针描述"));
        SysRole saved = roleMapper.selectOne(
                new LambdaQueryWrapper<SysRole>().eq(SysRole::getRoleCode, code));
        try {
            assertThat(saved.getDescription()).isEqualTo("创建探针描述");
        } finally {
            roleMapper.deleteById(saved.getId());
        }
    }

    private String roleJson(String roleCode, String roleName, String description) {
        return "{\"roleCode\":\"" + roleCode + "\",\"roleName\":\"" + roleName + "\","
                + "\"description\":\"" + description + "\"}";
    }

    @Test
    @DisplayName("创建角色：描述以列宽 255 为界——255 落库，256 在入参校验拦下（不落库，报错点到字段）")
    void createRoleDescriptionBoundary() throws Exception {
        String code = "probe_role_len_" + System.nanoTime();
        String maxDescription = "描".repeat(255);
        mockMvc.perform(post("/api/v1/roles")
                        .header("X-User-Id", String.valueOf(ADMIN_ID))
                        .contentType("application/json")
                        .content(roleJson(code, "长度探针角色", maxDescription)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0));
        SysRole saved = roleMapper.selectOne(
                new LambdaQueryWrapper<SysRole>().eq(SysRole::getRoleCode, code));
        try {
            assertThat(saved.getDescription()).hasSize(255);

            // 校验文案随 JVM 语言环境变，只认报错点到的字段名（兜底路径的「数据不合法」不含字段名）
            mockMvc.perform(post("/api/v1/roles")
                            .header("X-User-Id", String.valueOf(ADMIN_ID))
                            .contentType("application/json")
                            .content(roleJson(code + "x", "长度探针角色", maxDescription + "多")))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.code").value(1000))
                    .andExpect(jsonPath("$.message").value(containsString("description")));
            assertThat(roleMapper.selectCount(
                    new LambdaQueryWrapper<SysRole>().eq(SysRole::getRoleCode, code + "x"))).isZero();
        } finally {
            roleMapper.deleteById(saved.getId());
        }
    }

    @Test
    @DisplayName("编辑角色：名称/描述与创建同一长度口径——超长在入参校验拦下且不落库，边界内的照常保存（此前入参不校验）")
    void updateRoleFieldLengthBoundary() throws Exception {
        SysRole role = rbacService.createRole("probe_role_len_" + System.nanoTime(), "长度探针角色", "原描述");
        try {
            mockMvc.perform(put("/api/v1/roles/" + role.getId())
                            .header("X-User-Id", String.valueOf(ADMIN_ID))
                            .contentType("application/json")
                            .content("{\"description\":\"" + "描".repeat(256) + "\"}"))
                    .andExpect(jsonPath("$.code").value(1000))
                    .andExpect(jsonPath("$.message").value(containsString("description")));
            mockMvc.perform(put("/api/v1/roles/" + role.getId())
                            .header("X-User-Id", String.valueOf(ADMIN_ID))
                            .contentType("application/json")
                            .content("{\"roleName\":\"" + "名".repeat(129) + "\"}"))
                    .andExpect(jsonPath("$.code").value(1000))
                    .andExpect(jsonPath("$.message").value(containsString("roleName")));
            SysRole untouched = roleMapper.selectById(role.getId());
            assertThat(untouched.getRoleName()).isEqualTo("长度探针角色");
            assertThat(untouched.getDescription()).isEqualTo("原描述");

            // 边界内：名称 128 / 描述 255
            mockMvc.perform(put("/api/v1/roles/" + role.getId())
                            .header("X-User-Id", String.valueOf(ADMIN_ID))
                            .contentType("application/json")
                            .content("{\"roleName\":\"" + "名".repeat(128) + "\","
                                    + "\"description\":\"" + "描".repeat(255) + "\"}"))
                    .andExpect(jsonPath("$.code").value(0));
            SysRole saved = roleMapper.selectById(role.getId());
            assertThat(saved.getRoleName()).hasSize(128);
            assertThat(saved.getDescription()).hasSize(255);
        } finally {
            rbacService.deleteRole(role.getId());
        }
    }

    @Test
    @DisplayName("角色成员读端点：需 role:assign；响应为简表（不含邮箱等管理字段）；他租户成员不可见")
    void roleMembersAreGatedAndBrief() throws Exception {
        SysRole role = rbacService.createRole("probe_members_role", "成员探针角色");
        Long engineerUserId = null;
        SysUser tenantUser = null;
        try {
            CreateUserRequest request = new CreateUserRequest();
            request.setUsername("probe_members_user");
            request.setPassword("Probe12345");
            request.setEmail("probe-members@example.com");
            request.setRoleIds(List.of(role.getId()));
            engineerUserId = userAdminService.create(request, ADMIN_ID).getId();

            // 无 role:assign（未带信任头 → 401；带一个无该权限的普通用户 → 403）
            mockMvc.perform(get("/api/v1/roles/" + role.getId() + "/members"))
                    .andExpect(status().isUnauthorized());
            mockMvc.perform(get("/api/v1/roles/" + role.getId() + "/members")
                            .header("X-User-Id", String.valueOf(engineerUserId)))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.code").value(2004));

            mockMvc.perform(get("/api/v1/roles/" + role.getId() + "/members")
                            .header("X-User-Id", String.valueOf(ADMIN_ID)))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data[0].username").value("probe_members_user"))
                    .andExpect(jsonPath("$.data[0].email").doesNotExist())
                    .andExpect(jsonPath("$.data[0].passwordHash").doesNotExist());

            // 把一个他租户用户绑进同一角色：非平台租户视角下不可见
            tenantUser = new SysUser();
            tenantUser.setUsername("probe_members_foreign");
            tenantUser.setPasswordHash("x");
            tenantUser.setDisplayName("他租户用户");
            tenantUser.setStatus("ACTIVE");
            tenantUser.setUserType("NORMAL");
            tenantUser.setPasswordUpdatedAt(LocalDateTime.now());
            tenantUser.setFirstLoginChange(0);
            tenantUser.setFailedLoginCount(0);
            tenantUser.setTenantId(7201L);
            tenantUser.setDeleted(0);
            rbacService.assignRoles(insertUser(tenantUser), ADMIN_ID, List.of(role.getId()));

            TenantContext.setTenantId(0L);
            assertThat(rbacService.members(role.getId())).hasSize(2);
            TenantContext.setTenantId(7201L);
            assertThat(rbacService.members(role.getId()))
                    .extracting("username").containsExactly("probe_members_foreign");
        } finally {
            TenantContext.clear();
            if (tenantUser != null && tenantUser.getId() != null) {
                rbacService.assignRoles(tenantUser.getId(), ADMIN_ID, List.of());
                userAdminService.delete(tenantUser.getId(), ADMIN_ID);
            }
            if (engineerUserId != null) {
                rbacService.assignRoles(engineerUserId, ADMIN_ID, List.of());
                userAdminService.delete(engineerUserId, ADMIN_ID);
            }
            rbacService.deleteRole(role.getId());
        }
    }

    @Autowired
    private com.openforge.auth.mapper.UserMapper userMapper;

    private Long insertUser(SysUser user) {
        userMapper.insert(user);
        return user.getId();
    }

    @Test
    @DisplayName("角色启停：停用后权限点与角色编码不再下发、绑定保留；重新启用即恢复")
    void disabledRoleStopsGrantingPermissions() {
        SysRole role = rbacService.createRole("probe_toggle_role", "启停探针角色");
        Long userId = null;
        try {
            SysPermission perm = permissionMapper.selectOne(new LambdaQueryWrapper<SysPermission>()
                    .eq(SysPermission::getPermCode, "material:view"));
            permissionService.bindRolePermissions(role.getId(), List.of(perm.getId()));
            CreateUserRequest request = new CreateUserRequest();
            request.setUsername("probe_toggle_user");
            request.setPassword("Probe12345");
            request.setRoleIds(List.of(role.getId()));
            userId = userAdminService.create(request, ADMIN_ID).getId();

            assertThat(permissionService.getPermissionCodesOfUser(userId)).contains("material:view");
            assertThat(rbacService.getRoleCodesOfUser(userId)).contains("probe_toggle_role");

            rbacService.toggleRole(role.getId(), ADMIN_ID, false);

            assertThat(permissionService.getPermissionCodesOfUser(userId)).isEmpty();
            assertThat(rbacService.getRoleCodesOfUser(userId)).isEmpty();

            rbacService.toggleRole(role.getId(), ADMIN_ID, true);

            assertThat(permissionService.getPermissionCodesOfUser(userId)).contains("material:view");
            assertThat(rbacService.getRoleCodesOfUser(userId)).contains("probe_toggle_role");
        } finally {
            if (userId != null) {
                rbacService.assignRoles(userId, ADMIN_ID, List.of());
                userAdminService.delete(userId, ADMIN_ID);
            }
            rbacService.deleteRole(role.getId());
        }
    }

    @Test
    @DisplayName("登录日志 IP：X-Forwarded-For 仅取最后一跳（前段可伪造）；超长截断到列宽 45；无头回退 remoteAddr")
    void loginIpTakesLastHopOnly() {
        MockHttpServletRequest spoofed = new MockHttpServletRequest();
        spoofed.addHeader("X-Forwarded-For", "1.2.3.4, 10.0.0.9");
        assertThat(AuthController.resolveClientIp(spoofed)).isEqualTo("10.0.0.9");

        MockHttpServletRequest longChain = new MockHttpServletRequest();
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < 8; i++) {
            sb.append("2001:db8:85a3:8d3:1319:8a2e:370:7348,");
        }
        sb.append("203.0.113.7");
        assertThat(sb.length()).isGreaterThan(45);
        // 未设该头 → 回退 remoteAddr
        longChain.setRemoteAddr("127.0.0.2");
        assertThat(AuthController.resolveClientIp(longChain)).isEqualTo("127.0.0.2");

        longChain.addHeader("X-Forwarded-For", sb.toString());
        assertThat(AuthController.resolveClientIp(longChain)).isEqualTo("203.0.113.7");

        MockHttpServletRequest singleLong = new MockHttpServletRequest();
        singleLong.addHeader("X-Forwarded-For", "x".repeat(80));
        assertThat(AuthController.resolveClientIp(singleLong)).hasSize(45);

        MockHttpServletRequest direct = new MockHttpServletRequest();
        direct.setRemoteAddr("192.0.2.55");
        assertThat(AuthController.resolveClientIp(direct)).isEqualTo("192.0.2.55");
    }
}
