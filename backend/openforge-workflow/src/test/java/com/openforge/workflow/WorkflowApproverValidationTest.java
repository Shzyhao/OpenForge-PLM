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
}
