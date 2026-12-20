package com.openforge.workflow;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.tenant.TenantContext;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PermissionView;
import com.openforge.security.PrincipalQueryClient;
import com.openforge.security.PrincipalResolution;
import com.openforge.workflow.entity.WorkflowDef;
import com.openforge.workflow.entity.WorkflowDelegate;
import com.openforge.workflow.entity.WorkflowHandover;
import com.openforge.workflow.entity.WorkflowInstance;
import com.openforge.workflow.entity.WorkflowTask;
import com.openforge.workflow.mapper.WorkflowDelegateMapper;
import com.openforge.workflow.mapper.WorkflowDefMapper;
import com.openforge.workflow.mapper.WorkflowHandoverMapper;
import com.openforge.workflow.mapper.WorkflowInstanceMapper;
import com.openforge.workflow.mapper.WorkflowTaskMapper;
import com.openforge.workflow.service.DelegateService;
import com.openforge.workflow.service.HandoverService;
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

import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.hamcrest.Matchers.notNullValue;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 审批交接（V7，用户 2026-12-20 定）：用户停用之后，名下的审批要有交接人接手。
 * 指定交接人 = 名下未办理的待办改派 + 记下交接关系（之后在途流程走到他这一步时任务直接派给交接人）+ 委托规则失效；
 * 重新启用时撤销。审批人目录（auth 侧）以 MockBean 替换，给它一份可变目录模拟「人停用 / 删除之后才交接」。
 * H2 同名库跨测试类共享：清点类断言（待办数 / 在途实例数）一律与用例开头的基数比，不假设库里只有本类的数据。
 */
@SpringBootTest
@AutoConfigureMockMvc
class HandoverIntegrationTest {

    private static final String PREFIX = "handover-it-";

    private static final String USER_7 = "{\"type\": \"USER\", \"value\": \"7\"}";
    private static final String USER_8 = "{\"type\": \"USER\", \"value\": \"8\"}";

    @Autowired
    private HandoverService handoverService;

    @Autowired
    private WorkflowEngine engine;

    @Autowired
    private WorkflowHandoverMapper handoverMapper;

    @Autowired
    private WorkflowTaskMapper taskMapper;

    @Autowired
    private WorkflowInstanceMapper instanceMapper;

    @Autowired
    private WorkflowDefMapper defMapper;

    @Autowired
    private WorkflowDelegateMapper delegateMapper;

    @Autowired
    private DelegateService delegateService;

    @Autowired
    private MockMvc mockMvc;

    @MockBean
    private PermissionQueryClient permissionQueryClient;

    @MockBean
    private PrincipalQueryClient principalQueryClient;

    /** 可变目录：角色 ADMIN 启用；用户 1 / 7 / 8 在用。用例中途改它，模拟审批人停用 / 删除。 */
    private final Map<String, Boolean> roles = new HashMap<>();
    private final Map<Long, PrincipalResolution.ResolvedUser> users = new HashMap<>();

    /** 本用例建的委托规则，用后按 id 清。 */
    private final List<Long> ruleIds = new ArrayList<>();

    @BeforeEach
    void stubDirectory() {
        roles.put("ADMIN", true);
        users.put(1L, new PrincipalResolution.ResolvedUser(1L, true, null));
        users.put(7L, new PrincipalResolution.ResolvedUser(7L, true, null));
        users.put(8L, new PrincipalResolution.ResolvedUser(8L, true, null));
        when(principalQueryClient.resolve(anyCollection(), anyCollection())).thenAnswer(inv -> {
            Collection<String> codes = inv.getArgument(0);
            Collection<Long> ids = inv.getArgument(1);
            List<PrincipalResolution.ResolvedRole> resolvedRoles = new ArrayList<>();
            codes.forEach(code -> {
                if (roles.containsKey(code)) {
                    resolvedRoles.add(new PrincipalResolution.ResolvedRole(code, roles.get(code)));
                }
            });
            List<PrincipalResolution.ResolvedUser> resolvedUsers = new ArrayList<>();
            ids.forEach(id -> {
                PrincipalResolution.ResolvedUser user = users.get(id);
                if (user != null) {
                    resolvedUsers.add(user);
                }
            });
            return new PrincipalResolution(resolvedRoles, resolvedUsers);
        });
        when(permissionQueryClient.fetch(anyLong())).thenAnswer(inv ->
                new PermissionView(inv.getArgument(0), "NORMAL", List.of("ADMIN"), List.of()));
        clearHandovers(); // 交接关系表只有交接用例在写：前后都清空，免得别的用例的交接关系漏进来
    }

    /** H2 同名库跨测试类共享：本类的定义 / 实例 / 任务 / 委托规则 / 交接关系用后即清。 */
    @AfterEach
    void cleanUp() {
        clearHandovers();
        if (!ruleIds.isEmpty()) {
            delegateMapper.deleteBatchIds(ruleIds);
            ruleIds.clear();
        }
        List<Long> instanceIds = instanceMapper.selectList(new LambdaQueryWrapper<WorkflowInstance>()
                        .likeRight(WorkflowInstance::getDefKey, PREFIX)).stream()
                .map(WorkflowInstance::getId).toList();
        if (!instanceIds.isEmpty()) {
            taskMapper.delete(new LambdaQueryWrapper<WorkflowTask>().in(WorkflowTask::getInstanceId, instanceIds));
        }
        instanceMapper.delete(new LambdaQueryWrapper<WorkflowInstance>().likeRight(WorkflowInstance::getDefKey, PREFIX));
        defMapper.delete(new LambdaQueryWrapper<WorkflowDef>().likeRight(WorkflowDef::getDefKey, PREFIX));
    }

    /** 交接关系表按租户过滤（被交接人的租户）：清表要把用例用到的租户上下文各过一遍。 */
    private void clearHandovers() {
        for (long tenant : new long[]{0L, 5L}) {
            TenantContext.setTenantId(tenant);
            handoverMapper.delete(new LambdaQueryWrapper<WorkflowHandover>());
        }
        TenantContext.clear();
    }

    /** 开始 → 初审（a1）→ 复审（a2）→ 结束。 */
    private static String flow(String a1Assignee, String a2Assignee) {
        return """
                {
                  "nodes": [
                    {"id": "start", "type": "START"},
                    {"id": "a1", "type": "APPROVAL", "name": "初审", "assignee": %s},
                    {"id": "a2", "type": "APPROVAL", "name": "复审", "assignee": %s},
                    {"id": "end", "type": "END"}
                  ],
                  "edges": [{"from": "start", "to": "a1"}, {"from": "a1", "to": "a2"}, {"from": "a2", "to": "end"}]
                }
                """.formatted(a1Assignee, a2Assignee);
    }

    /** 初审（a1）→ 复审（角色 ADMIN，驳回退回初审）→ 结束。 */
    private static String withFallback(String a1Assignee) {
        return """
                {
                  "nodes": [
                    {"id": "start", "type": "START"},
                    {"id": "a1", "type": "APPROVAL", "name": "初审", "assignee": %s},
                    {"id": "a2", "type": "APPROVAL", "name": "复审", "rejectTo": "a1",
                     "assignee": {"type": "ROLE", "value": "ADMIN"}},
                    {"id": "end", "type": "END"}
                  ],
                  "edges": [{"from": "start", "to": "a1"}, {"from": "a1", "to": "a2"}, {"from": "a2", "to": "end"}]
                }
                """.formatted(a1Assignee);
    }

    private WorkflowInstance start(String defKey) {
        return engine.start(defKey, "HANDOVER", 1L, Map.of(), 1L);
    }

    private WorkflowTask openTask(WorkflowInstance instance, String nodeId) {
        return taskMapper.selectList(new LambdaQueryWrapper<WorkflowTask>()
                        .eq(WorkflowTask::getInstanceId, instance.getId())
                        .eq(WorkflowTask::getNodeId, nodeId))
                .stream().filter(WorkflowTask::isOpen).findFirst().orElseThrow();
    }

    /** 名下未办理的待办数（全库口径，与 HandoverService 的改派范围一致）。 */
    private long openTasksOf(Long userId) {
        return taskMapper.selectCount(new LambdaQueryWrapper<WorkflowTask>()
                .eq(WorkflowTask::getAssigneeId, userId).isNull(WorkflowTask::getAction));
    }

    private WorkflowDelegate delegate(Long principalId, Long agentId, String remark) {
        WorkflowDelegate rule = delegateService.create(principalId, agentId, null,
                LocalDateTime.now().minusHours(1), null, remark);
        ruleIds.add(rule.getId());
        return rule;
    }

    @Test
    @DisplayName("指定交接人：名下未办理的待办改派给交接人并留痕，交接人接着办完")
    void handoverMovesOpenTasksAndLeavesTrace() {
        engine.deploy(PREFIX + "move", "交接", flow(USER_7, USER_8), 1L);
        WorkflowInstance instance = start(PREFIX + "move");
        long before = openTasksOf(8L);
        engine.act(openTask(instance, "a1").getId(), 7L, "APPROVE", null); // 走到复审：待办挂在用户 8 名下
        WorkflowTask stuck = openTask(instance, "a2");
        assertThat(stuck.getAssigneeId()).isEqualTo(8L);
        users.remove(8L); // 用户 8 被删除（停用同理）

        HandoverService.Result result = handoverService.handover(8L, 1L, 9L, "离职交接");

        assertThat(result.transferredTasks()).isEqualTo(before + 1);
        WorkflowTask moved = taskMapper.selectById(stuck.getId());
        assertThat(moved.getAssigneeId()).isEqualTo(1L);
        assertThat(moved.getTransferredFrom()).isEqualTo(8L);
        assertThat(openTasksOf(8L)).isZero();
        assertThat(handoverService.ownerOf(8L)).isEqualTo(1L);
        assertThat(handoverService.handoverOf(8L)).isEqualTo(1L);
        assertThat(engine.act(stuck.getId(), 1L, "APPROVE", "接手办理").getState()).isEqualTo("COMPLETED");
    }

    @Test
    @DisplayName("交接之后：在途流程走到他这一步时，任务直接派给交接人（预检按交接人查）；第一个节点就是他的流程发起同理")
    void tasksCreatedAfterwardsGoToTheHandover() {
        engine.deploy(PREFIX + "after", "交接", flow(USER_7, USER_8), 1L);
        engine.deploy(PREFIX + "after-first", "交接", flow(USER_8, USER_7), 1L);
        HandoverService.Pending baseline = handoverService.pending(8L); // 先量基数，再建在途的那一单
        WorkflowInstance instance = start(PREFIX + "after"); // 停在初审，复审是用户 8
        users.remove(8L);

        HandoverService.Result result = handoverService.handover(8L, 1L, 9L, null); // 本流程名下暂无待办：只记交接关系

        assertThat(result.transferredTasks()).isEqualTo((int) baseline.openTasks());
        assertThat(result.runningInstances()).isEqualTo(baseline.runningInstances() + 1);
        WorkflowInstance after = engine.act(openTask(instance, "a1").getId(), 7L, "APPROVE", null);
        assertThat(after.getCurrentNode()).isEqualTo("a2");
        WorkflowTask second = openTask(after, "a2");
        assertThat(second.getAssigneeId()).isEqualTo(1L);
        assertThat(second.getTransferredFrom()).isEqualTo(8L);

        WorkflowTask first = openTask(start(PREFIX + "after-first"), "a1");
        assertThat(first.getAssigneeId()).isEqualTo(1L);
        assertThat(first.getTransferredFrom()).isEqualTo(8L);
    }

    @Test
    @DisplayName("交接人必须现在就能办：不存在 / 已停用 / 本人，一律拒绝且什么都不记")
    void handoverTargetMustBeUsableNow() {
        users.remove(8L);
        users.put(7L, new PrincipalResolution.ResolvedUser(7L, false, 2003));

        assertThatThrownBy(() -> handoverService.handover(8L, 99L, 9L, null))
                .isInstanceOf(BizException.class).hasMessage("交接人不存在: 99");
        assertThatThrownBy(() -> handoverService.handover(8L, 7L, 9L, null))
                .isInstanceOf(BizException.class).hasMessage("交接人账号已停用: 7");
        assertThatThrownBy(() -> handoverService.handover(8L, 8L, 9L, null))
                .isInstanceOf(BizException.class).hasMessage("交接人不能是本人");
        assertThat(handoverService.handoverOf(8L)).isNull();
    }

    @Test
    @DisplayName("重复对同一个人交接（幂等）：不再改派、不报错；换交接人则改指向，已转出去的不追着改")
    void handoverIsIdempotentAndCanBeRedirected() {
        engine.deploy(PREFIX + "again", "交接", flow(USER_7, USER_8), 1L);
        WorkflowInstance instance = start(PREFIX + "again");
        long before = openTasksOf(8L);
        engine.act(openTask(instance, "a1").getId(), 7L, "APPROVE", null);
        users.remove(8L);

        assertThat(handoverService.handover(8L, 1L, 9L, null).transferredTasks()).isEqualTo(before + 1);
        assertThat(handoverService.handover(8L, 1L, 9L, null).transferredTasks()).isZero(); // 待办已经不在他名下

        assertThat(handoverService.handover(8L, 7L, 9L, null).transferredTasks()).isZero();
        assertThat(handoverService.handoverOf(8L)).isEqualTo(7L);
        assertThat(handoverMapper.selectCount(new LambdaQueryWrapper<WorkflowHandover>()
                .eq(WorkflowHandover::getFromUserId, 8L))).isEqualTo(1L); // 一人一条
    }

    @Test
    @DisplayName("撤销交接关系（用户重新启用）：已转出去的待办不收回；没有交接、人也不在时照常拦下")
    void revokeEndsTheHandover() {
        engine.deploy(PREFIX + "revoke", "交接", flow(USER_7, USER_8), 1L);
        WorkflowInstance instance = start(PREFIX + "revoke");
        engine.act(openTask(instance, "a1").getId(), 7L, "APPROVE", null);
        WorkflowTask stuck = openTask(instance, "a2");
        users.remove(8L);
        handoverService.handover(8L, 1L, 9L, null);

        assertThat(handoverService.revoke(8L)).isTrue();
        assertThat(handoverService.revoke(8L)).isFalse();

        assertThat(handoverService.ownerOf(8L)).isEqualTo(8L);
        assertThat(taskMapper.selectById(stuck.getId()).getAssigneeId()).isEqualTo(1L); // 不收回
        WorkflowInstance another = start(PREFIX + "revoke"); // 又一单停在初审，复审是用户 8
        assertThatThrownBy(() -> engine.act(openTask(another, "a1").getId(), 7L, "APPROVE", null))
                .isInstanceOf(BizException.class)
                .satisfies(e -> assertThat(((BizException) e).getErrorCode()).isEqualTo(ErrorCode.INVALID_STATE_TRANSITION))
                .hasMessage("下一节点的审批人现在没人能办理，无法通过：节点「复审」用户不存在: 8");
    }

    @Test
    @DisplayName("交接后他发出的委托规则一并失效（账号停用即进不来系统，委托不是兜底）；别人的不受影响")
    void delegationRulesOfTheUserExpire() {
        WorkflowDelegate mine = delegate(8L, 2L, "旧委托");
        WorkflowDelegate others = delegate(7L, 2L, "别人的委托");

        handoverService.handover(8L, 1L, 9L, null);

        assertThat(delegateMapper.selectById(mine.getId()).getEnabled()).isZero();
        assertThat(delegateMapper.selectById(others.getId()).getEnabled()).isEqualTo(1);

        // 同一个交接人再交接一次走幂等短路：短路之后他新建的委托规则照样失效
        WorkflowDelegate later = delegate(8L, 2L, "交接后新建的委托");
        handoverService.handover(8L, 1L, 9L, null);
        assertThat(delegateMapper.selectById(later.getId()).getEnabled()).isZero();
    }

    @Test
    @DisplayName("名下没办完的事：未办理的待办数、在途流程里之后还要走到他这一步的实例数、现任交接人")
    void pendingCountsOpenTasksAndFutureNodes() {
        HandoverService.Pending baseline = handoverService.pending(8L);
        engine.deploy(PREFIX + "pending", "交接", flow(USER_7, USER_8), 1L);
        engine.deploy(PREFIX + "pending-first", "交接", flow(USER_8, USER_7), 1L);
        start(PREFIX + "pending");       // 停在初审，复审是用户 8：在途，还没走到他
        start(PREFIX + "pending-first"); // 第一个节点就是用户 8：名下多 1 个待办

        HandoverService.Pending pending = handoverService.pending(8L);
        assertThat(pending.openTasks()).isEqualTo(baseline.openTasks() + 1);
        assertThat(pending.runningInstances()).isEqualTo(baseline.runningInstances() + 1);
        assertThat(pending.handoverTo()).isNull();

        handoverService.handover(8L, 1L, 9L, null);
        HandoverService.Pending after = handoverService.pending(8L);
        assertThat(after.openTasks()).isZero(); // 待办已转走
        assertThat(after.runningInstances()).isEqualTo(baseline.runningInstances() + 1); // 在途的那一单之后走到他这一步时会派给交接人
        assertThat(after.handoverTo()).isEqualTo(1L);

        assertThat(handoverService.pending(99L).openTasks()).isZero(); // 查一个不存在的人不报错
    }

    @Test
    @DisplayName("交接人自己也已交接：顺着交接关系找到现任负责人")
    void chainFollowsToTheCurrentOwner() {
        users.remove(8L);
        handoverService.handover(8L, 1L, 9L, null);
        users.put(1L, new PrincipalResolution.ResolvedUser(1L, false, 2003));
        handoverService.handover(1L, 7L, 9L, null);

        assertThat(handoverService.ownerOf(8L)).isEqualTo(7L);
        assertThat(handoverService.ownerOf(1L)).isEqualTo(7L);
        assertThat(handoverService.ownerOf(7L)).isEqualTo(7L); // 没有交接就是本人
    }

    @Test
    @DisplayName("驳回回退到他这一步：回退建出来的待办同样派给交接人")
    void rejectFallbackAlsoFollowsTheHandover() {
        engine.deploy(PREFIX + "fallback", "交接", withFallback(USER_8), 1L);
        WorkflowInstance instance = start(PREFIX + "fallback");
        engine.act(openTask(instance, "a1").getId(), 8L, "APPROVE", null); // 用户 8 自己办了初审，停在复审
        users.remove(8L);
        handoverService.handover(8L, 1L, 9L, null);

        WorkflowInstance back = engine.act(openTask(instance, "a2").getId(), 1L, "REJECT", "退回初审");

        assertThat(back.getCurrentNode()).isEqualTo("a1");
        WorkflowTask reopened = openTask(back, "a1");
        assertThat(reopened.getAssigneeId()).isEqualTo(1L);
        assertThat(reopened.getTransferredFrom()).isEqualTo(8L);
    }

    @Test
    @DisplayName("交接关系落在被交接人的租户下（auth 调过来时带的是他的租户）：别的租户上下文查不到这条交接")
    void handoverLivesInTheHandedOverUsersTenant() {
        TenantContext.setTenantId(5L);
        try {
            handoverService.handover(8L, 1L, 9L, null);
            assertThat(handoverService.ownerOf(8L)).isEqualTo(1L); // 他的租户里看得到
            TenantContext.setTenantId(6L);
            assertThat(handoverService.ownerOf(8L)).isEqualTo(8L); // 别的租户看不到
            assertThat(handoverService.handoverOf(8L)).isNull();
        } finally {
            TenantContext.clear();
        }
    }

    @Test
    @DisplayName("名下没办完的事，把「只有驳回回退才会再走到他这一步」的在途实例也算上")
    void pendingCountsFallbackTargets() {
        HandoverService.Pending baseline = handoverService.pending(8L);
        engine.deploy(PREFIX + "fallback-pending", "交接", withFallback(USER_8), 1L);
        WorkflowInstance instance = start(PREFIX + "fallback-pending");
        engine.act(openTask(instance, "a1").getId(), 8L, "APPROVE", null); // 停在复审：只有驳回才回到用户 8 的初审

        HandoverService.Pending pending = handoverService.pending(8L);
        assertThat(pending.openTasks()).isEqualTo(baseline.openTasks());
        assertThat(pending.runningInstances()).isEqualTo(baseline.runningInstances() + 1);
    }

    @Test
    @DisplayName("留痕只记最初的审批人：A → B 之后 B 又交接给 C，这批待办仍标 A")
    void transferredFromKeepsTheFirstOwner() {
        engine.deploy(PREFIX + "trace", "交接", flow(USER_7, USER_8), 1L);
        WorkflowInstance instance = start(PREFIX + "trace");
        engine.act(openTask(instance, "a1").getId(), 7L, "APPROVE", null); // 待办在用户 8 名下

        handoverService.handover(8L, 7L, 9L, null); // 8 → 7：改派给 7，留痕 8
        handoverService.handover(7L, 1L, 9L, null); // 7 → 1：这批待办仍标 8

        WorkflowTask task = openTask(instance, "a2");
        assertThat(task.getAssigneeId()).isEqualTo(1L);
        assertThat(task.getTransferredFrom()).isEqualTo(8L);
        assertThat(handoverService.ownerOf(8L)).isEqualTo(1L);
    }

    @Test
    @DisplayName("让某人发出的委托规则失效（停用 / 删除时 auth 调）：只动他发出的；令牌校验先于请求体")
    void expireEndpointDisablesOnlyThatUsersRules() throws Exception {
        WorkflowDelegate mine = delegate(8L, 2L, "旧委托");
        WorkflowDelegate others = delegate(7L, 2L, "别人的委托");
        String path = "/api/v1/workflow/internal/delegations/expire";

        mockMvc.perform(post(path).contentType("application/json").content("{\"userId\":8}"))
                .andExpect(status().isUnauthorized()); // 没有令牌
        mockMvc.perform(post(path).contentType("application/json").content("{}"))
                .andExpect(status().isUnauthorized()); // 没有令牌、请求体还缺字段：仍是 401
        mockMvc.perform(post(path).header("X-Internal-Token", "test-internal-token")
                        .contentType("application/json").content("{}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value("缺少用户 id"));
        // 令牌校验严格先于请求体：没有令牌时畸形请求体也是 401；有令牌才轮到请求体——字符串 / 小数 / 数组都不当成数字
        for (String bad : new String[]{"{\"userId\":\"abc\"}", "{\"userId\":[1]}", "not json"}) {
            mockMvc.perform(post(path).contentType("application/json").content(bad))
                    .andExpect(status().isUnauthorized());
        }
        for (String bad : new String[]{"{\"userId\":\"8\"}", "{\"userId\":8.9}", "{\"userId\":\"abc\"}", "{\"userId\":[1]}"}) {
            mockMvc.perform(post(path).header("X-Internal-Token", "test-internal-token")
                            .contentType("application/json").content(bad))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.code").value(1000))
                    .andExpect(jsonPath("$.message").value("用户 id 须为整数"));
        }
        mockMvc.perform(post(path).header("X-Internal-Token", "test-internal-token")
                        .contentType("application/json").content("not json"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value("请求体 JSON 不合法"));
        mockMvc.perform(post(path).header("X-Internal-Token", "test-internal-token"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value("缺少请求体"));

        mockMvc.perform(post(path).header("X-Internal-Token", "test-internal-token")
                        .contentType("application/json").content("{\"userId\":8}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data").value(1)); // 失效一条

        assertThat(delegateMapper.selectById(mine.getId()).getEnabled()).isZero();
        assertThat(delegateMapper.selectById(others.getId()).getEnabled()).isEqualTo(1);
    }

    @Test
    @DisplayName("让委托规则失效按租户上下文走：规则在租户 5 下，带租户 5 调才失效；别的租户里看不到、失效不了")
    void expireEndpointIsTenantScoped() throws Exception {
        TenantContext.setTenantId(5L);
        WorkflowDelegate rule;
        try {
            rule = delegate(8L, 2L, "租户 5 的委托");
        } finally {
            TenantContext.clear();
        }
        String path = "/api/v1/workflow/internal/delegations/expire";
        mockMvc.perform(post(path).header("X-Internal-Token", "test-internal-token").header("X-User-Tenant", "0")
                        .contentType("application/json").content("{\"userId\":8}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data").value(0)); // 租户 0 下没有他的规则
        mockMvc.perform(post(path).header("X-Internal-Token", "test-internal-token").header("X-User-Tenant", "5")
                        .contentType("application/json").content("{\"userId\":8}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data").value(1));
        TenantContext.setTenantId(5L);
        try {
            assertThat(delegateMapper.selectById(rule.getId()).getEnabled()).isZero();
        } finally {
            TenantContext.clear();
        }
    }

    @Test
    @DisplayName("内部接口：没有内部令牌一律 401；带令牌能查、能交接、能撤销")
    void internalEndpoints() throws Exception {
        mockMvc.perform(get("/api/v1/workflow/internal/handovers/8/pending")).andExpect(status().isUnauthorized());
        mockMvc.perform(post("/api/v1/workflow/internal/handovers").contentType("application/json")
                        .content("{\"fromUserId\":8,\"toUserId\":1,\"operatorId\":9}"))
                .andExpect(status().isUnauthorized());
        // 令牌校验先于请求体校验：没有令牌、请求体还缺字段，仍是 401；有令牌、缺字段才是参数错误
        mockMvc.perform(post("/api/v1/workflow/internal/handovers").contentType("application/json").content("{}"))
                .andExpect(status().isUnauthorized());
        mockMvc.perform(post("/api/v1/workflow/internal/handovers").contentType("application/json").content("not json"))
                .andExpect(status().isUnauthorized()); // 畸形请求体也先过令牌
        mockMvc.perform(post("/api/v1/workflow/internal/handovers").header("X-Internal-Token", "test-internal-token")
                        .contentType("application/json").content("{}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value("缺少交接双方"));
        mockMvc.perform(post("/api/v1/workflow/internal/handovers").header("X-Internal-Token", "test-internal-token")
                        .contentType("application/json").content("not json"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value("请求体 JSON 不合法"));

        mockMvc.perform(get("/api/v1/workflow/internal/handovers/8/pending")
                        .header("X-Internal-Token", "test-internal-token"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.openTasks", notNullValue()));
        mockMvc.perform(post("/api/v1/workflow/internal/handovers").header("X-Internal-Token", "test-internal-token")
                        .contentType("application/json")
                        .content("{\"fromUserId\":8,\"toUserId\":1,\"operatorId\":9,\"reason\":\"probe\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.toUserId").value(1));
        assertThat(handoverService.handoverOf(8L)).isEqualTo(1L);
        mockMvc.perform(delete("/api/v1/workflow/internal/handovers/8").header("X-Internal-Token", "test-internal-token"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data").value(true));
        assertThat(handoverService.handoverOf(8L)).isNull();
    }
}
