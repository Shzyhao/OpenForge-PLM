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

    private org.springframework.test.web.servlet.ResultActions updateTask(long userId, long taskId, String body) throws Exception {
        return mockMvc.perform(put("/api/v1/projects/tasks/" + taskId).header("X-User-Id", userId)
                .contentType(MediaType.APPLICATION_JSON).content(body));
    }

    private org.springframework.test.web.servlet.ResultActions deleteTask(long userId, long taskId) throws Exception {
        return mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                .delete("/api/v1/projects/tasks/" + taskId).header("X-User-Id", userId));
    }

    @Test
    @DisplayName("任务编辑 / 删除：标题按列宽在入口拦住（256 字符与空标题拒绝，255 放行；加任务同口径）；要 project:manage；不存在的任务与已结项项目的任务被拒；删除后任务列表里没有它")
    void taskEditDeleteValidatedAtEntry() throws Exception {
        when(numberClient.next("project")).thenAnswer(i -> "PRJ" + System.nanoTime());
        mockPerms(1L, "project:manage", "project:view");
        long projectId = createProject("任务编辑校验用例");
        // 加任务的标题同样按列宽在入口拦（此前只有 @NotBlank：256 字符到落库才报错——2026-12-27 独立审查顺带指出）
        mockMvc.perform(post("/api/v1/projects/" + projectId + "/tasks").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"title\":\"" + "长".repeat(256) + "\"}"))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(startsWith("title:")));
        mockMvc.perform(post("/api/v1/projects/" + projectId + "/tasks").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"title\":\"" + "长".repeat(255) + "\"}"))
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.title").value("长".repeat(255)));
        long taskId = JSON.readTree(mockMvc.perform(post("/api/v1/projects/" + projectId + "/tasks").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"title\":\"校验用任务\"}"))
                .andExpect(jsonPath("$.code").value(0))
                .andReturn().getResponse().getContentAsString()).path("data").path("id").asLong();
        String template = "{\"title\":\"%s\",\"assigneeId\":8,\"dueDate\":\"2026-12-31\"}";

        updateTask(1, taskId, template.formatted("长".repeat(256)))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(startsWith("title:")));
        updateTask(1, taskId, template.formatted("   "))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(startsWith("title:")));
        updateTask(1, taskId, template.formatted("长".repeat(255)))
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.id").value(taskId))
                .andExpect(jsonPath("$.data.projectId").value(projectId))
                .andExpect(jsonPath("$.data.title").value("长".repeat(255)))
                .andExpect(jsonPath("$.data.assigneeId").value(8))
                .andExpect(jsonPath("$.data.dueDate").value("2026-12-31"))
                .andExpect(jsonPath("$.data.status").value("TODO"));

        // 权限门禁：只有 project:view 的用户改不了、也删不了
        mockPerms(2L, "project:view");
        updateTask(2, taskId, "{\"title\":\"越权改任务\"}")
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(2004));
        deleteTask(2, taskId)
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(2004));
        mockPerms(1L, "project:manage", "project:view");

        updateTask(1, 999999999L, "{\"title\":\"不存在\"}")
                .andExpect(jsonPath("$.code").value(4001))
                .andExpect(jsonPath("$.message").value("任务不存在"));
        deleteTask(1, 999999999L)
                .andExpect(jsonPath("$.code").value(4001))
                .andExpect(jsonPath("$.message").value("任务不存在"));

        mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                        .post("/api/v1/projects/" + projectId + "/close").header("X-User-Id", 1))
                .andExpect(jsonPath("$.code").value(0));
        updateTask(1, taskId, "{\"title\":\"结项后改\"}")
                .andExpect(jsonPath("$.code").value(3007))
                .andExpect(jsonPath("$.message").value("已结项项目不能编辑任务"));
        deleteTask(1, taskId)
                .andExpect(jsonPath("$.code").value(3007))
                .andExpect(jsonPath("$.message").value("已结项项目不能删除任务"));
    }

    @Test
    @DisplayName("删除任务：成功后任务列表里没有它，统计跟着变；项目的任务数、其它任务不受影响")
    void deleteTaskRemovesRow() throws Exception {
        when(numberClient.next("project")).thenAnswer(i -> "PRJ" + System.nanoTime());
        mockPerms(1L, "project:manage", "project:view");
        long projectId = createProject("任务删除校验用例");
        java.util.List<Long> ids = new java.util.ArrayList<>();
        for (String title : new String[]{"删除用任务甲", "删除用任务乙"}) {
            ids.add(JSON.readTree(mockMvc.perform(post("/api/v1/projects/" + projectId + "/tasks").header("X-User-Id", 1)
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(JSON.writeValueAsString(java.util.Map.of("title", title))))
                    .andExpect(jsonPath("$.code").value(0))
                    .andReturn().getResponse().getContentAsString()).path("data").path("id").asLong());
        }

        deleteTask(1, ids.get(0))
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data").doesNotExist());
        mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                        .get("/api/v1/projects/" + projectId + "/tasks").header("X-User-Id", 1))
                .andExpect(jsonPath("$.data.length()").value(1))
                .andExpect(jsonPath("$.data[0].id").value(ids.get(1)));
        mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                        .get("/api/v1/projects/" + projectId + "/task-stats").header("X-User-Id", 1))
                .andExpect(jsonPath("$.data.TODO").value(1));
    }
}
