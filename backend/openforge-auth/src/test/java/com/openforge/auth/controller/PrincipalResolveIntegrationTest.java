package com.openforge.auth.controller;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.auth.client.WorkflowHandoverClient;
import com.openforge.auth.dto.CreateUserRequest;
import com.openforge.auth.entity.SysRole;
import com.openforge.auth.entity.SysTenant;
import com.openforge.auth.entity.SysUser;
import com.openforge.auth.mapper.RoleMapper;
import com.openforge.auth.mapper.TenantMapper;
import com.openforge.auth.mapper.UserMapper;
import com.openforge.auth.service.TenantService;
import com.openforge.auth.service.UserAdminService;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 审批人引用解析（流程定义部署前校验的数据源）：只回存在的角色与用户并带可用性，
 * 令牌门禁优先于请求体校验，清单规模有上限。停用口径与登录 / 权限拦截器同源，
 * 可见范围沿用租户边界守卫——部署报错会说出哪个 id 不存在，不能借它探测别租户的账号与角色。
 */
@SpringBootTest
@AutoConfigureMockMvc
class PrincipalResolveIntegrationTest {

    private static final String TOKEN = "openforge-internal-dev-token";

    /** 固定 admin（SUPER，id=1）作为操作者 */
    private static final Long ADMIN_ID = 1L;

    /** 探针角色编码前缀：非内置、可增删 */
    private static final String PROBE = "principal_probe_role";

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private UserAdminService userAdminService;

    @Autowired
    private TenantService tenantService;

    @Autowired
    private RoleMapper roleMapper;

    @Autowired
    private UserMapper userMapper;

    @Autowired
    private TenantMapper tenantMapper;

    @Autowired
    private ObjectMapper objectMapper;

    /** 启停用会调流程服务撤销 / 建立审批交接（2026-12-20）：这里只关心账号本身，流程侧的调用替掉。 */
    @MockBean
    private WorkflowHandoverClient workflowHandoverClient;

    private MvcResult resolve(Map<String, Object> body, String tenantHeader) throws Exception {
        var req = post("/api/v1/internal/principals/resolve")
                .contentType(MediaType.APPLICATION_JSON)
                .header("X-Internal-Token", TOKEN)
                .content(objectMapper.writeValueAsBytes(body));
        if (tenantHeader != null) {
            req = req.header("X-User-Tenant", tenantHeader);
        }
        return mockMvc.perform(req).andReturn();
    }

    /** 平台调用（不带租户头） */
    private JsonNode resolveAsPlatform(Map<String, Object> body) throws Exception {
        return data(resolve(body, null));
    }

    private JsonNode data(MvcResult result) throws Exception {
        assertThat(result.getResponse().getStatus()).as(result.getResponse().getContentAsString()).isEqualTo(200);
        JsonNode json = objectMapper.readTree(result.getResponse().getContentAsString());
        assertThat(json.get("code").intValue()).as(json.toString()).isEqualTo(0);
        return json.get("data");
    }

    private static List<String> roleCodesOf(JsonNode data) {
        return java.util.stream.StreamSupport.stream(data.get("roles").spliterator(), false)
                .map(r -> r.get("roleCode").asText()).toList();
    }

    private static List<Long> userIdsOf(JsonNode data) {
        return java.util.stream.StreamSupport.stream(data.get("users").spliterator(), false)
                .map(u -> u.get("userId").asLong()).toList();
    }

    private SysRole insertRole(String suffix, int enabled, Long tenantId) {
        String code = PROBE + suffix;
        roleMapper.delete(new LambdaQueryWrapper<SysRole>().eq(SysRole::getRoleCode, code));
        SysRole role = new SysRole();
        role.setRoleCode(code);
        role.setRoleName("审批人解析探针" + suffix);
        role.setBuiltin(0);
        role.setEnabled(enabled);
        role.setTenantId(tenantId);
        roleMapper.insert(role);
        return role;
    }

    /** 租户账号直接落行（建租户时没有顺带建用户的入口）；租户行存在且在用，账号才是「在用」。 */
    private SysUser insertUser(String username, long tenantId) {
        SysUser user = new SysUser();
        user.setUsername(username);
        user.setPasswordHash("x");
        user.setDisplayName("审批人解析探针");
        user.setStatus("ACTIVE");
        user.setUserType("NORMAL");
        user.setTenantId(tenantId);
        user.setDeleted(0);
        userMapper.insert(user);
        return user;
    }

    private void deleteQuietly(Long userId) {
        try {
            userAdminService.delete(userId, ADMIN_ID);
        } catch (RuntimeException ignored) {
            // 探针清理尽力而为；失败时直接删行
            userMapper.deleteById(userId);
        }
    }

    @Test
    @DisplayName("令牌门禁：缺失 / 错误令牌 401；令牌先于请求体校验（超限清单 + 无令牌仍是 401）")
    void tokenGateFirst() throws Exception {
        Map<String, Object> oversized = Map.of("roleCodes",
                java.util.stream.IntStream.range(0, 201).mapToObj(i -> "ROLE_" + i).toList());
        mockMvc.perform(post("/api/v1/internal/principals/resolve")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of("roleCodes", List.of("ADMINS")))))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value(2001));
        mockMvc.perform(post("/api/v1/internal/principals/resolve")
                        .header("X-Internal-Token", "wrong")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of("roleCodes", List.of("ADMINS"))))
                )
                .andExpect(status().isUnauthorized());
        mockMvc.perform(post("/api/v1/internal/principals/resolve")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(oversized)))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value(2001));
    }

    @Test
    @DisplayName("现存角色与在用账号：回存在并带可用性；不存在的编码 / id 不出现在结果里")
    void resolvesExistingAndOmitsMissing() throws Exception {
        JsonNode data = resolveAsPlatform(Map.of(
                "roleCodes", List.of("ADMINS", "E2E_NO_SUCH_ROLE"),
                "userIds", List.of(1, 999999999)));

        assertThat(roleCodesOf(data)).containsExactly("ADMINS");
        assertThat(data.get("roles").get(0).get("enabled").asBoolean()).isTrue();
        assertThat(userIdsOf(data)).containsExactly(1L);
        assertThat(data.get("users").get(0).get("active").asBoolean()).isTrue();
        assertThat(data.get("users").get(0).get("disabledCode").isNull()).isTrue();
    }

    @Test
    @DisplayName("停用角色 enabled=false；停用账号 active=false + 2003；重新启用后恢复")
    void disabledRoleAndUserReported() throws Exception {
        SysRole role = insertRole("", 1, 0L);
        CreateUserRequest request = new CreateUserRequest();
        request.setUsername("principal_probe_user");
        request.setPassword("Probe12345");
        request.setDisplayName("审批人解析探针");
        request.setRoleIds(List.of(role.getId()));
        Long userId = userAdminService.create(request, ADMIN_ID).getId();
        try {
            JsonNode active = resolveAsPlatform(Map.of(
                    "roleCodes", List.of(PROBE), "userIds", List.of(userId)));
            assertThat(active.get("roles").get(0).get("enabled").asBoolean()).isTrue();
            assertThat(active.get("users").get(0).get("active").asBoolean()).isTrue();

            roleMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<SysRole>()
                    .eq(SysRole::getId, role.getId())
                    .set(SysRole::getEnabled, 0));
            userAdminService.changeStatus(userId, ADMIN_ID, false);

            JsonNode disabled = resolveAsPlatform(Map.of(
                    "roleCodes", List.of(PROBE), "userIds", List.of(userId)));
            assertThat(disabled.get("roles").get(0).get("enabled").asBoolean()).isFalse();
            assertThat(disabled.get("users").get(0).get("active").asBoolean()).isFalse();
            assertThat(disabled.get("users").get(0).get("disabledCode").intValue()).isEqualTo(2003);

            // 恢复，让 finally 里的清理走正常路径
            userAdminService.changeStatus(userId, ADMIN_ID, true);
            JsonNode restored = resolveAsPlatform(Map.of("userIds", List.of(userId)));
            assertThat(restored.get("users").get(0).get("active").asBoolean()).isTrue();
        } finally {
            // 断言半途失败时账号可能还停着：先恢复再删，免得留下同名残留
            try {
                userAdminService.changeStatus(userId, ADMIN_ID, true);
            } catch (RuntimeException ignored) {
                // 已恢复或已不存在
            }
            deleteQuietly(userId);
            roleMapper.deleteById(role.getId());
        }
    }

    @Test
    @DisplayName("清单上限：角色 > 200 / 用户 > 1000 → 1000；空清单回空集")
    void listSizeLimits() throws Exception {
        MvcResult tooManyRoles = resolve(Map.of("roleCodes",
                java.util.stream.IntStream.range(0, 201).mapToObj(i -> "ROLE_" + i).toList()), null);
        assertThat(objectMapper.readTree(tooManyRoles.getResponse().getContentAsString()).get("code").intValue())
                .isEqualTo(1000);

        MvcResult tooManyUsers = resolve(Map.of("userIds",
                java.util.stream.LongStream.range(0, 1001).boxed().toList()), null);
        assertThat(objectMapper.readTree(tooManyUsers.getResponse().getContentAsString()).get("code").intValue())
                .isEqualTo(1000);

        JsonNode empty = resolveAsPlatform(Map.of("roleCodes", List.of(), "userIds", List.of()));
        assertThat(roleCodesOf(empty)).isEmpty();
        assertThat(userIdsOf(empty)).isEmpty();
    }

    @Test
    @DisplayName("租户可见范围：租户调用者只解析得到本租户账号与本租户 / 平台共享角色；别租户的与平台账号一律不回")
    void tenantScopeApplied() throws Exception {
        SysTenant tenant = tenantService.create("principal_probe_" + System.nanoTime(), "审批人解析探针租户", null);
        Long tenantId = tenant.getId();
        SysRole ownRole = insertRole("_own", 1, tenantId);
        SysRole sharedRole = insertRole("_shared", 1, 0L);
        SysRole foreignRole = insertRole("_foreign", 1, 999_999L);
        SysUser ownUser = insertUser("principal_probe_tenant_user", tenantId);
        try {
            Map<String, Object> asked = Map.of(
                    "roleCodes", List.of(ownRole.getRoleCode(), sharedRole.getRoleCode(), foreignRole.getRoleCode()),
                    "userIds", List.of(ownUser.getId(), 1L));

            // 平台调用（不带租户头）：全部可见
            JsonNode platform = resolveAsPlatform(asked);
            assertThat(roleCodesOf(platform)).containsExactlyInAnyOrder(
                    ownRole.getRoleCode(), sharedRole.getRoleCode(), foreignRole.getRoleCode());
            assertThat(userIdsOf(platform)).containsExactlyInAnyOrder(ownUser.getId(), 1L);

            // 本租户调用者：本租户账号、本租户角色 + 平台共享角色
            JsonNode own = data(resolve(asked, String.valueOf(tenantId)));
            assertThat(roleCodesOf(own)).containsExactlyInAnyOrder(ownRole.getRoleCode(), sharedRole.getRoleCode());
            assertThat(userIdsOf(own)).containsExactly(ownUser.getId());
            assertThat(own.get("users").get(0).get("active").asBoolean()).isTrue();

            // 别的租户调用者：上面那些一概按不存在应答
            JsonNode other = data(resolve(asked, "888888"));
            assertThat(roleCodesOf(other)).containsExactly(sharedRole.getRoleCode());
            assertThat(userIdsOf(other)).isEmpty();
        } finally {
            userMapper.deleteById(ownUser.getId());
            roleMapper.deleteById(ownRole.getId());
            roleMapper.deleteById(sharedRole.getId());
            roleMapper.deleteById(foreignRole.getId());
            tenantMapper.deleteById(tenantId);
        }
    }
}
