package com.openforge.workflow;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.spel.ExpressionEvaluator;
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
import com.openforge.workflow.mapper.WorkflowDefMapper;
import com.openforge.workflow.mapper.WorkflowDelegateMapper;
import com.openforge.workflow.mapper.WorkflowHandoverMapper;
import com.openforge.workflow.mapper.WorkflowInstanceMapper;
import com.openforge.workflow.mapper.WorkflowTaskMapper;
import com.openforge.workflow.service.DelegateService;
import com.openforge.workflow.service.HandoverService;
import com.openforge.workflow.service.WorkflowEngine;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.boot.test.mock.mockito.SpyBean;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.when;

/**
 * 发起实例 / 办理通过之前的审批人预检：部署时的校验只管定义发布那一刻，审批人在发布之后失效
 * （角色停用、账号删除 / 停用）时在途实例照样推进，待办建给没人能办的审批人，实例挂死在节点上。
 * 现在每次推进之前按目录的当下再查「流程接下来要停到哪个节点、那个节点的审批人还有人能办吗」。
 * 审批人目录（auth 侧）以 MockBean 替换，本类给它一份可变目录，用例中途改它模拟失效。
 * 预检不认委托（用户 2026-12-20 定）：审批人账号停用 / 删除就意味着进不来系统，要走交接，生效的委托不作为兜底。
 * 已指定交接人的按交接人查（交接本身的用例见 HandoverIntegrationTest）。
 */
@SpringBootTest
class WorkflowRuntimeApproverPrecheckTest {

    private static final String PREFIX = "rt-precheck-";
    private static final String PREFIX_ACT = "下一节点的审批人现在没人能办理，无法通过：";
    private static final String PREFIX_START = "流程第一个审批节点的审批人现在没人能办理，无法发起：";

    private static final String USER_7 = "{\"type\": \"USER\", \"value\": \"7\"}";
    private static final String USER_8 = "{\"type\": \"USER\", \"value\": \"8\"}";

    @Autowired
    private WorkflowEngine engine;

    @Autowired
    private WorkflowDefMapper defMapper;

    @Autowired
    private WorkflowInstanceMapper instanceMapper;

    @Autowired
    private WorkflowTaskMapper taskMapper;

    @Autowired
    private DelegateService delegateService;

    @Autowired
    private WorkflowDelegateMapper delegateMapper;

    @Autowired
    private HandoverService handoverService;

    @Autowired
    private WorkflowHandoverMapper handoverMapper;

    @MockBean
    private PermissionQueryClient permissionQueryClient;

    @MockBean
    private PrincipalQueryClient principalQueryClient;

    /** 条件求值器：只有「推进中途失败、整体回滚」那两条用例给它打桩，其余用例走真实求值。 */
    @SpyBean
    private ExpressionEvaluator evaluator;

    /** 可变目录（对应 auth 侧的角色与账号）：角色编码 → 是否启用；用户 → 在用状态。用例中途改它，模拟审批人在发布之后失效。 */
    private final Map<String, Boolean> roles = new HashMap<>();
    private final Map<Long, PrincipalResolution.ResolvedUser> users = new HashMap<>();
    /** 各用户的角色（认领角色任务的资格）：缺省只有 ADMIN。 */
    private final Map<Long, List<String>> rolesOf = new HashMap<>();
    /** 目录每次被问到的引用，以及当时是否处在事务里。 */
    private final List<Asked> asked = new ArrayList<>();
    /** 本用例建的委托规则，用后即清（H2 跨测试类共享）。 */
    private final List<Long> ruleIds = new ArrayList<>();

    private record Asked(Collection<String> roleCodes, Collection<Long> userIds, boolean inTransaction) {
    }

    @BeforeEach
    void stubDirectory() {
        roles.put("ADMIN", true);
        users.put(7L, new PrincipalResolution.ResolvedUser(7L, true, null));
        users.put(8L, new PrincipalResolution.ResolvedUser(8L, true, null));
        when(principalQueryClient.resolve(anyCollection(), anyCollection())).thenAnswer(inv -> {
            Collection<String> codes = inv.getArgument(0);
            Collection<Long> ids = inv.getArgument(1);
            codes = new ArrayList<>(codes);
            ids = new ArrayList<>(ids);
            asked.add(new Asked(codes, ids, TransactionSynchronizationManager.isActualTransactionActive()));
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
        when(permissionQueryClient.fetch(anyLong())).thenAnswer(inv -> {
            Long userId = inv.getArgument(0);
            return new PermissionView(userId, "NORMAL", rolesOf.getOrDefault(userId, List.of("ADMIN")), List.of());
        });
    }

    /** H2 同名库跨测试类共享：本类的定义 / 实例 / 任务用后即清。 */
    @AfterEach
    void cleanUp() {
        List<Long> instanceIds = instanceMapper.selectList(new LambdaQueryWrapper<WorkflowInstance>()
                        .likeRight(WorkflowInstance::getDefKey, PREFIX)).stream()
                .map(WorkflowInstance::getId).toList();
        if (!instanceIds.isEmpty()) {
            taskMapper.delete(new LambdaQueryWrapper<WorkflowTask>().in(WorkflowTask::getInstanceId, instanceIds));
        }
        instanceMapper.delete(new LambdaQueryWrapper<WorkflowInstance>().likeRight(WorkflowInstance::getDefKey, PREFIX));
        defMapper.delete(new LambdaQueryWrapper<WorkflowDef>().likeRight(WorkflowDef::getDefKey, PREFIX));
        handoverMapper.delete(new LambdaQueryWrapper<WorkflowHandover>()); // 交接关系表只有交接用例在写
        if (!ruleIds.isEmpty()) {
            delegateMapper.delete(new LambdaQueryWrapper<WorkflowDelegate>().in(WorkflowDelegate::getId, ruleIds));
        }
    }

    // ===== 定义 =====

    private static String role(String code) {
        return "{\"type\": \"ROLE\", \"value\": \"" + code + "\"}";
    }

    /** 建一条委托规则（一小时前生效；defKey 为 null = 不限流程）并登记，用后清理。 */
    private WorkflowDelegate delegate(Long principalId, Long agentId, String defKey) {
        return delegate(principalId, agentId, defKey, LocalDateTime.now().minusHours(1), null);
    }

    private WorkflowDelegate delegate(Long principalId, Long agentId, String defKey,
                                      LocalDateTime startTime, LocalDateTime endTime) {
        WorkflowDelegate rule = delegateService.create(principalId, agentId, defKey, startTime, endTime, "运行期预检用例");
        ruleIds.add(rule.getId());
        return rule;
    }

    /** 开始 → 初审（a1）→ 复审（a2）→ 结束；两个审批节点的 assignee 各由测试给。 */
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

    /** 开始 → 初审（用户 7）→ 结束：通过之后没有下一个审批节点。 */
    private static String singleStep() {
        return """
                {
                  "nodes": [
                    {"id": "start", "type": "START"},
                    {"id": "a1", "type": "APPROVAL", "name": "初审", "assignee": {"type": "USER", "value": "7"}},
                    {"id": "end", "type": "END"}
                  ],
                  "edges": [{"from": "start", "to": "a1"}, {"from": "a1", "to": "end"}]
                }
                """;
    }

    /** 开始 → 初审（用户 7）→ 金额分支（>1000 走 a2，否则直达结束）→ a2 → 结束。 */
    private static String conditional(String a2Assignee) {
        return """
                {
                  "nodes": [
                    {"id": "start", "type": "START"},
                    {"id": "a1", "type": "APPROVAL", "name": "初审", "assignee": {"type": "USER", "value": "7"}},
                    {"id": "c1", "type": "CONDITION", "name": "金额分支", "rules": [
                      {"expr": "#amount > 1000", "to": "a2"}, {"to": "end"}]},
                    {"id": "a2", "type": "APPROVAL", "name": "经理审批", "assignee": %s},
                    {"id": "end", "type": "END"}
                  ],
                  "edges": [{"from": "start", "to": "a1"}, {"from": "a1", "to": "c1"}, {"from": "a2", "to": "end"}]
                }
                """.formatted(a2Assignee);
    }

    /** 开始 → 金额分支（>1000 走 a2，否则直达结束）→ a2 → 结束：第一个审批节点之前就隔着条件。 */
    private static String conditionalFirst(String a2Assignee) {
        return """
                {
                  "nodes": [
                    {"id": "start", "type": "START"},
                    {"id": "c1", "type": "CONDITION", "name": "金额分支", "rules": [
                      {"expr": "#amount > 1000", "to": "a2"}, {"to": "end"}]},
                    {"id": "a2", "type": "APPROVAL", "name": "经理审批", "assignee": %s},
                    {"id": "end", "type": "END"}
                  ],
                  "edges": [{"from": "start", "to": "c1"}, {"from": "a2", "to": "end"}]
                }
                """.formatted(a2Assignee);
    }

    /** 初审是会签（用户 7、8，mode=ALL）→ 复审 → 结束。 */
    private static String countersign(String a2Assignee) {
        return """
                {
                  "nodes": [
                    {"id": "start", "type": "START"},
                    {"id": "a1", "type": "APPROVAL", "name": "会签", "mode": "ALL",
                     "assignee": {"type": "USERS", "values": ["7", "8"]}},
                    {"id": "a2", "type": "APPROVAL", "name": "复审", "assignee": %s},
                    {"id": "end", "type": "END"}
                  ],
                  "edges": [{"from": "start", "to": "a1"}, {"from": "a1", "to": "a2"}, {"from": "a2", "to": "end"}]
                }
                """.formatted(a2Assignee);
    }

    /** 初审（用户 7）→ 复审（驳回时退回初审）→ 结束。 */
    private static String withFallback(String a2Assignee) {
        return """
                {
                  "nodes": [
                    {"id": "start", "type": "START"},
                    {"id": "a1", "type": "APPROVAL", "name": "初审", "assignee": {"type": "USER", "value": "7"}},
                    {"id": "a2", "type": "APPROVAL", "name": "复审", "rejectTo": "a1", "assignee": %s},
                    {"id": "end", "type": "END"}
                  ],
                  "edges": [{"from": "start", "to": "a1"}, {"from": "a1", "to": "a2"}, {"from": "a2", "to": "end"}]
                }
                """.formatted(a2Assignee);
    }

    /** 绕过部署校验直接落一条已发布的定义——模拟「部署校验上线之前就发布出去」的旧定义。 */
    private void publishLegacy(String defKey, String json) {
        WorkflowDef def = new WorkflowDef();
        def.setDefKey(defKey);
        def.setName("运行期预检（旧定义）");
        def.setVersion(1);
        def.setStatus("PUBLISHED");
        def.setDefinition(json);
        def.setTenantId(TenantContext.getTenantId());
        def.setCreatedBy(1L);
        defMapper.insert(def);
    }

    // ===== 断言辅助 =====

    private WorkflowInstance startInstance(String defKey) {
        return startInstance(defKey, Map.of());
    }

    private WorkflowInstance startInstance(String defKey, Map<String, Object> variables) {
        return engine.start(defKey, "ORDER", 100L, variables, 1L);
    }

    /** 实例在 nodeId 上的待办任务。 */
    private WorkflowTask openTask(WorkflowInstance instance, String nodeId) {
        return taskMapper.selectList(new LambdaQueryWrapper<WorkflowTask>()
                        .eq(WorkflowTask::getInstanceId, instance.getId())
                        .eq(WorkflowTask::getNodeId, nodeId))
                .stream().filter(WorkflowTask::isOpen).findFirst().orElseThrow();
    }

    private long taskCount(WorkflowInstance instance, String nodeId) {
        return taskMapper.selectCount(new LambdaQueryWrapper<WorkflowTask>()
                .eq(WorkflowTask::getInstanceId, instance.getId())
                .eq(WorkflowTask::getNodeId, nodeId));
    }

    private long instanceCount(String defKey) {
        return instanceMapper.selectCount(new LambdaQueryWrapper<WorkflowInstance>()
                .eq(WorkflowInstance::getDefKey, defKey));
    }

    /** 预检被拒：3007，提示 = 前缀 + 点名的节点与原因。 */
    private static void assertPrecheckRejected(ThrowingCallable call, String expectedMessage) {
        assertThatThrownBy(call)
                .isInstanceOf(BizException.class)
                .satisfies(e -> {
                    BizException biz = (BizException) e;
                    assertThat(biz.getErrorCode()).isEqualTo(ErrorCode.INVALID_STATE_TRANSITION);
                    assertThat(biz.getMessage()).isEqualTo(expectedMessage);
                });
    }

    /** 被拒之后什么都没动：任务仍是待办、实例停在 stuckNode、下一节点没建任务。 */
    private void assertNothingMoved(WorkflowTask task, String stuckNode, String nextNode) {
        assertThat(taskMapper.selectById(task.getId()).isOpen()).as("任务应仍是待办").isTrue();
        WorkflowInstance current = instanceMapper.selectById(task.getInstanceId());
        assertThat(current.getState()).isEqualTo("RUNNING");
        assertThat(current.getCurrentNode()).isEqualTo(stuckNode);
        assertThat(taskCount(current, nextNode)).as("下一节点不应建任务").isZero();
    }

    // ===== 办理通过 =====

    @Test
    @DisplayName("下一节点审批人可用：照常通过；每次只向目录问「马上要建任务的那个节点」的引用，且不在事务里")
    void approvePassesWhenNextApproverUsable() {
        engine.deploy(PREFIX + "ok", "运行期预检", flow(USER_7, role("ADMIN")), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "ok");
        WorkflowTask first = openTask(instance, "a1");

        WorkflowInstance after = engine.act(first.getId(), 7L, "APPROVE", "同意");

        assertThat(after.getCurrentNode()).isEqualTo("a2");
        assertThat(openTask(after, "a2").getCandidateRole()).isEqualTo("ADMIN");
        assertThat(taskMapper.selectById(first.getId()).getAction()).isEqualTo("APPROVE");
        // 部署时问定义里的全部审批节点（用户 7 + 角色 ADMIN），发起时问初审（用户 7），通过时问复审（角色 ADMIN）
        assertThat(asked).hasSize(3);
        assertThat(asked.get(0).roleCodes()).containsExactly("ADMIN");
        assertThat(asked.get(0).userIds()).containsExactly(7L);
        assertThat(asked.get(1).roleCodes()).isEmpty();
        assertThat(asked.get(1).userIds()).containsExactly(7L);
        assertThat(asked.get(2).roleCodes()).containsExactly("ADMIN");
        assertThat(asked.get(2).userIds()).isEmpty();
        assertThat(asked).extracting(Asked::inTransaction).containsOnly(false);
    }

    @Test
    @DisplayName("下一节点的角色在定义发布之后被停用：通过被拒，点名节点与角色；任务仍是待办、实例不动")
    void nextRoleDisabledAfterPublishBlocksApprove() {
        roles.put("REVIEWER", true);
        engine.deploy(PREFIX + "role-off", "运行期预检", flow(USER_7, role("REVIEWER")), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "role-off");
        WorkflowTask first = openTask(instance, "a1");
        roles.put("REVIEWER", false); // 发布之后角色被停用：编码不再下发给成员，没人能认领

        assertPrecheckRejected(() -> engine.act(first.getId(), 7L, "APPROVE", "同意"),
                PREFIX_ACT + "节点「复审」角色已停用: REVIEWER");
        assertNothingMoved(first, "a1", "a2");

        // 被拦之后办理人没有被困住：同一任务照样能驳回
        assertThat(engine.act(first.getId(), 7L, "REJECT", "审批人已失效，退回").getState()).isEqualTo("REJECTED");
    }

    @Test
    @DisplayName("下一节点的角色在定义发布之后被删除：同上，报「角色不存在」；小写动作同样先过预检")
    void nextRoleDeletedAfterPublishBlocksApprove() {
        roles.put("REVIEWER", true);
        engine.deploy(PREFIX + "role-gone", "运行期预检", flow(USER_7, role("REVIEWER")), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "role-gone");
        WorkflowTask first = openTask(instance, "a1");
        roles.remove("REVIEWER");

        assertPrecheckRejected(() -> engine.act(first.getId(), 7L, "approve", "同意"),
                PREFIX_ACT + "节点「复审」角色不存在: REVIEWER");
        assertNothingMoved(first, "a1", "a2");
    }

    @Test
    @DisplayName("下一节点的审批人是具体用户：账号删除 / 停用 / 所属租户停用，分别点名原因")
    void nextUserGoneBlocksApprove() {
        engine.deploy(PREFIX + "user", "运行期预检", flow(USER_7, USER_8), 1L);
        assertNextUserBlocked("用户不存在: 8", null);
        assertNextUserBlocked("账号已停用: 用户 8", new PrincipalResolution.ResolvedUser(8L, false, 2003));
        assertNextUserBlocked("所属租户已停用: 用户 8", new PrincipalResolution.ResolvedUser(8L, false, 2007));
    }

    private void assertNextUserBlocked(String reason, PrincipalResolution.ResolvedUser resolved) {
        users.put(8L, new PrincipalResolution.ResolvedUser(8L, true, null));
        WorkflowInstance instance = startInstance(PREFIX + "user");
        WorkflowTask first = openTask(instance, "a1");
        users.remove(8L);
        if (resolved != null) {
            users.put(8L, resolved);
        }

        assertPrecheckRejected(() -> engine.act(first.getId(), 7L, "APPROVE", null), PREFIX_ACT + "节点「复审」" + reason);
        assertNothingMoved(first, "a1", "a2");
    }

    @Test
    @DisplayName("部署校验上线之前发布的旧定义（审批人本来就写错）：推进到它之前同样拦下——此前把待办建给不存在的用户，或直接 500")
    void legacyDefinitionWithBadApproverIsCaughtBeforeAdvancing() {
        publishLegacy(PREFIX + "legacy-users", flow(USER_7, "{\"type\": \"USERS\", \"values\": [\"7\", \"99\"]}"));
        publishLegacy(PREFIX + "legacy-id", flow(USER_7, "{\"type\": \"USER\", \"value\": \"abc\"}"));
        publishLegacy(PREFIX + "legacy-type", flow(USER_7, "{\"type\": \"TEAM\", \"value\": \"x\"}"));

        WorkflowInstance legacyUsers = startInstance(PREFIX + "legacy-users");
        WorkflowTask firstOfUsers = openTask(legacyUsers, "a1");
        assertPrecheckRejected(() -> engine.act(firstOfUsers.getId(), 7L, "APPROVE", null),
                PREFIX_ACT + "节点「复审」用户不存在: 99");
        assertNothingMoved(firstOfUsers, "a1", "a2");

        WorkflowInstance legacyId = startInstance(PREFIX + "legacy-id");
        WorkflowTask firstOfId = openTask(legacyId, "a1");
        assertPrecheckRejected(() -> engine.act(firstOfId.getId(), 7L, "APPROVE", null),
                PREFIX_ACT + "节点「复审」用户 id 须为数字: \"abc\"");
        assertNothingMoved(firstOfId, "a1", "a2");

        WorkflowInstance legacyType = startInstance(PREFIX + "legacy-type");
        WorkflowTask firstOfType = openTask(legacyType, "a1");
        assertPrecheckRejected(() -> engine.act(firstOfType.getId(), 7L, "APPROVE", null),
                PREFIX_ACT + "节点「复审」未知审批人类型: TEAM");
        assertNothingMoved(firstOfType, "a1", "a2");

        // 压根没填审批人：此前推进到它才空指针 500
        publishLegacy(PREFIX + "legacy-none", flow(USER_7, "null"));
        WorkflowInstance legacyNone = startInstance(PREFIX + "legacy-none");
        WorkflowTask firstOfNone = openTask(legacyNone, "a1");
        assertPrecheckRejected(() -> engine.act(firstOfNone.getId(), 7L, "APPROVE", null),
                PREFIX_ACT + "节点「复审」缺少审批人");
        assertNothingMoved(firstOfNone, "a1", "a2");

        publishLegacy(PREFIX + "legacy-none-first", flow("null", USER_7));
        assertPrecheckRejected(() -> startInstance(PREFIX + "legacy-none-first"), PREFIX_START + "节点「初审」缺少审批人");
        assertThat(instanceCount(PREFIX + "legacy-none-first")).isZero();
    }

    @Test
    @DisplayName("审批人账号已停用 / 已删除：留有生效的委托也不认，照样拦（账号停用就意味着进不来系统，要走交接）")
    void activeDelegationDoesNotRescueGoneApprover() {
        engine.deploy(PREFIX + "delegated", "运行期预检", flow(USER_7, USER_8), 1L);
        engine.deploy(PREFIX + "delegated-gone", "运行期预检", flow(USER_7, USER_8), 1L);
        WorkflowInstance disabled = startInstance(PREFIX + "delegated");
        WorkflowInstance gone = startInstance(PREFIX + "delegated-gone");
        // 委托是账号停用之前建的（停用之后建不了规则，见 DelegateIntegrationTest）
        delegate(8L, 1L, PREFIX + "delegated"); // 覆盖本流程的长期委托
        delegate(8L, 1L, null);                  // 不限流程的委托
        users.put(8L, new PrincipalResolution.ResolvedUser(8L, false, 2003));

        WorkflowTask firstOfDisabled = openTask(disabled, "a1");
        assertPrecheckRejected(() -> engine.act(firstOfDisabled.getId(), 7L, "APPROVE", null),
                PREFIX_ACT + "节点「复审」账号已停用: 用户 8");
        assertNothingMoved(firstOfDisabled, "a1", "a2");

        users.remove(8L);
        WorkflowTask firstOfGone = openTask(gone, "a1");
        assertPrecheckRejected(() -> engine.act(firstOfGone.getId(), 7L, "APPROVE", null),
                PREFIX_ACT + "节点「复审」用户不存在: 8");
        assertNothingMoved(firstOfGone, "a1", "a2");
    }

    @Test
    @DisplayName("审批人已停用但指定了交接人：预检放行、按交接人查目录，任务派给交接人并留痕；交接人也不可用时照样拦，点名交接人")
    void handedOverApproverIsResolvedThroughTheHandover() {
        users.put(1L, new PrincipalResolution.ResolvedUser(1L, true, null));
        engine.deploy(PREFIX + "handed", "运行期预检", flow(USER_7, USER_8), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "handed");
        WorkflowTask first = openTask(instance, "a1");
        users.put(8L, new PrincipalResolution.ResolvedUser(8L, false, 2003));

        // 还没交接：照拦（上一条的口径）
        assertPrecheckRejected(() -> engine.act(first.getId(), 7L, "APPROVE", null),
                PREFIX_ACT + "节点「复审」账号已停用: 用户 8");
        assertNothingMoved(first, "a1", "a2");

        handoverService.handover(8L, 1L, 9L, "离职交接");
        asked.clear();
        WorkflowInstance after = engine.act(first.getId(), 7L, "APPROVE", null);

        assertThat(after.getCurrentNode()).isEqualTo("a2");
        WorkflowTask second = openTask(after, "a2");
        assertThat(second.getAssigneeId()).isEqualTo(1L);       // 派给交接人
        assertThat(second.getTransferredFrom()).isEqualTo(8L); // 留痕原审批人
        assertThat(asked).hasSize(1);                           // 预检问目录的是交接人，不是原审批人
        assertThat(asked.get(0).userIds()).containsExactly(1L);
        assertThat(asked.get(0).inTransaction()).isFalse();

        // 交接人也被停用：按交接人查，照样拦，点名交接人
        users.put(1L, new PrincipalResolution.ResolvedUser(1L, false, 2003));
        WorkflowInstance another = startInstance(PREFIX + "handed");
        WorkflowTask firstOfAnother = openTask(another, "a1");
        assertPrecheckRejected(() -> engine.act(firstOfAnother.getId(), 7L, "APPROVE", null),
                PREFIX_ACT + "节点「复审」账号已停用: 用户 1");
        assertNothingMoved(firstOfAnother, "a1", "a2");
    }

    @Test
    @DisplayName("办理人自己是被委托人（当前任务经委托代办）：预检的办理资格认委托，代办追溯照写")
    void delegatedActorPassesPrecheck() {
        engine.deploy(PREFIX + "agent", "运行期预检", flow(USER_7, role("ADMIN")), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "agent");
        WorkflowTask first = openTask(instance, "a1");
        delegate(7L, 1L, null);

        WorkflowInstance after = engine.act(first.getId(), 1L, "APPROVE", "代办通过");

        assertThat(after.getCurrentNode()).isEqualTo("a2");
        assertThat(taskMapper.selectById(first.getId()).getDelegatedFrom()).isEqualTo(7L);
    }

    @Test
    @DisplayName("取不到办理人身份（绕过网关直连）：按未认证应答，不向目录发问——此前在办理资格里空指针 500")
    void missingUserIdentityIsUnauthorized() {
        engine.deploy(PREFIX + "no-user", "运行期预检", flow(USER_7, role("ADMIN")), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "no-user");
        WorkflowTask first = openTask(instance, "a1");
        asked.clear();

        assertThatThrownBy(() -> engine.act(first.getId(), null, "APPROVE", null))
                .isInstanceOf(BizException.class)
                .satisfies(e -> assertThat(((BizException) e).getErrorCode()).isEqualTo(ErrorCode.UNAUTHORIZED))
                .hasMessage("未识别当前用户");
        assertThat(asked).isEmpty();
        assertNothingMoved(first, "a1", "a2");
    }

    @Test
    @DisplayName("存在且启用、只是没有成员的角色：照常放行（口径同部署校验）；角色任务由成员认领时办理资格照过")
    void enabledRoleWithoutMembersPasses() {
        roles.put("GHOST", true);
        engine.deploy(PREFIX + "ghost", "运行期预检", flow(role("ADMIN"), role("GHOST")), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "ghost");

        // 初审是角色任务：用户 1（ADMIN）认领办理
        WorkflowInstance after = engine.act(openTask(instance, "a1").getId(), 1L, "APPROVE", "同意");

        assertThat(after.getCurrentNode()).isEqualTo("a2");
        assertThat(openTask(after, "a2").getCandidateRole()).isEqualTo("GHOST");
    }

    @Test
    @DisplayName("中间隔着条件节点：只查命中的那个分支——高金额走经理审批，审批人失效即拦；低金额直达结束，不向目录发问")
    void conditionBranchChecksOnlyTheMatchedBranch() {
        roles.put("REVIEWER", true);
        engine.deploy(PREFIX + "cond", "运行期预检", conditional(role("REVIEWER")), 1L);
        roles.put("REVIEWER", false);

        WorkflowInstance high = startInstance(PREFIX + "cond", Map.of("amount", 5000));
        WorkflowTask first = openTask(high, "a1");
        assertPrecheckRejected(() -> engine.act(first.getId(), 7L, "APPROVE", null),
                PREFIX_ACT + "节点「经理审批」角色已停用: REVIEWER");
        assertNothingMoved(first, "a1", "a2");

        WorkflowInstance low = startInstance(PREFIX + "cond", Map.of("amount", 100));
        asked.clear();
        assertThat(engine.act(openTask(low, "a1").getId(), 7L, "APPROVE", null).getState()).isEqualTo("COMPLETED");
        assertThat(asked).isEmpty();
    }

    @Test
    @DisplayName("下一站就是结束：没有要建的任务，不向目录发问")
    void nextStopIsEndNoDirectoryCall() {
        engine.deploy(PREFIX + "to-end", "运行期预检", singleStep(), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "to-end");
        asked.clear();

        assertThat(engine.act(openTask(instance, "a1").getId(), 7L, "APPROVE", "通过").getState())
                .isEqualTo("COMPLETED");
        assertThat(asked).isEmpty();
    }

    @Test
    @DisplayName("会签没到最后一票、这次通过并不推进：下一节点没人能接同样拦（早说比晚说好）；审批人恢复后照常")
    void countersignFirstVoteAlsoBlocked() {
        roles.put("REVIEWER", true);
        engine.deploy(PREFIX + "all", "运行期预检", countersign(role("REVIEWER")), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "all");
        roles.put("REVIEWER", false);

        WorkflowTask voteOf7 = openTask(instance, "a1");
        assertPrecheckRejected(() -> engine.act(voteOf7.getId(), 7L, "APPROVE", "同意"),
                PREFIX_ACT + "节点「复审」角色已停用: REVIEWER");
        assertNothingMoved(voteOf7, "a1", "a2");

        roles.put("REVIEWER", true);
        assertThat(engine.act(voteOf7.getId(), 7L, "APPROVE", "同意").getCurrentNode()).isEqualTo("a1"); // 还差一票
        assertThat(engine.act(openTask(instance, "a1").getId(), 8L, "APPROVE", "同意").getCurrentNode())
                .isEqualTo("a2");
    }

    @Test
    @DisplayName("驳回不预检：终止与退回前面的节点都是往回走，不向目录发问")
    void rejectDoesNotAskDirectory() {
        roles.put("REVIEWER", true);
        engine.deploy(PREFIX + "reject-end", "运行期预检", flow(USER_7, role("REVIEWER")), 1L);
        engine.deploy(PREFIX + "reject-back", "运行期预检", withFallback(role("ADMIN")), 1L);
        roles.put("REVIEWER", false);

        WorkflowInstance terminated = startInstance(PREFIX + "reject-end");
        asked.clear();
        assertThat(engine.act(openTask(terminated, "a1").getId(), 7L, "REJECT", "资料不全").getState())
                .isEqualTo("REJECTED");

        WorkflowInstance back = startInstance(PREFIX + "reject-back");
        engine.act(openTask(back, "a1").getId(), 7L, "APPROVE", "通过"); // 初审通过，停在复审（角色 ADMIN）
        asked.clear();
        assertThat(engine.act(openTask(back, "a2").getId(), 1L, "REJECT", "退回初审").getCurrentNode())
                .isEqualTo("a1");
        assertThat(taskCount(back, "a1")).isEqualTo(2); // 退回初审：重新生成一条待办

        assertThat(asked).as("驳回不查审批人目录").isEmpty();
    }

    @Test
    @DisplayName("先过办理资格再查目录：无权办理的人只看到「无权办理」，不能借报错探知下一节点的审批人")
    void unauthorizedActorSeesPermissionErrorOnly() {
        roles.put("REVIEWER", true);
        engine.deploy(PREFIX + "unauthorized", "运行期预检", flow(USER_7, role("REVIEWER")), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "unauthorized");
        WorkflowTask first = openTask(instance, "a1");
        roles.put("REVIEWER", false);
        asked.clear();

        assertThatThrownBy(() -> engine.act(first.getId(), 1L, "APPROVE", "同意"))
                .isInstanceOf(BizException.class)
                .satisfies(e -> assertThat(((BizException) e).getErrorCode()).isEqualTo(ErrorCode.FORBIDDEN))
                .hasMessage("无权办理该任务");
        assertThat(asked).isEmpty();
        assertNothingMoved(first, "a1", "a2");
    }

    @Test
    @DisplayName("审批人目录不可用：通过 / 发起都被拒（fail-closed），不放行没校验过的审批人；状态不动、不落实例")
    void directoryUnavailableFailsClosed() {
        engine.deploy(PREFIX + "down", "运行期预检", flow(USER_7, role("ADMIN")), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "down");
        WorkflowTask first = openTask(instance, "a1");
        when(principalQueryClient.resolve(anyCollection(), anyCollection()))
                .thenThrow(new BizException(ErrorCode.FORBIDDEN, "权限服务暂不可用，请稍后重试"));

        assertThatThrownBy(() -> engine.act(first.getId(), 7L, "APPROVE", null))
                .isInstanceOf(BizException.class)
                .hasMessage("权限服务暂不可用，请稍后重试");
        assertNothingMoved(first, "a1", "a2");

        assertThatThrownBy(() -> startInstance(PREFIX + "down")).hasMessage("权限服务暂不可用，请稍后重试");
        assertThat(instanceCount(PREFIX + "down")).isEqualTo(1);
    }

    @Test
    @DisplayName("事务边界：预检挪出事务之后，办理本身仍在一个事务里——推进中途失败整体回滚，不留「任务已办、实例没走」")
    void failureAfterMarkingRollsBack() {
        engine.deploy(PREFIX + "tx", "运行期预检", conditional(role("ADMIN")), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "tx", Map.of("amount", 5000));
        WorkflowTask first = openTask(instance, "a1");
        // 条件求值共两次：事务外预检那次正常，事务内推进那次抛错（任务此时已标记为通过）
        AtomicInteger evaluations = new AtomicInteger();
        doAnswer(inv -> {
            if (evaluations.incrementAndGet() == 1) {
                return inv.callRealMethod();
            }
            throw new IllegalStateException("推进中途失败");
        }).when(evaluator).evaluate(anyString(), anyMap());

        assertThatThrownBy(() -> engine.act(first.getId(), 7L, "APPROVE", "同意"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("推进中途失败");

        assertThat(evaluations).hasValue(2);
        assertNothingMoved(first, "a1", "a2");
    }

    @Test
    @DisplayName("发起同样在一个事务里：实例行插入之后推进中途失败，实例不落库")
    void startRollsBackWhenAdvanceFails() {
        engine.deploy(PREFIX + "start-tx", "运行期预检", conditionalFirst(role("ADMIN")), 1L);
        AtomicInteger evaluations = new AtomicInteger();
        doAnswer(inv -> {
            if (evaluations.incrementAndGet() == 1) {
                return inv.callRealMethod(); // 事务外预检那次：正常
            }
            throw new IllegalStateException("推进中途失败"); // 事务内推进那次，实例行已插入
        }).when(evaluator).evaluate(anyString(), anyMap());

        assertThatThrownBy(() -> startInstance(PREFIX + "start-tx", Map.of("amount", 5000)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("推进中途失败");

        assertThat(instanceCount(PREFIX + "start-tx")).isZero();
    }

    @Test
    @DisplayName("已办任务再办：仍是「任务不存在或已办理」，不向目录发问")
    void replayActRejectedWithoutDirectoryCall() {
        engine.deploy(PREFIX + "replay", "运行期预检", flow(USER_7, role("ADMIN")), 1L);
        WorkflowInstance instance = startInstance(PREFIX + "replay");
        WorkflowTask first = openTask(instance, "a1");
        engine.act(first.getId(), 7L, "APPROVE", "通过");
        asked.clear();

        assertThatThrownBy(() -> engine.act(first.getId(), 7L, "APPROVE", "再点一次"))
                .isInstanceOf(BizException.class)
                .hasMessage("任务不存在或已办理");
        assertThat(asked).isEmpty();
    }

    // ===== 发起实例 =====

    @Test
    @DisplayName("发起同样预检：第一个审批节点的角色在发布之后被停用，发起被拒、不落实例；恢复后可发起")
    void startBlockedWhenFirstApproverStale() {
        roles.put("REVIEWER", true);
        engine.deploy(PREFIX + "start", "运行期预检", flow(role("REVIEWER"), USER_7), 1L);
        roles.put("REVIEWER", false);

        assertPrecheckRejected(() -> startInstance(PREFIX + "start"),
                PREFIX_START + "节点「初审」角色已停用: REVIEWER");
        assertThat(instanceCount(PREFIX + "start")).isZero();

        roles.put("REVIEWER", true);
        assertThat(startInstance(PREFIX + "start").getCurrentNode()).isEqualTo("a1");
    }

    @Test
    @DisplayName("发起时第一个审批节点之前就隔着条件：同样只查命中的分支")
    void startChecksOnlyTheMatchedBranch() {
        roles.put("REVIEWER", true);
        engine.deploy(PREFIX + "start-cond", "运行期预检", conditionalFirst(role("REVIEWER")), 1L);
        roles.put("REVIEWER", false);

        assertPrecheckRejected(() -> startInstance(PREFIX + "start-cond", Map.of("amount", 5000)),
                PREFIX_START + "节点「经理审批」角色已停用: REVIEWER");

        asked.clear();
        assertThat(startInstance(PREFIX + "start-cond", Map.of("amount", 100)).getState()).isEqualTo("COMPLETED");
        assertThat(asked).isEmpty();
    }
}
