package com.openforge.auth.controller;

import com.openforge.auth.client.WorkflowHandoverClient;
import com.openforge.auth.dto.CreateUserRequest;
import com.openforge.auth.entity.SysModule;
import com.openforge.auth.mapper.UserMapper;
import com.openforge.auth.service.ModuleRegistryService;
import com.openforge.auth.service.UserAdminService;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;

import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 用户启停与审批交接的接口层（2026-12-20，用户定）：停用时可指定交接人、启用先撤销交接关系、
 * 给已停用的用户补指定交接人。流程服务以 MockBean 替换，这里钉的是 auth 这边调不调、什么时候调、
 * 失败时怎么应答；交接本身的落库与改派见流程模块的 HandoverIntegrationTest。
 */
@SpringBootTest
@AutoConfigureMockMvc
class UserHandoverIntegrationTest {

    /** 固定 admin（SUPER，id=1）作为操作者 */
    private static final Long ADMIN_ID = 1L;

    private static final String SUFFIX = Long.toString(System.nanoTime());

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private UserAdminService userAdminService;

    @Autowired
    private UserMapper userMapper;

    @MockBean
    private WorkflowHandoverClient workflowClient;

    /** 注册中心替身：按用例决定「流程模块有没有部署」。 */
    @MockBean
    private ModuleRegistryService moduleRegistry;

    private final List<Long> created = new ArrayList<>();

    @AfterEach
    void cleanUp() {
        for (Long id : created) {
            try {
                userAdminService.delete(id, ADMIN_ID);
            } catch (RuntimeException ignored) {
                // 探针清理尽力而为
            }
        }
    }

    private Long createUser(String name, String displayName) {
        CreateUserRequest request = new CreateUserRequest();
        request.setUsername(name + SUFFIX);
        request.setPassword("Probe12345");
        request.setDisplayName(displayName);
        request.setRoleIds(List.of());
        Long id = userAdminService.create(request, ADMIN_ID).getId();
        created.add(id);
        return id;
    }

    private void workflowDeployed(boolean deployed) {
        when(moduleRegistry.findByKey("workflow")).thenReturn(deployed ? new SysModule() : null);
    }

    @Test
    @DisplayName("停用时指定交接人：用户停用，流程服务收到交接；交接调不通时如实报「已停用但交接没完成」")
    void disableWithHandoverCallsWorkflowAndReportsFailureHonestly() throws Exception {
        Long leaver = createUser("hv_leaver_", "离职的人");
        Long successor = createUser("hv_successor_", "接手人");
        workflowDeployed(true);
        when(workflowClient.handover(eq(leaver), eq(successor), eq(ADMIN_ID), anyString(), any()))
                .thenReturn(new WorkflowHandoverClient.Result(leaver, successor, 0, 0));

        mockMvc.perform(post("/api/v1/users/" + leaver + "/disable").header("X-User-Id", String.valueOf(ADMIN_ID))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"handoverUserId\":" + successor + "}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("DISABLED"));
        verify(workflowClient).handover(leaver, successor, ADMIN_ID, "停用时指定交接人", 0L); // 按他的租户走

        // 重新启用，再停一次：这次流程服务调不通
        mockMvc.perform(post("/api/v1/users/" + leaver + "/enable").header("X-User-Id", String.valueOf(ADMIN_ID)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("ACTIVE"));
        doThrow(new BizException(ErrorCode.INTERNAL_ERROR, "流程服务不可用: 连接被拒"))
                .when(workflowClient).handover(eq(leaver), eq(successor), eq(ADMIN_ID), anyString(), any());

        mockMvc.perform(post("/api/v1/users/" + leaver + "/disable").header("X-User-Id", String.valueOf(ADMIN_ID))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"handoverUserId\":" + successor + "}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(ErrorCode.HANDOVER_INCOMPLETE.getCode()))
                .andExpect(jsonPath("$.message").value(
                        "用户已停用，但交接没有完成：流程服务不可用: 连接被拒；可在用户列表里对该用户「指定交接人」重试"));
        assertThat(userMapper.selectById(leaver).getStatus()).isEqualTo("DISABLED");
    }

    @Test
    @DisplayName("停用不带交接人（请求体可省）：只停用——不建交接，但先让他发出的委托规则失效")
    void disableWithoutHandoverExpiresDelegationsOnly() throws Exception {
        Long leaver = createUser("hv_plain_", "只停用");
        workflowDeployed(true);

        mockMvc.perform(post("/api/v1/users/" + leaver + "/disable").header("X-User-Id", String.valueOf(ADMIN_ID)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("DISABLED"));

        verify(workflowClient).expireDelegations(eq(leaver), eq(0L)); // 按他的租户走
        verify(workflowClient, never()).handover(any(), any(), any(), any(), any());
        verify(workflowClient, never()).revoke(any(), any());
    }

    @Test
    @DisplayName("删除用户：先让他发出的委托规则失效；失效不了就不删")
    void deleteExpiresDelegationsFirst() throws Exception {
        Long target = createUser("hv_delete_", "待删除");
        workflowDeployed(true);
        doThrow(new BizException(ErrorCode.INTERNAL_ERROR, "流程服务不可用: 连接被拒"))
                .when(workflowClient).expireDelegations(eq(target), any());

        mockMvc.perform(delete("/api/v1/users/" + target).header("X-User-Id", String.valueOf(ADMIN_ID)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(ErrorCode.INTERNAL_ERROR.getCode()))
                .andExpect(jsonPath("$.message").value("流程服务不可用: 连接被拒"));
        assertThat(userMapper.selectById(target)).isNotNull();

        doReturn(2).when(workflowClient).expireDelegations(eq(target), any());
        mockMvc.perform(delete("/api/v1/users/" + target).header("X-User-Id", String.valueOf(ADMIN_ID)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0));
        assertThat(userMapper.selectById(target)).isNull();
    }

    @Test
    @DisplayName("启用：先撤销交接关系，撤不掉就不启用、状态不动；撤成了才启用")
    void enableRevokesTheHandoverFirst() throws Exception {
        Long leaver = createUser("hv_revoke_", "待启用");
        userAdminService.changeStatus(leaver, ADMIN_ID, false);
        workflowDeployed(true);
        doThrow(new BizException(ErrorCode.INTERNAL_ERROR, "流程服务不可用: 超时"))
                .when(workflowClient).revoke(eq(leaver), any());

        mockMvc.perform(post("/api/v1/users/" + leaver + "/enable").header("X-User-Id", String.valueOf(ADMIN_ID)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(ErrorCode.INTERNAL_ERROR.getCode()))
                .andExpect(jsonPath("$.message").value("流程服务不可用: 超时"));
        assertThat(userMapper.selectById(leaver).getStatus()).isEqualTo("DISABLED");

        // 流程服务恢复了：撤销成功，这次才启用
        doReturn(true).when(workflowClient).revoke(eq(leaver), any());
        mockMvc.perform(post("/api/v1/users/" + leaver + "/enable").header("X-User-Id", String.valueOf(ADMIN_ID)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("ACTIVE"));
        verify(workflowClient, times(2)).revoke(eq(leaver), any());
    }

    @Test
    @DisplayName("没部署流程服务（注册中心里没有 workflow）：启用照常、名下没办完的事查回来是零、补交接明确说用不到，都不调流程服务")
    void enableSkipsWorkflowWhenItIsNotDeployed() throws Exception {
        Long leaver = createUser("hv_nodeploy_", "无流程");
        userAdminService.changeStatus(leaver, ADMIN_ID, false);
        workflowDeployed(false);

        mockMvc.perform(post("/api/v1/users/" + leaver + "/enable").header("X-User-Id", String.valueOf(ADMIN_ID)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("ACTIVE"));

        mockMvc.perform(get("/api/v1/users/" + leaver + "/handover-pending").header("X-User-Id", String.valueOf(ADMIN_ID)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.openTasks").value(0))
                .andExpect(jsonPath("$.data.handoverTo").doesNotExist());
        // 回到停用态（没部署流程服务：停用不调流程服务），补交接明确说用不到
        userAdminService.changeStatus(leaver, ADMIN_ID, false);
        workflowDeployed(false);
        mockMvc.perform(post("/api/v1/users/" + leaver + "/handover").header("X-User-Id", String.valueOf(ADMIN_ID))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"toUserId\":" + ADMIN_ID + "}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(ErrorCode.MODULE_NOT_FOUND.getCode()))
                .andExpect(jsonPath("$.message").value("没有部署流程模块，用不到审批交接"));

        verifyNoInteractions(workflowClient);
    }

    @Test
    @DisplayName("给已停用的用户指定交接人：在用的用户拒绝；已停用的调流程服务并带回改派数")
    void handoverForDisabledUser() throws Exception {
        Long active = createUser("hv_active_", "在用");
        Long disabled = createUser("hv_disabled_", "已停用");
        Long successor = createUser("hv_takeover_", "接手");
        userAdminService.changeStatus(disabled, ADMIN_ID, false);
        workflowDeployed(true);

        mockMvc.perform(post("/api/v1/users/" + active + "/handover").header("X-User-Id", String.valueOf(ADMIN_ID))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"toUserId\":" + successor + "}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(ErrorCode.INVALID_ARGUMENT.getCode()))
                .andExpect(jsonPath("$.message").value("该用户没有停用，无需交接（停用时可直接指定交接人）"));

        when(workflowClient.handover(eq(disabled), eq(successor), eq(ADMIN_ID), anyString(), any()))
                .thenReturn(new WorkflowHandoverClient.Result(disabled, successor, 2, 1));
        mockMvc.perform(post("/api/v1/users/" + disabled + "/handover").header("X-User-Id", String.valueOf(ADMIN_ID))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"toUserId\":" + successor + "}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.transferredTasks").value(2))
                .andExpect(jsonPath("$.data.runningInstances").value(1));
        verify(workflowClient, never()).handover(eq(active), any(), any(), anyString(), any());
    }

    @Test
    @DisplayName("名下没办完的事：待办数 / 在途实例数 / 现任交接人（带显示名）")
    void pendingEndpointReturnsCountsAndCurrentHandover() throws Exception {
        Long leaver = createUser("hv_pending_", "待查");
        Long successor = createUser("hv_current_", "现任交接人");
        workflowDeployed(true);
        when(workflowClient.pending(eq(leaver), any()))
                .thenReturn(new WorkflowHandoverClient.Pending(3, 2, successor));

        mockMvc.perform(get("/api/v1/users/" + leaver + "/handover-pending").header("X-User-Id", String.valueOf(ADMIN_ID)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.openTasks").value(3))
                .andExpect(jsonPath("$.data.runningInstances").value(2))
                .andExpect(jsonPath("$.data.handoverTo").value(successor.intValue()))
                .andExpect(jsonPath("$.data.handoverName").value("现任交接人"));
    }

    @Test
    @DisplayName("新接口同样要 user:manage：没有权限点的在用账号 2004，且不向流程服务发问")
    void newEndpointsRequireUserManage() throws Exception {
        Long outsider = createUser("hv_outsider_", "无关人员");
        Long target = createUser("hv_target_", "被操作");

        mockMvc.perform(get("/api/v1/users/" + target + "/handover-pending")
                        .header("X-User-Id", String.valueOf(outsider)))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(ErrorCode.FORBIDDEN.getCode()));
        mockMvc.perform(post("/api/v1/users/" + target + "/handover")
                        .header("X-User-Id", String.valueOf(outsider))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"toUserId\":" + outsider + "}"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(ErrorCode.FORBIDDEN.getCode()));

        verifyNoInteractions(workflowClient);
    }
}
