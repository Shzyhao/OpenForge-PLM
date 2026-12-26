package com.openforge.project;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.project.client.NumberClient;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PermissionView;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentMatchers;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import java.util.List;

import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.startsWith;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 项目接口入参校验与权限门禁（编辑端点为主）：名称按列宽（project.name VARCHAR(255)）在入口拦住，
 * 计划起止倒挂在入口拒绝，编辑要 project:manage。新建按同口径校验，且被拒的请求不取项目编号。
 */
@SpringBootTest
@AutoConfigureMockMvc
class ProjectRequestValidationTest {

    private static final ObjectMapper JSON = com.fasterxml.jackson.databind.json.JsonMapper.builder().build();

    @Autowired
    private MockMvc mockMvc;

    @MockBean
    private PermissionQueryClient permissionQueryClient;

    @MockBean
    private NumberClient numberClient;

    private void mockPerms(long userId, String... perms) {
        when(permissionQueryClient.fetch(ArgumentMatchers.eq(userId)))
                .thenReturn(new PermissionView(userId, "USER", List.of("USER"), List.of(perms)));
    }

    private long createProject(String name) throws Exception {
        MvcResult ok = mockMvc.perform(post("/api/v1/projects").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(java.util.Map.of("name", name, "description", "入参校验用例"))))
                .andExpect(jsonPath("$.code").value(0))
                .andReturn();
        return JSON.readTree(ok.getResponse().getContentAsString()).path("data").path("id").asLong();
    }

    private org.springframework.test.web.servlet.ResultActions update(long userId, long id, String body) throws Exception {
        return mockMvc.perform(put("/api/v1/projects/" + id).header("X-User-Id", userId)
                .contentType(MediaType.APPLICATION_JSON).content(body));
    }

    @Test
    @DisplayName("编辑项目：名称 255 字符放行、256 字符与空名称在入口拒绝；计划结束早于开始拒绝")
    void updateRequestValidatedAtEntry() throws Exception {
        when(numberClient.next("project")).thenAnswer(i -> "PRJ" + System.nanoTime());
        mockPerms(1L, "project:manage", "project:view");
        long id = createProject("编辑校验用例");
        String template = "{\"name\":\"%s\",\"description\":\"改过了\"}";

        update(1, id, template.formatted("长".repeat(256)))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(startsWith("name:")));
        update(1, id, template.formatted("   "))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(startsWith("name:")));
        // 入口被拒的请求没有落库
        mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                        .get("/api/v1/projects/" + id).header("X-User-Id", 1))
                .andExpect(jsonPath("$.data.name").value("编辑校验用例"));

        update(1, id, template.formatted("长".repeat(255)))
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.name").value("长".repeat(255)))
                .andExpect(jsonPath("$.data.description").value("改过了"));

        update(1, id, "{\"name\":\"起止倒挂\",\"plannedStart\":\"2026-12-31\",\"plannedEnd\":\"2026-01-01\"}")
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(containsString("计划结束日期不能早于开始日期")));
    }

    @Test
    @DisplayName("权限门禁：只有 project:view 的用户不能编辑（403 / 2004），有 project:manage 放行")
    void updateRequiresManagePermission() throws Exception {
        when(numberClient.next("project")).thenAnswer(i -> "PRJ" + System.nanoTime());
        mockPerms(1L, "project:manage", "project:view");
        long id = createProject("编辑权限用例");

        mockPerms(2L, "project:view");
        update(2, id, "{\"name\":\"越权改名\"}")
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(2004));

        update(1, id, "{\"name\":\"有权改名\"}")
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.name").value("有权改名"));
    }

    @Test
    @DisplayName("新建项目：名称超列宽、计划结束早于开始同样拒绝；被拒的请求不取项目编号（编号是对编号模块的远程取号，取了回不来）")
    void rejectedCreateDoesNotTakeNumber() throws Exception {
        mockPerms(1L, "project:manage", "project:view");
        when(numberClient.next("project")).thenAnswer(i -> "PRJ" + System.nanoTime());

        mockMvc.perform(post("/api/v1/projects").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"name\":\"起止倒挂\",\"plannedStart\":\"2026-12-31\",\"plannedEnd\":\"2026-01-01\"}"))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(containsString("计划结束日期不能早于开始日期")));
        mockMvc.perform(post("/api/v1/projects").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(java.util.Map.of("name", "长".repeat(256)))))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(startsWith("name:")));

        verify(numberClient, never()).next(ArgumentMatchers.anyString());
    }
}
