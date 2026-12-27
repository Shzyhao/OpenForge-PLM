package com.openforge.workflow;

import com.openforge.common.api.BizException;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PrincipalQueryClient;
import com.openforge.security.PermissionView;
import com.openforge.workflow.entity.WorkflowDef;
import com.openforge.workflow.entity.WorkflowInstance;
import com.openforge.workflow.entity.WorkflowTask;
import com.openforge.workflow.service.WorkflowEngine;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.when;

/**
 * 流程引擎内核集成：顺序审批、条件分支、驳回、快照版本、角色认领。
 * PermissionQueryClient 以 MockBean 替换（角色数据在 auth 侧）。
 */
@SpringBootTest
class WorkflowEngineIntegrationTest {

    @Autowired
    private WorkflowEngine engine;

    @MockBean
    private PermissionQueryClient permissionQueryClient;

    /** 审批人目录（部署前校验 / 运行期预检用）：角色与账号在 auth 侧，这里一律按「存在且在用」应答。 */
    @MockBean
    private PrincipalQueryClient principalQueryClient;

    /** 审批人1=用户7，条件节点金额>1000 走角色 ADMIN 审批，否则直达结束 */
    private static final String DEFINITION = """
            {
              "nodes": [
                {"id": "start", "type": "START"},
                {"id": "a1", "type": "APPROVAL", "name": "初审", "assignee": {"type": "USER", "value": "7"}},
                {"id": "c1", "type": "CONDITION", "name": "金额分支", "rules": [
                  {"expr": "#amount > 1000", "to": "a2"}, {"to": "end"}]},
                {"id": "a2", "type": "APPROVAL", "name": "经理审批", "assignee": {"type": "ROLE", "value": "ADMIN"}},
                {"id": "end", "type": "END"}
              ],
              "edges": [
                {"from": "start", "to": "a1"},
                {"from": "a1", "to": "c1"},
                {"from": "a2", "to": "end"}
              ]
            }
            """;

    @BeforeEach
    void stubPermissions() {
        UsableApprovers.stubAll(principalQueryClient);
        when(permissionQueryClient.fetch(1L)).thenReturn(new PermissionView(1L, "NORMAL", List.of("ADMIN"), List.of()));
        when(permissionQueryClient.fetch(7L)).thenReturn(new PermissionView(7L, "NORMAL", List.of("ENGINEER"), List.of()));
    }

    private WorkflowInstance startWith(Map<String, Object> vars) {
        return engine.start("test-flow", "ORDER", 100L, vars, 1L);
    }

    @Test
    @DisplayName("动作归一化：小写 approve 同样推进（API 直调不再静默挂起）")
    void lowercaseActionIsNormalized() {
        engine.deploy("test-flow", "测试流程", DEFINITION, 1L);
        WorkflowInstance instance = startWith(Map.of("amount", 100));
        WorkflowTask first = taskOf(instance);
        WorkflowInstance done = engine.act(first.getId(), 7L, "approve", "小写动作");
        assertThat(done.getState()).isEqualTo("COMPLETED");
    }

    @Test
    @DisplayName("动作校验：非法动作拒绝并提示（此前静默挂起实例）")
    void invalidActionRejected() {
        engine.deploy("test-flow", "测试流程", DEFINITION, 1L);
        WorkflowInstance instance = startWith(Map.of("amount", 100));
        WorkflowTask first = taskOf(instance);
        assertThatThrownBy(() -> engine.act(first.getId(), 7L, "ok", null))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("APPROVE/REJECT");
    }

    @Test
    @DisplayName("低金额：初审通过后直达结束（条件默认分支）")
    void lowAmountGoesStraightToEnd() {
        engine.deploy("test-flow", "测试流程", DEFINITION, 1L);
        WorkflowInstance instance = startWith(Map.of("amount", 500));

        assertThat(instance.getState()).isEqualTo("RUNNING");
        WorkflowTask first = taskOf(instance);
        assertThat(first.getAssigneeId()).isEqualTo(7L);

        WorkflowInstance done = engine.act(first.getId(), 7L, "APPROVE", "通过");
        assertThat(done.getState()).isEqualTo("COMPLETED");
    }

    @Test
    @DisplayName("高金额：初审通过后进入角色审批，角色用户可办理并完成")
    void highAmountGoesThroughRoleApproval() {
        engine.deploy("test-flow", "测试流程", DEFINITION, 1L);
        WorkflowInstance instance = startWith(Map.of("amount", 5000));

        WorkflowTask first = taskOf(instance);
        engine.act(first.getId(), 7L, "APPROVE", "初审通过");

        // 第二个节点是 ADMIN 角色任务，在用户1(ADMIN)的待办中
        WorkflowTask second = engine.myTasks(1L).stream()
                .filter(t -> t.getInstanceId().equals(instance.getId()) && t.isOpen())
                .findFirst().orElseThrow();
        assertThat(second.getCandidateRole()).isEqualTo("ADMIN");
        assertThat(second.getAssigneeId()).isNull();

        // ADMIN(用户1)在待办列表可见并办理
        assertThat(engine.myTasks(1L)).extracting(WorkflowTask::getId).contains(second.getId());
        WorkflowInstance done = engine.act(second.getId(), 1L, "APPROVE", "经理同意");
        assertThat(done.getState()).isEqualTo("COMPLETED");
    }

    @Test
    @DisplayName("驳回：实例终止为 REJECTED")
    void rejectTerminatesInstance() {
        engine.deploy("test-flow", "测试流程", DEFINITION, 1L);
        WorkflowInstance instance = startWith(Map.of("amount", 100));

        WorkflowTask first = taskOf(instance);
        WorkflowInstance rejected = engine.act(first.getId(), 7L, "REJECT", "资料不全");
        assertThat(rejected.getState()).isEqualTo("REJECTED");
    }

    /** 可视化设计器产物：节点携带 x/y 布局坐标（引擎不读，仅设计器回显）——钉住未知字段宽容契约。 */
    private static final String DESIGNED_DEFINITION = """
            {
              "nodes": [
                {"id": "start", "type": "START", "x": 60, "y": 160},
                {"id": "a1", "type": "APPROVAL", "name": "初审", "assignee": {"type": "USER", "value": "7"},
                 "mode": "ALL", "x": 300, "y": 160},
                {"id": "end", "type": "END", "x": 560, "y": 160}
              ],
              "edges": [
                {"from": "start", "to": "a1"}, {"from": "a1", "to": "end"}
              ]
            }
            """;

    @Test
    @DisplayName("设计器坐标定义：携带 x/y 的节点可部署、原样存储且可执行")
    void designedDefinitionWithLayoutCoordinatesDeploysAndRuns() {
        WorkflowDef def = engine.deploy("designed-flow", "设计器流程", DESIGNED_DEFINITION, 1L);
        // 定义原样存储（坐标不丢失，设计器回显依赖此契约）
        assertThat(def.getDefinition()).contains("\"x\": 60");

        WorkflowInstance instance = engine.start("designed-flow", "ORDER", 200L, Map.of(), 1L);
        WorkflowTask first = taskOf(instance);
        assertThat(first.getNodeId()).isEqualTo("a1");
        WorkflowInstance done = engine.act(first.getId(), 7L, "APPROVE", "通过");
        assertThat(done.getState()).isEqualTo("COMPLETED");
    }

    @Test
    @DisplayName("权限：非指派人也无对应角色不可办理")
    void unauthorizedUserCannotAct() {
        engine.deploy("test-flow", "测试流程", DEFINITION, 1L);
        WorkflowInstance instance = startWith(Map.of("amount", 100));

        WorkflowTask first = taskOf(instance);
        // 用户1 是 ADMIN，但节点指派给用户7 —— ADMIN 无该任务权限
        assertThatThrownBy(() -> engine.act(first.getId(), 1L, "APPROVE", null))
                .isInstanceOf(BizException.class);
    }

    @Test
    @DisplayName("定义快照：在途实例按启动时版本走完，不受新版定义影响")
    void snapshotIsolation() {
        WorkflowDef def = engine.deploy("snap-flow", "快照流程", DEFINITION, 1L);
        WorkflowInstance instance = engine.start("snap-flow", "ORDER", 200L, Map.of("amount", 500), 1L);
        assertThat(instance.getDefVersion()).isEqualTo(def.getVersion());

        // 部署破坏性新版（无 c1 出边——在途实例不应受影响）
        String broken = DEFINITION.replace("{\"from\": \"a1\", \"to\": \"c1\"}", "{\"from\": \"a1\", \"to\": \"end\"}");
        engine.deploy("snap-flow", "快照流程v2", broken, 1L);

        WorkflowTask first = taskOf(instance);
        WorkflowInstance done = engine.act(first.getId(), 7L, "APPROVE", "按旧版走");
        assertThat(done.getState()).isEqualTo("COMPLETED"); // 旧快照: a1→c1(默认分支)→end
    }

    @Test
    @DisplayName("节点名称快照：改模板节点名只影响新实例，已启动实例的待办名仍按启动时版本")
    void startedInstanceKeepsNodeNamesWhenTemplateRenamed() {
        engine.deploy("rename-flow", "改名流程", DEFINITION, 1L);
        WorkflowInstance instance = engine.start("rename-flow", "ORDER", 201L,
                Map.of("amount", 5000, "seq", 1), 1L);
        WorkflowTask first = taskOf(instance);
        assertThat(first.getNodeName()).isEqualTo("初审");

        String renamed = DEFINITION
                .replace("\"name\": \"初审\"", "\"name\": \"初审（新版）\"")
                .replace("\"name\": \"经理审批\"", "\"name\": \"经理审批（新版）\"");
        engine.deploy("rename-flow", "改名流程 v2", renamed, 1L);

        // 已建待办不被新版模板改名
        assertThat(taskOf(instance).getNodeName()).isEqualTo("初审");
        engine.act(first.getId(), 7L, "APPROVE", "旧版名");
        WorkflowTask second = engine.myTasks(1L).stream()
                .filter(t -> t.getInstanceId().equals(instance.getId()) && t.isOpen())
                .findFirst().orElseThrow();
        assertThat(second.getNodeName()).as("在途实例后续节点也按启动时快照命名").isEqualTo("经理审批");

        // 新实例才用新模板里的节点名
        WorkflowInstance fresh = engine.start("rename-flow", "ORDER", 202L,
                Map.of("amount", 5000, "seq", 2), 1L);
        WorkflowTask freshFirst = engine.myTasks(7L).stream()
                .filter(t -> t.getInstanceId().equals(fresh.getId()) && t.isOpen())
                .findFirst().orElseThrow();
        assertThat(freshFirst.getNodeName()).isEqualTo("初审（新版）");
    }

    @Test
    @DisplayName("定义校验：缺默认分支的条件节点拒绝部署")
    void invalidDefinitionRejected() {
        String bad = """
                {"nodes": [
                  {"id":"start","type":"START"},
                  {"id":"c","type":"CONDITION","rules":[{"expr":"a>1","to":"end"}]},
                  {"id":"end","type":"END"}],
                 "edges":[{"from":"start","to":"c"},{"from":"c","to":"end"}]}
                """;
        assertThatThrownBy(() -> engine.deploy("bad-flow", "坏流程", bad, 1L))
                .isInstanceOf(BizException.class);
    }

    private WorkflowTask taskOf(WorkflowInstance instance) {
        List<WorkflowTask> tasks = engine.myTasks(7L);
        return tasks.stream()
                .filter(t -> t.getInstanceId().equals(instance.getId()) && t.isOpen())
                .findFirst()
                .orElseThrow();
    }

    // ===== v1.31 P0-2 并发语义回归（实例行 FOR UPDATE + 锁内重读） =====

    @Test
    @DisplayName("重复办理：已办任务再 act 被拒（锁内重读语义）")
    void replayActRejectedAfterCompletion() {
        engine.deploy("test-flow", "测试流程", DEFINITION, 1L);
        WorkflowInstance instance = startWith(Map.of("amount", 100));
        WorkflowTask first = taskOf(instance);
        engine.act(first.getId(), 7L, "APPROVE", "通过");
        assertThatThrownBy(() -> engine.act(first.getId(), 7L, "APPROVE", "再次通过"))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("已办理");
    }

    @Test
    @DisplayName("并发办理：两线程同时 act 同任务，恰好一人推进一人被拒")
    void concurrentActSingleWinner() throws Exception {
        engine.deploy("test-flow", "测试流程", DEFINITION, 1L);
        WorkflowInstance instance = startWith(Map.of("amount", 100));
        WorkflowTask first = taskOf(instance);

        java.util.concurrent.CountDownLatch ready = new java.util.concurrent.CountDownLatch(2);
        java.util.concurrent.CountDownLatch go = new java.util.concurrent.CountDownLatch(1);
        java.util.List<Object> outcomes = java.util.Collections.synchronizedList(new java.util.ArrayList<>());
        Runnable actor = () -> {
            ready.countDown();
            try {
                go.await();
                engine.act(first.getId(), 7L, "APPROVE", "并发通过");
                outcomes.add("OK");
            } catch (Exception e) {
                outcomes.add(e);
            }
        };
        Thread t1 = new Thread(actor, "act-1");
        Thread t2 = new Thread(actor, "act-2");
        t1.start();
        t2.start();
        ready.await();
        go.countDown();
        t1.join(10_000);
        t2.join(10_000);

        assertThat(outcomes).hasSize(2);
        long wins = outcomes.stream().filter("OK"::equals).count();
        long rejects = outcomes.stream().filter(o -> o instanceof BizException
                && String.valueOf(((BizException) o).getMessage()).contains("已办理")).count();
        // 实例行锁串行化：恰好一人推进，另一人锁内重读到已办被拒——不再双推进
        assertThat(wins).isEqualTo(1);
        assertThat(rejects).isEqualTo(1);
        assertThat(engine.instance(first.getInstanceId()).getState()).isEqualTo("COMPLETED");
    }

    @Test
    @DisplayName("批三-B 提交人回避：开启后发起人办理自己发起的实例被拒；默认关时不拦")
    void submitterRecusalToggle() {
        org.springframework.test.util.ReflectionTestUtils.setField(engine, "submitterRecusal", true);
        try {
            engine.deploy("test-flow", "测试流程", DEFINITION, 1L);
            WorkflowInstance instance = startWith(Map.of("amount", 100));
            WorkflowTask first = taskOf(instance);
            assertThatThrownBy(() -> engine.act(first.getId(), 1L, "APPROVE", "自批"))
                    .isInstanceOf(BizException.class)
                    .hasMessageContaining("提交人回避");
        } finally {
            org.springframework.test.util.ReflectionTestUtils.setField(engine, "submitterRecusal", false);
        }
        // 默认关：既有轻量直批语义不变（与 highAmountGoesThroughRoleApproval 同构链路）
        WorkflowInstance instance = startWith(Map.of("amount", 5000));
        WorkflowTask first = taskOf(instance);
        engine.act(first.getId(), 7L, "APPROVE", "初审通过");
        WorkflowTask second = engine.myTasks(1L).stream()
                .filter(t -> t.getInstanceId().equals(instance.getId()) && t.isOpen())
                .findFirst().orElseThrow();
        engine.act(second.getId(), 1L, "APPROVE", "发起人直批（默认关）");
    }

}
