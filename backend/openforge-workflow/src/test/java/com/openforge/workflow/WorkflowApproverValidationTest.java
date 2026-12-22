package com.openforge.workflow;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PrincipalQueryClient;
import com.openforge.security.PrincipalResolution;
import com.openforge.workflow.entity.WorkflowDef;
import com.openforge.workflow.mapper.WorkflowDefMapper;
import com.openforge.workflow.service.WorkflowEngine;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;

import java.util.ArrayList;
import java.util.Collection;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * 流程定义部署前的审批人校验：设计器里用户 id / 角色编码是手填的，此前写错照样部署成功，
 * 到实例走进该节点才挂死。口径与运行期一致——角色须存在且启用，用户须存在且在用。
 * 审批人目录（auth 侧）以 MockBean 替换。
 */
@SpringBootTest
class WorkflowApproverValidationTest {

    @Autowired
    private WorkflowEngine engine;

    @Autowired
    private WorkflowDefMapper defMapper;

    /** H2 同名库跨测试类共享：本类只有正向用例会落库，用后即清。 */
    @AfterEach
    void cleanDefs() {
        defMapper.delete(new LambdaQueryWrapper<WorkflowDef>().likeRight(WorkflowDef::getDefKey, "approver-val-"));
    }

    @MockBean
    private PermissionQueryClient permissionQueryClient;

    @MockBean
    private PrincipalQueryClient principalQueryClient;

    /** 目录里的已知项：角色 ADMIN 启用、角色 RETIRED 停用；用户 7 在用、8 账号停用（2003）、9 租户停用（2007）；其余不存在。 */
    @BeforeEach
    void stubDirectory() {
        when(principalQueryClient.resolve(anyCollection(), anyCollection())).thenAnswer(inv -> {
            Collection<String> codes = inv.getArgument(0);
            Collection<Long> ids = inv.getArgument(1);
            List<PrincipalResolution.ResolvedRole> roles = new ArrayList<>();
            if (codes.contains("ADMIN")) {
                roles.add(new PrincipalResolution.ResolvedRole("ADMIN", true));
            }
            if (codes.contains("RETIRED")) {
                roles.add(new PrincipalResolution.ResolvedRole("RETIRED", false));
            }
            List<PrincipalResolution.ResolvedUser> users = new ArrayList<>();
            if (ids.contains(7L)) {
                users.add(new PrincipalResolution.ResolvedUser(7L, true, null));
            }
            if (ids.contains(8L)) {
                users.add(new PrincipalResolution.ResolvedUser(8L, false, 2003));
            }
            if (ids.contains(9L)) {
                users.add(new PrincipalResolution.ResolvedUser(9L, false, 2007));
            }
            return new PrincipalResolution(roles, users);
        });
    }

    /** 开始 → 初审（a1）→ 复审（a2）→ 结束；两个审批节点的 assignee 各由测试给。 */
    private static String definition(String a1Assignee, String a2Assignee) {
        return """
                {
                  "nodes": [
                    {"id": "start", "type": "START"},
                    {"id": "a1", "type": "APPROVAL", "name": "初审", "assignee": %s},
                    {"id": "a2", "type": "APPROVAL", "name": "复审", "assignee": %s},
                    {"id": "end", "type": "END"}
                  ],
                  "edges": [
                    {"from": "start", "to": "a1"},
                    {"from": "a1", "to": "a2"},
                    {"from": "a2", "to": "end"}
                  ]
                }
                """.formatted(a1Assignee, a2Assignee);
    }

    /** 只有初审一个审批节点：给「问题在本地就能判定、没有任何可解析的引用」的用例用。 */
    private static String definition(String a1Assignee) {
        return """
                {
                  "nodes": [
                    {"id": "start", "type": "START"},
                    {"id": "a1", "type": "APPROVAL", "name": "初审", "assignee": %s},
                    {"id": "end", "type": "END"}
                  ],
                  "edges": [
                    {"from": "start", "to": "a1"},
                    {"from": "a1", "to": "end"}
                  ]
                }
                """.formatted(a1Assignee);
    }

    private static final String OK_ROLE = "{\"type\": \"ROLE\", \"value\": \"ADMIN\"}";
    private static final String OK_USER = "{\"type\": \"USER\", \"value\": \"7\"}";

    /** 部署被拒（1000）且提示逐条在场；被拒的定义不落库。 */
    private void assertRejected(String defKey, String json, String... fragments) {
        assertThatThrownBy(() -> engine.deploy(defKey, "审批人校验", json, 1L))
                .isInstanceOf(BizException.class)
                .satisfies(e -> {
                    BizException biz = (BizException) e;
                    assertThat(biz.getErrorCode()).isEqualTo(ErrorCode.INVALID_ARGUMENT);
                    assertThat(biz.getMessage()).startsWith("审批人校验未通过：");
                    for (String fragment : fragments) {
                        assertThat(biz.getMessage()).as("拒绝提示应逐条报出").contains(fragment);
                    }
                });
        assertThat(defMapper.selectCount(new LambdaQueryWrapper<WorkflowDef>().eq(WorkflowDef::getDefKey, defKey)))
                .as("被拒的定义不应落库").isZero();
    }

    @Test
    @DisplayName("角色编码不存在：部署被拒，提示带节点名与编码")
    void unknownRoleRejected() {
        assertRejected("approver-val-role-missing", definition("{\"type\": \"ROLE\", \"value\": \"NO_SUCH_ROLE\"}", OK_ROLE),
                "节点「初审」角色不存在: NO_SUCH_ROLE");
    }

    @Test
    @DisplayName("角色已停用：编码不再下发给成员，角色任务没人能认领——同样拒绝")
    void disabledRoleRejected() {
        assertRejected("approver-val-role-disabled", definition("{\"type\": \"ROLE\", \"value\": \"RETIRED\"}", OK_ROLE),
                "节点「初审」角色已停用: RETIRED");
    }

    @Test
    @DisplayName("用户不存在：部署被拒，提示带节点名与用户 id")
    void unknownUserRejected() {
        assertRejected("approver-val-user-missing", definition("{\"type\": \"USER\", \"value\": \"99\"}", OK_ROLE),
                "节点「初审」用户不存在: 99");
    }

    @Test
    @DisplayName("账号停用 / 所属租户停用：分别报出原因")
    void disabledUserRejected() {
        assertRejected("approver-val-user-disabled", definition("{\"type\": \"USER\", \"value\": \"8\"}", OK_ROLE),
                "节点「初审」账号已停用: 用户 8");
        assertRejected("approver-val-tenant-disabled", definition("{\"type\": \"USER\", \"value\": \"9\"}", OK_ROLE),
                "节点「初审」所属租户已停用: 用户 9");
    }

    @Test
    @DisplayName("多用户节点：其中一个不存在即拒绝，并指出是哪个")
    void usersNodeWithOneBadRejected() {
        assertRejected("approver-val-users", definition(OK_USER,
                        "{\"type\": \"USERS\", \"values\": [\"7\", \"99\"]}"),
                "节点「复审」用户不存在: 99");
    }

    @Test
    @DisplayName("多处有问题：一次报全，按「角色 → 用户」排列")
    void allProblemsReportedTogether() {
        assertRejected("approver-val-all", definition("{\"type\": \"ROLE\", \"value\": \"NO_SUCH_ROLE\"}",
                        "{\"type\": \"USER\", \"value\": \"99\"}"),
                "节点「初审」角色不存在: NO_SUCH_ROLE；节点「复审」用户不存在: 99");
    }

    @Test
    @DisplayName("用户 id 不是数字（带空格 / 字母 / 空）：运行期要到启动实例才炸，部署时即拒；没有可解析的引用就不去查目录")
    void malformedUserIdRejected() {
        assertRejected("approver-val-id-space", definition("{\"type\": \"USER\", \"value\": \" 7 \"}"),
                "节点「初审」用户 id 须为数字: \" 7 \"");
        assertRejected("approver-val-id-text", definition("{\"type\": \"USER\", \"value\": \"seven\"}"),
                "节点「初审」用户 id 须为数字: \"seven\"");
        assertRejected("approver-val-id-empty", definition("{\"type\": \"USER\", \"value\": \"\"}"),
                "节点「初审」用户 id 不能为空");
        verifyNoInteractions(principalQueryClient);
    }

    @Test
    @DisplayName("角色编码为空：没有哪个用户能认领，部署时即拒")
    void blankRoleCodeRejected() {
        assertRejected("approver-val-role-blank", definition("{\"type\": \"ROLE\", \"value\": \" \"}"),
                "节点「初审」角色编码不能为空");
        verifyNoInteractions(principalQueryClient);
    }

    @Test
    @DisplayName("未知审批人类型：此前部署成功、启动实例才报「未知审批人类型」，现在部署时即拒")
    void unknownAssigneeTypeRejected() {
        assertRejected("approver-val-type", definition("{\"type\": \"TEAM\", \"value\": \"x\"}"),
                "节点「初审」未知审批人类型: TEAM");
        verifyNoInteractions(principalQueryClient);
    }

    @Test
    @DisplayName("两个同名节点引用同一个不存在的角色：各报一条，不按文案合并")
    void sameNameNodesReportedSeparately() {
        String both = """
                {
                  "nodes": [
                    {"id": "start", "type": "START"},
                    {"id": "a1", "type": "APPROVAL", "name": "审批", "assignee": {"type": "ROLE", "value": "NO_SUCH_ROLE"}},
                    {"id": "a2", "type": "APPROVAL", "name": "审批", "assignee": {"type": "ROLE", "value": "NO_SUCH_ROLE"}},
                    {"id": "end", "type": "END"}
                  ],
                  "edges": [{"from": "start", "to": "a1"}, {"from": "a1", "to": "a2"}, {"from": "a2", "to": "end"}]
                }
                """;
        assertRejected("approver-val-same-name", both,
                "节点「审批」角色不存在: NO_SUCH_ROLE；节点「审批」角色不存在: NO_SUCH_ROLE");
    }

    @Test
    @DisplayName("同一节点里重复填的同一个 id 只报一次")
    void duplicateIdInOneNodeReportedOnce() {
        Throwable thrown = org.assertj.core.api.Assertions.catchThrowable(() -> engine.deploy("approver-val-dup",
                "审批人校验", definition(OK_USER, "{\"type\": \"USERS\", \"values\": [\"99\", \"99\"]}"), 1L));
        assertThat(thrown).isInstanceOf(BizException.class);
        assertThat(thrown.getMessage()).isEqualTo("审批人校验未通过：节点「复审」用户不存在: 99");
        assertThat(defMapper.selectCount(new LambdaQueryWrapper<WorkflowDef>().eq(WorkflowDef::getDefKey, "approver-val-dup")))
                .isZero();
    }

    @Test
    @DisplayName("审批人全部可用：照常部署；同一引用出现在多个节点时只向目录问一次；查目录（HTTP）不在事务里")
    @SuppressWarnings("unchecked")
    void validApproversDeploy() {
        // 查目录是一次 HTTP 调用：事务内禁回环（工程约定，#138 同族）——deploy 不能包着事务去查
        java.util.concurrent.atomic.AtomicBoolean askedInTransaction = new java.util.concurrent.atomic.AtomicBoolean(true);
        when(principalQueryClient.resolve(anyCollection(), anyCollection())).thenAnswer(inv -> {
            askedInTransaction.set(org.springframework.transaction.support.TransactionSynchronizationManager
                    .isActualTransactionActive());
            return new PrincipalResolution(
                    List.of(new PrincipalResolution.ResolvedRole("ADMIN", true)), List.of());
        });
        WorkflowDef def = engine.deploy("approver-val-ok", "审批人校验", definition(OK_ROLE, OK_ROLE), 1L);
        assertThat(def.getStatus()).isEqualTo("PUBLISHED");
        assertThat(askedInTransaction).as("查审批人目录时不应有活动事务").isFalse();

        ArgumentCaptor<Collection<String>> codes = ArgumentCaptor.forClass(Collection.class);
        ArgumentCaptor<Collection<Long>> ids = ArgumentCaptor.forClass(Collection.class);
        verify(principalQueryClient).resolve(codes.capture(), ids.capture());
        assertThat(codes.getValue()).containsExactly("ADMIN");
        assertThat(ids.getValue()).isEmpty();
    }

    @Test
    @DisplayName("审批人目录不可用：部署失败（fail-closed），不放行没校验过的审批人")
    void directoryUnavailableFailsClosed() {
        when(principalQueryClient.resolve(anyCollection(), anyCollection()))
                .thenThrow(new BizException(ErrorCode.FORBIDDEN, "权限服务暂不可用，请稍后重试"));
        assertThatThrownBy(() -> engine.deploy("approver-val-down", "审批人校验", definition(OK_ROLE, OK_USER), 1L))
                .isInstanceOf(BizException.class)
                .hasMessage("权限服务暂不可用，请稍后重试");
        assertThat(defMapper.selectCount(new LambdaQueryWrapper<WorkflowDef>().eq(WorkflowDef::getDefKey, "approver-val-down")))
                .isZero();
    }

    // ===== 定义体检（defHealth）：存量定义里审批人现在已不可达的审批节点，只列问题不拦 =====

    /** 体检结果里 defKey 的那一项。 */
    private WorkflowEngine.DefHealth healthOf(String defKey) {
        return engine.defHealth().stream().filter(h -> h.defKey().equals(defKey)).findFirst().orElseThrow();
    }

    /** 让目录变成给定的内容（只应答被问到的项）——模拟「发布之后审批人在目录里失效 / 恢复」。 */
    private void directoryWith(List<PrincipalResolution.ResolvedRole> roles, List<PrincipalResolution.ResolvedUser> users) {
        when(principalQueryClient.resolve(anyCollection(), anyCollection())).thenAnswer(inv -> {
            Collection<String> codes = inv.getArgument(0);
            Collection<Long> ids = inv.getArgument(1);
            return new PrincipalResolution(
                    roles.stream().filter(r -> codes.contains(r.roleCode())).toList(),
                    users.stream().filter(u -> ids.contains(u.userId())).toList());
        });
    }

    /** 绕过部署校验直接落一条已发布的定义——模拟「部署校验上线之前就发布出去」的旧定义。 */
    private void publishLegacy(String defKey, String json) {
        WorkflowDef def = new WorkflowDef();
        def.setDefKey(defKey);
        def.setName("定义体检（旧定义）");
        def.setVersion(1);
        def.setStatus("PUBLISHED");
        def.setDefinition(json);
        def.setTenantId(com.openforge.common.tenant.TenantContext.getTenantId());
        def.setCreatedBy(1L);
        defMapper.insert(def);
    }

    @Test
    @DisplayName("定义体检：发布之后审批人失效的定义逐节点点名原因；仍然可达的不列问题")
    void defHealthListsUnreachableApprovers() {
        engine.deploy("approver-val-health-bad", "体检-失效", definition(OK_ROLE, OK_USER), 1L);
        // 目录变了：角色 ADMIN 停用、用户 7 被删除、用户 8 重新启用——之后部署的定义填 8
        directoryWith(List.of(new PrincipalResolution.ResolvedRole("ADMIN", false)),
                List.of(new PrincipalResolution.ResolvedUser(8L, true, null)));
        engine.deploy("approver-val-health-good", "体检-正常",
                definition("{\"type\": \"USER\", \"value\": \"8\"}", "{\"type\": \"USER\", \"value\": \"8\"}"), 1L);

        WorkflowEngine.DefHealth bad = healthOf("approver-val-health-bad");
        assertThat(bad.name()).isEqualTo("体检-失效");
        assertThat(bad.version()).isEqualTo(1);
        assertThat(bad.problems()).containsExactly("节点「初审」角色已停用: ADMIN", "节点「复审」用户不存在: 7");
        assertThat(healthOf("approver-val-health-good").problems()).as("审批人仍可达的定义不列问题").isEmpty();
    }

    @Test
    @DisplayName("定义体检只看每个流程键的最新一版：旧版本里失效的审批人随新版本发布而不再报")
    void defHealthChecksLatestVersionOnly() {
        engine.deploy("approver-val-health-ver", "体检-版本", definition(OK_USER, OK_ROLE), 1L);
        // 用户 7 从目录里消失：这一版的初审没人能办了
        directoryWith(List.of(new PrincipalResolution.ResolvedRole("ADMIN", true)), List.of());
        assertThat(healthOf("approver-val-health-ver").problems()).containsExactly("节点「初审」用户不存在: 7");

        // 新版本把初审换成角色 ADMIN（部署校验按当下的目录放行）：体检只看最新一版
        engine.deploy("approver-val-health-ver", "体检-版本", definition(OK_ROLE, OK_ROLE), 1L);
        WorkflowEngine.DefHealth latest = healthOf("approver-val-health-ver");
        assertThat(latest.version()).isEqualTo(2);
        assertThat(latest.problems()).isEmpty();
    }

    @Test
    @DisplayName("定义体检：全部定义的审批人合成一次目录查询；查目录（HTTP）不在事务里")
    void defHealthAsksDirectoryOnceOutsideTransaction() {
        engine.deploy("approver-val-health-one", "体检-合并", definition(OK_ROLE, OK_ROLE), 1L);
        engine.deploy("approver-val-health-two", "体检-合并", definition(OK_USER, OK_USER), 1L);
        org.mockito.Mockito.clearInvocations(principalQueryClient);
        java.util.concurrent.atomic.AtomicBoolean askedInTransaction = new java.util.concurrent.atomic.AtomicBoolean(true);
        when(principalQueryClient.resolve(anyCollection(), anyCollection())).thenAnswer(inv -> {
            askedInTransaction.set(org.springframework.transaction.support.TransactionSynchronizationManager
                    .isActualTransactionActive());
            Collection<String> codes = inv.getArgument(0);
            Collection<Long> ids = inv.getArgument(1);
            return new PrincipalResolution(
                    codes.contains("ADMIN") ? List.of(new PrincipalResolution.ResolvedRole("ADMIN", true)) : List.of(),
                    ids.contains(7L) ? List.of(new PrincipalResolution.ResolvedUser(7L, true, null)) : List.of());
        });

        engine.defHealth();

        @SuppressWarnings("unchecked")
        ArgumentCaptor<Collection<String>> codes = ArgumentCaptor.forClass(Collection.class);
        @SuppressWarnings("unchecked")
        ArgumentCaptor<Collection<Long>> ids = ArgumentCaptor.forClass(Collection.class);
        verify(principalQueryClient).resolve(codes.capture(), ids.capture());   // verify = 整份体检只问一次
        assertThat(codes.getValue()).contains("ADMIN");
        assertThat(ids.getValue()).contains(7L);
        assertThat(askedInTransaction).as("体检查目录时不应有活动事务").isFalse();
    }

    @Test
    @DisplayName("定义体检：全部定义合计引用的审批人超过目录单次解析的上限（角色 200 / 用户 1000）时分批查，结果合并、不整份失败")
    void defHealthBatchesDirectoryQueriesOverLimits() {
        // 201 个审批节点各挂一个查不到的角色编码；一条 USERS 节点挂 1001 个查不到的用户 id。
        // 都直接落库：审批人不存在，走 deploy 会被部署校验拦下
        StringBuilder roleNodes = new StringBuilder();
        StringBuilder roleEdges = new StringBuilder();
        for (int i = 1; i <= 201; i++) {
            roleNodes.append(i == 1 ? "" : ", ").append("{\"id\": \"r").append(i)
                    .append("\", \"type\": \"APPROVAL\", \"name\": \"审批").append(i)
                    .append("\", \"assignee\": {\"type\": \"ROLE\", \"value\": \"GHOST_").append(i).append("\"}}");
            roleEdges.append(i == 1 ? "" : ", ").append("{\"from\": \"").append(i == 1 ? "start" : "r" + (i - 1))
                    .append("\", \"to\": \"r").append(i).append("\"}");
        }
        publishLegacy("approver-val-health-roles", "{\"nodes\": [{\"id\": \"start\", \"type\": \"START\"}, " + roleNodes
                + ", {\"id\": \"end\", \"type\": \"END\"}], \"edges\": [" + roleEdges + ", {\"from\": \"r201\", \"to\": \"end\"}]}");
        String userIds = java.util.stream.LongStream.rangeClosed(100_000, 101_000)
                .mapToObj(id -> "\"" + id + "\"").collect(java.util.stream.Collectors.joining(", "));
        publishLegacy("approver-val-health-users", definition("{\"type\": \"USERS\", \"values\": [" + userIds + "]}"));
        when(principalQueryClient.resolve(anyCollection(), anyCollection()))
                .thenAnswer(inv -> new PrincipalResolution(List.of(), List.of()));

        engine.defHealth();

        @SuppressWarnings("unchecked")
        ArgumentCaptor<Collection<String>> codes = ArgumentCaptor.forClass(Collection.class);
        @SuppressWarnings("unchecked")
        ArgumentCaptor<Collection<Long>> ids = ArgumentCaptor.forClass(Collection.class);
        verify(principalQueryClient, org.mockito.Mockito.times(2)).resolve(codes.capture(), ids.capture());
        // 共享 H2 里还有别的测试类留下的已发布定义，它们引用的审批人也会被问到：
        // 只对本用例造的数据断言，不假设第二批的构成
        List<Collection<String>> askedRoles = codes.getAllValues();
        List<Collection<Long>> askedUsers = ids.getAllValues();
        assertThat(askedRoles.get(0)).as("角色按目录上限 200 一批，第一批装满").hasSize(200);
        assertThat(askedRoles.get(1)).as("角色单批不超过上限").hasSizeLessThanOrEqualTo(200);
        assertThat(askedUsers.get(0)).as("用户按目录上限 1000 一批，第一批装满").hasSize(1000);
        assertThat(askedUsers.get(1)).as("用户单批不超过上限").hasSizeLessThanOrEqualTo(1000);
        assertThat(askedRoles.stream().flatMap(Collection::stream).toList())
                .filteredOn(c -> c.startsWith("GHOST_")).as("本用例的角色每个恰问一次")
                .hasSize(201).doesNotHaveDuplicates();
        assertThat(askedUsers.stream().flatMap(Collection::stream).toList())
                .filteredOn(id -> id >= 100_000L && id <= 101_000L).as("本用例的用户每个恰问一次")
                .hasSize(1001).doesNotHaveDuplicates();
        assertThat(healthOf("approver-val-health-roles").problems())
                .hasSize(201).doesNotHaveDuplicates().allMatch(p -> p.startsWith("节点「审批") && p.contains("角色不存在: GHOST_"));
        assertThat(healthOf("approver-val-health-users").problems())
                .hasSize(1001).doesNotHaveDuplicates().allMatch(p -> p.startsWith("节点「初审」用户不存在: "));

        // 只有一侧超限（本用例的角色定义已删）：剩下的角色装得下一批，第二批不再带角色
        defMapper.delete(new LambdaQueryWrapper<WorkflowDef>().eq(WorkflowDef::getDefKey, "approver-val-health-roles"));
        org.mockito.Mockito.clearInvocations(principalQueryClient);
        healthOf("approver-val-health-users");
        @SuppressWarnings("unchecked")
        ArgumentCaptor<Collection<String>> codes2 = ArgumentCaptor.forClass(Collection.class);
        @SuppressWarnings("unchecked")
        ArgumentCaptor<Collection<Long>> ids2 = ArgumentCaptor.forClass(Collection.class);
        verify(principalQueryClient, org.mockito.Mockito.times(2)).resolve(codes2.capture(), ids2.capture());
        List<Collection<String>> askedRoles2 = codes2.getAllValues();
        List<Collection<Long>> askedUsers2 = ids2.getAllValues();
        assertThat(askedRoles2.get(1)).as("角色装得下一批时，第二批不再带角色").isEmpty();
        assertThat(askedRoles2.stream().flatMap(Collection::stream).toList())
                .as("已删的定义不再被问").noneMatch(c -> c.startsWith("GHOST_"));
        assertThat(askedUsers2.get(0)).hasSize(1000);
        assertThat(askedUsers2.stream().flatMap(Collection::stream).toList())
                .filteredOn(id -> id >= 100_000L && id <= 101_000L).hasSize(1001).doesNotHaveDuplicates();
    }

    @Test
    @DisplayName("定义体检：解析不了的已发布定义单独记为「定义不可用」，别的定义照常体检")
    void defHealthReportsBrokenDefinition() {
        engine.deploy("approver-val-health-broken", "体检-坏定义", definition(OK_ROLE), 1L);
        WorkflowDef row = defMapper.selectOne(new LambdaQueryWrapper<WorkflowDef>()
                .eq(WorkflowDef::getDefKey, "approver-val-health-broken"));
        row.setDefinition("{not json");
        defMapper.updateById(row);
        engine.deploy("approver-val-health-fine", "体检-好定义", definition(OK_ROLE), 1L);

        assertThat(healthOf("approver-val-health-broken").problems())
                .singleElement().asString().startsWith("定义不可用: ").contains("解析失败");
        assertThat(healthOf("approver-val-health-fine").problems()).isEmpty();
    }

    @Test
    @DisplayName("定义体检：校验上线之前发布的旧定义，本地就能判定的问题（角色编码为空）照报")
    void defHealthReportsLegacyDefinition() {
        publishLegacy("approver-val-health-legacy", definition("{\"type\": \"ROLE\", \"value\": \" \"}"));
        assertThat(healthOf("approver-val-health-legacy").problems()).containsExactly("节点「初审」角色编码不能为空");
    }

    @Test
    @DisplayName("定义体检：一条坏定义在结构校验里触发的不是业务异常（空指针），也只记在它自己名下，别的定义照常体检")
    void defHealthSurvivesNonBizFailure() {
        // 没有 id 的节点 + 另一个节点的 rejectTo：validate() 比对节点 id 时对 null 调 equals 空指针
        // （只断言「被单独记下」，不绑异常类名——校验将来补了判空、改成业务异常，这条照样成立）
        publishLegacy("approver-val-health-npe", """
                {
                  "nodes": [
                    {"type": "START"},
                    {"id": "a1", "type": "APPROVAL", "name": "审批",
                     "assignee": {"type": "ROLE", "value": "ADMIN"}, "rejectTo": "a1"},
                    {"id": "end", "type": "END"}
                  ],
                  "edges": []
                }
                """);
        engine.deploy("approver-val-health-fine2", "体检-好定义", definition(OK_ROLE), 1L);

        assertThat(healthOf("approver-val-health-npe").problems()).singleElement().asString().startsWith("定义不可用: ");
        assertThat(healthOf("approver-val-health-fine2").problems()).isEmpty();
    }
}
