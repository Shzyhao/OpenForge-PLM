package com.openforge.auth.controller;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.openforge.auth.client.WorkflowHandoverClient;
import com.openforge.auth.dto.CreateUserRequest;
import com.openforge.auth.entity.SysRole;
import com.openforge.auth.mapper.RoleMapper;
import com.openforge.auth.service.UserAdminService;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.test.web.servlet.MockMvc;

import java.util.List;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 账号可用性（2026-11-29 五域审查 P1）：停用用户/停用租户后旧 JWT 必须失效。
 * 覆盖内部可用性接口、内部权限视图对停用账号返回空集、auth 自身拦截器的停用前置校验。
 */
@SpringBootTest
@AutoConfigureMockMvc
class AccountAccessIntegrationTest {

    private static final String TOKEN = "openforge-internal-dev-token";

    /** 固定 admin（SUPER，id=1）作为操作者 */
    private static final Long ADMIN_ID = 1L;

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private UserAdminService userAdminService;

    @Autowired
    private RoleMapper roleMapper;

    /** 启停用会调流程服务撤销 / 建立审批交接（2026-12-20）：这里只关心账号本身，流程侧的调用替掉。 */
    @MockBean
    private WorkflowHandoverClient workflowHandoverClient;

    private Long createEngineer(String username) {
        SysRole engineer = roleMapper.selectOne(new LambdaQueryWrapper<SysRole>()
                .eq(SysRole::getRoleCode, "ENGINEER"));
        CreateUserRequest request = new CreateUserRequest();
        request.setUsername(username);
        request.setPassword("Probe12345");
        request.setDisplayName("账号可用性探针");
        request.setRoleIds(engineer == null ? List.of() : List.of(engineer.getId()));
        return userAdminService.create(request, ADMIN_ID).getId();
    }

    private void deleteQuietly(Long userId) {
        try {
            userAdminService.delete(userId, ADMIN_ID);
        } catch (RuntimeException ignored) {
            // 探针清理尽力而为
        }
    }

    @Test
    @DisplayName("内部可用性接口：令牌门禁；在用账号返回 active + 账号类型 + 改密时刻")
    void accessEndpointReportsActiveAccount() throws Exception {
        mockMvc.perform(get("/api/v1/internal/users/1/access"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value(2001));
        mockMvc.perform(get("/api/v1/internal/users/1/access")
                        .header("X-Internal-Token", "wrong"))
                .andExpect(status().isUnauthorized());

        mockMvc.perform(get("/api/v1/internal/users/1/access")
                        .header("X-Internal-Token", TOKEN))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.userId").value(1))
                .andExpect(jsonPath("$.data.active").value(true))
                .andExpect(jsonPath("$.data.userType").value("SUPER"))
                .andExpect(jsonPath("$.data.passwordUpdatedAt").isNotEmpty());
    }

    @Test
    @DisplayName("不存在的账号：active=false + 2001（已删除用户的旧令牌随之失效）")
    void missingAccountIsInactive() throws Exception {
        mockMvc.perform(get("/api/v1/internal/users/999999999/access")
                        .header("X-Internal-Token", TOKEN))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.active").value(false))
                .andExpect(jsonPath("$.data.disabledCode").value(2001));
    }

    @Test
    @DisplayName("停用账号：可用性 inactive(2003)、权限视图空集且 active=false；重新启用后恢复")
    void disabledAccountLosesAccessAndPermissions() throws Exception {
        Long userId = createEngineer("acct_access_probe");
        try {
            // 停用前：权限视图携带角色与权限点，active=true
            mockMvc.perform(get("/api/v1/internal/permissions/" + userId)
                            .header("X-Internal-Token", TOKEN))
                    .andExpect(jsonPath("$.data.active").value(true))
                    .andExpect(jsonPath("$.data.permissions").isNotEmpty());

            userAdminService.changeStatus(userId, ADMIN_ID, false);

            mockMvc.perform(get("/api/v1/internal/users/" + userId + "/access")
                            .header("X-Internal-Token", TOKEN))
                    .andExpect(jsonPath("$.data.active").value(false))
                    .andExpect(jsonPath("$.data.disabledCode").value(2003))
                    .andExpect(jsonPath("$.data.passwordUpdatedAt").doesNotExist());
            mockMvc.perform(get("/api/v1/internal/permissions/" + userId)
                            .header("X-Internal-Token", TOKEN))
                    .andExpect(jsonPath("$.code").value(0))
                    .andExpect(jsonPath("$.data.active").value(false))
                    .andExpect(jsonPath("$.data.userType").value("NORMAL"))
                    .andExpect(jsonPath("$.data.roles").isEmpty())
                    .andExpect(jsonPath("$.data.permissions").isEmpty());

            userAdminService.changeStatus(userId, ADMIN_ID, true);

            mockMvc.perform(get("/api/v1/internal/users/" + userId + "/access")
                            .header("X-Internal-Token", TOKEN))
                    .andExpect(jsonPath("$.data.active").value(true))
                    .andExpect(jsonPath("$.data.userType").value("NORMAL"));
        } finally {
            deleteQuietly(userId);
        }
    }

    @Test
    @DisplayName("auth 自身拦截器：停用账号访问带权限注解的端点 → 401(2001)，先于权限判定")
    void authInterceptorRejectsDisabledAccountFirst() throws Exception {
        Long userId = createEngineer("acct_intercept_probe");
        try {
            // 在用但无 user:manage → 2004（权限判定）
            mockMvc.perform(get("/api/v1/users").header("X-User-Id", String.valueOf(userId)))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.code").value(2004));

            userAdminService.changeStatus(userId, ADMIN_ID, false);

            // 停用后：先于权限判定，按令牌失效拒绝
            mockMvc.perform(get("/api/v1/users").header("X-User-Id", String.valueOf(userId)))
                    .andExpect(status().isUnauthorized())
                    .andExpect(jsonPath("$.code").value(2001));
            // 不存在的账号同样拒绝
            mockMvc.perform(get("/api/v1/users").header("X-User-Id", "999999999"))
                    .andExpect(status().isUnauthorized())
                    .andExpect(jsonPath("$.code").value(2001));
        } finally {
            deleteQuietly(userId);
        }
    }

    @Test
    @DisplayName("内部写接口参数校验生效：空白 moduleKey / permCode / action → 1000（@NotBlank 此前形同虚设）")
    void internalWriteBodiesAreValidated() throws Exception {
        mockMvc.perform(post("/api/v1/internal/modules")
                        .header("X-Internal-Token", TOKEN)
                        .contentType("application/json")
                        .content("{\"moduleKey\":\"  \",\"moduleType\":\"KERNEL\"}"))
                .andExpect(jsonPath("$.code").value(1000));
        mockMvc.perform(post("/api/v1/internal/permissions")
                        .header("X-Internal-Token", TOKEN)
                        .contentType("application/json")
                        .content("{\"permCode\":\"\"}"))
                .andExpect(jsonPath("$.code").value(1000));
        mockMvc.perform(post("/api/v1/internal/audit")
                        .header("X-Internal-Token", TOKEN)
                        .contentType("application/json")
                        .content("{\"action\":\"CONN_PUBLISH\"}"))
                .andExpect(jsonPath("$.code").value(1000));
    }
}
