package com.openforge.workflow;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.fasterxml.jackson.databind.JsonNode;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PermissionView;
import com.openforge.security.PrincipalQueryClient;
import com.openforge.security.PrincipalResolution;
import com.openforge.workflow.entity.WorkflowDef;
import com.openforge.workflow.mapper.WorkflowDefMapper;
import com.openforge.workflow.service.WorkflowEngine;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.test.web.servlet.MockMvc;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 定义体检端点 GET /api/v1/workflow/defs/health：只读，按 workflow:view 把关，返回每个流程键最新一版的
 * 审批人可达情况（口径见 WorkflowEngine#defHealth）。权限目录与审批人目录（auth 侧）以 MockBean 替换。
 * 服务层的口径用例在 WorkflowApproverValidationTest，这里只钉契约：路由、权限门、响应形状。
 */
@SpringBootTest
@AutoConfigureMockMvc
class WorkflowDefHealthIntegrationTest {

    private static final String PATH = "/api/v1/workflow/defs/health";
    private static final String PREFIX = "approver-val-health-endpoint-";
    private static final String VIEWER = "1";
    private static final String OUTSIDER = "2";

    /** 开始 → 初审（角色 ADMIN）→ 结束。 */
    private static final String DEFINITION = """
            {
              "nodes": [
                {"id": "start", "type": "START"},
                {"id": "a1", "type": "APPROVAL", "name": "初审", "assignee": {"type": "ROLE", "value": "ADMIN"}},
                {"id": "end", "type": "END"}
              ],
              "edges": [{"from": "start", "to": "a1"}, {"from": "a1", "to": "end"}]
            }
            """;

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private WorkflowEngine engine;

    @Autowired
    private WorkflowDefMapper defMapper;

    @Autowired
    private com.fasterxml.jackson.databind.ObjectMapper objectMapper;

    @MockBean
    private PermissionQueryClient permissionQueryClient;

    @MockBean
    private PrincipalQueryClient principalQueryClient;

    /** H2 同名库跨测试类共享：用后即清。 */
    @AfterEach
    void cleanDefs() {
        defMapper.delete(new LambdaQueryWrapper<WorkflowDef>().likeRight(WorkflowDef::getDefKey, PREFIX));
    }

    /** 权限：用户 1 有 workflow:view，用户 2 什么都没有；审批人目录：角色 ADMIN 启用。 */
    @BeforeEach
    void stubDirectories() {
        when(permissionQueryClient.fetch(1L))
                .thenReturn(new PermissionView(1L, "NORMAL", List.of(), List.of("workflow:view")));
        when(permissionQueryClient.fetch(2L)).thenReturn(new PermissionView(2L, "NORMAL", List.of(), List.of()));
        directoryRoleEnabled(true);
    }

    private void directoryRoleEnabled(boolean enabled) {
        when(principalQueryClient.resolve(anyCollection(), anyCollection())).thenAnswer(inv -> {
            Collection<String> codes = inv.getArgument(0);
            List<PrincipalResolution.ResolvedRole> roles = new ArrayList<>();
            if (codes.contains("ADMIN")) {
                roles.add(new PrincipalResolution.ResolvedRole("ADMIN", enabled));
            }
            return new PrincipalResolution(roles, List.of());
        });
    }

    /** 以给定用户调体检端点，断言 200 且业务码 0，返回 data 里 defKey 的那一项。 */
    private JsonNode healthOf(String defKey, String userId) throws Exception {
        String body = mockMvc.perform(get(PATH).header("X-User-Id", userId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        JsonNode data = objectMapper.readTree(body).get("data");
        assertThat(data.isArray()).as("data 应是数组").isTrue();
        for (JsonNode item : data) {
            if (defKey.equals(item.get("defKey").asText())) {
                return item;
            }
        }
        throw new AssertionError("体检结果里没有 " + defKey + ": " + body);
    }

    @Test
    @DisplayName("有 workflow:view：已发布定义在结果里，审批人失效后逐节点点名原因，恢复后不列问题")
    void listsUnreachableApprovers() throws Exception {
        String defKey = PREFIX + "role";
        engine.deploy(defKey, "端点体检", DEFINITION, 1L);

        assertThat(healthOf(defKey, VIEWER).get("problems").isEmpty()).as("审批人可达时不列问题").isTrue();

        // 发布之后角色被停用
        directoryRoleEnabled(false);
        JsonNode item = healthOf(defKey, VIEWER);
        assertThat(item.get("name").asText()).isEqualTo("端点体检");
        assertThat(item.get("version").asInt()).isEqualTo(1);
        assertThat(item.get("problems")).hasSize(1);
        assertThat(item.get("problems").get(0).asText()).isEqualTo("节点「初审」角色已停用: ADMIN");
    }

    @Test
    @DisplayName("没有 workflow:view：403，不进引擎（不查审批人目录）")
    void requiresViewPermission() throws Exception {
        mockMvc.perform(get(PATH).header("X-User-Id", OUTSIDER))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(2004))
                .andExpect(jsonPath("$.message").value("无操作权限: workflow:view"));
        verifyNoInteractions(principalQueryClient);
    }

    @Test
    @DisplayName("缺网关信任头：401（须经由网关访问）")
    void requiresGatewayHeader() throws Exception {
        mockMvc.perform(get(PATH)).andExpect(status().isUnauthorized()).andExpect(jsonPath("$.code").value(2001));
    }

    @Test
    @DisplayName("响应形状：defKey / name / version / problems 四个字段")
    void responseShape() throws Exception {
        String defKey = PREFIX + "shape";
        engine.deploy(defKey, "端点体检", DEFINITION, 1L);
        JsonNode item = healthOf(defKey, VIEWER);
        List<String> fields = new ArrayList<>();
        item.fieldNames().forEachRemaining(fields::add);
        assertThat(fields).containsExactly("defKey", "name", "version", "problems");
    }
}
