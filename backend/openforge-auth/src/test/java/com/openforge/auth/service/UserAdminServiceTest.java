package com.openforge.auth.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.openforge.auth.client.WorkflowHandoverClient;
import com.openforge.auth.dto.CreateUserRequest;
import com.openforge.auth.entity.SysUser;
import com.openforge.auth.mapper.RoleMapper;
import com.openforge.auth.mapper.UserMapper;
import com.openforge.auth.mapper.UserRoleMapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.InOrder;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.TransactionStatus;
import org.springframework.transaction.support.SimpleTransactionStatus;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.LocalDateTime;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.contains;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

/** admin 保护矩阵（方案 3.3）与用户管理核心规则。 */
@ExtendWith(MockitoExtension.class)
class UserAdminServiceTest {

    @Mock
    private UserMapper userMapper;
    @Mock
    private UserRoleMapper userRoleMapper;
    @Mock
    private RoleMapper roleMapper;
    @Mock
    private RbacService rbacService;
    @Mock
    private com.openforge.auth.mapper.PasswordHistoryMapper passwordHistoryMapper;
    @Mock
    private SecurityLogService securityLogService;
    @Mock
    private HandoverCoordinator handovers;

    @Mock
    private com.openforge.auth.mapper.TenantMapper tenantMapper;

    /** 记录事务此刻是否开着的假事务管理器：用来断言「调流程服务时不在事务里」。 */
    private final class TxProbe implements PlatformTransactionManager {
        private boolean active;

        @Override
        public TransactionStatus getTransaction(TransactionDefinition definition) {
            active = true;
            return new SimpleTransactionStatus();
        }

        @Override
        public void commit(TransactionStatus status) {
            active = false;
        }

        @Override
        public void rollback(TransactionStatus status) {
            active = false;
        }
    }

    private final TxProbe txProbe = new TxProbe();

    private UserAdminService service;

    private static final Long ADMIN_ID = 1L;    // 固定 admin（SUPER）
    private static final Long ADMINS_USER = 2L; // ADMINS 角色用户
    private static final Long NORMAL_USER = 3L;

    /**
     * 纯 Mockito 环境里没有 MyBatis-Plus 的启动流程：LambdaUpdateWrapper 一构造就解析 SysUser 的列，实体元数据得先登记。
     * 此前是沾了同一个 JVM 里先前跑过的 Spring 上下文的光——单独跑这个类会整片报「can not find lambda cache」。
     */
    @org.junit.jupiter.api.BeforeAll
    static void registerEntityMetadata() {
        com.baomidou.mybatisplus.core.metadata.TableInfoHelper.initTableInfo(
                new org.apache.ibatis.builder.MapperBuilderAssistant(new com.baomidou.mybatisplus.core.MybatisConfiguration(), ""),
                SysUser.class);
    }

    @BeforeEach
    void setUp() {
        service = new UserAdminService(userMapper, userRoleMapper, roleMapper, rbacService,
                new BCryptPasswordEncoder(), passwordHistoryMapper, securityLogService, handovers,
                new TransactionTemplate(txProbe), tenantMapper);
        ReflectionTestUtils.setField(service, "passwordExpiryDays", 180);
    }

    private SysUser user(Long id, String userType) {
        SysUser u = new SysUser();
        u.setId(id);
        u.setUsername("user" + id);
        u.setUserType(userType);
        u.setStatus("ACTIVE");
        u.setFailedLoginCount(0);
        u.setFirstLoginChange(0);
        u.setPasswordHash(new BCryptPasswordEncoder().encode("oldpass123"));
        u.setPasswordUpdatedAt(LocalDateTime.now());
        return u;
    }

    @Test
    @DisplayName("保护矩阵：ADMINS 用户不可修改 admin（R3 核心）")
    void adminsCannotModifyAdmin() {
        when(userMapper.selectById(ADMIN_ID)).thenReturn(user(ADMIN_ID, "SUPER"));
        assertThatThrownBy(() -> service.update(ADMIN_ID, ADMINS_USER, "hack", null, null))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("只有 admin 本人");
        assertThatThrownBy(() -> service.resetPassword(ADMIN_ID, ADMINS_USER, "NewPass1234"))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("只有 admin 本人");
    }

    @Test
    @DisplayName("保护矩阵：admin 可修改自己；admin 不可被停用/删除（任何人）")
    void adminSelfModifyAndImmutable() {
        when(userMapper.selectById(ADMIN_ID)).thenReturn(user(ADMIN_ID, "SUPER"));
        when(passwordHistoryMapper.selectList(any())).thenReturn(java.util.List.of());
        when(passwordHistoryMapper.insert(any(com.openforge.auth.entity.SysPasswordHistory.class))).thenReturn(1);
        assertThatCode(() -> service.update(ADMIN_ID, ADMIN_ID, "Admin", null, null))
                .doesNotThrowAnyException();
        assertThatCode(() -> service.resetPassword(ADMIN_ID, ADMIN_ID, "NewPass1234"))
                .doesNotThrowAnyException();
        // 不可停用/删除——即使是 admin 自己
        assertThatThrownBy(() -> service.changeStatus(ADMIN_ID, ADMIN_ID, false))
                .isInstanceOf(BizException.class).hasMessageContaining("不可停用");
        assertThatThrownBy(() -> service.delete(ADMIN_ID, ADMIN_ID))
                .isInstanceOf(BizException.class).hasMessageContaining("不可删除");
    }

    @Test
    @DisplayName("保护矩阵：不能停用/删除自己（普通用户）")
    void cannotDisableOrDeleteSelf() {
        when(userMapper.selectById(NORMAL_USER)).thenReturn(user(NORMAL_USER, "NORMAL"));
        assertThatThrownBy(() -> service.changeStatus(NORMAL_USER, NORMAL_USER, false))
                .isInstanceOf(BizException.class).hasMessageContaining("自己");
        assertThatThrownBy(() -> service.delete(NORMAL_USER, NORMAL_USER))
                .isInstanceOf(BizException.class).hasMessageContaining("自己");
    }

    @Test
    @DisplayName("批量启停：含 admin 目标整体拒绝（事务语义）")
    void batchStatusProtectsAdmin() {
        when(userMapper.selectById(NORMAL_USER)).thenReturn(user(NORMAL_USER, "NORMAL"));
        when(userMapper.selectById(ADMIN_ID)).thenReturn(user(ADMIN_ID, "SUPER"));
        assertThatThrownBy(() -> service.changeStatusBatch(
                java.util.List.of(NORMAL_USER, ADMIN_ID), ADMINS_USER, false))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("固定管理员");
    }

    @Test
    @DisplayName("自助更新邮箱（邮箱改造 2026-11）：合法地址入库并审计 EMAIL_CHANGE")
    void updateMyEmailSavesAndAudits() {
        SysUser target = user(NORMAL_USER, "NORMAL");
        when(userMapper.selectById(NORMAL_USER)).thenReturn(target);

        service.updateMyEmail(NORMAL_USER, "user@example.com");

        // 定点更新（2026-11-28 复核）：断言走 update(null, wrapper) 且 email 入参正确
        verify(userMapper).update(org.mockito.ArgumentMatchers.isNull(),
                org.mockito.ArgumentMatchers.argThat(w -> {
                    var wrapper = (com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<?>) w;
                    return String.valueOf(wrapper.getSqlSet()).contains("email")
                            && wrapper.getParamNameValuePairs().containsValue("user@example.com");
                }));
        assertThat(target.getEmail()).isEqualTo("user@example.com");
        verify(securityLogService).audit(eq(NORMAL_USER), eq("EMAIL_CHANGE"), eq("USER"),
                eq(String.valueOf(NORMAL_USER)), anyString());
    }

    @Test
    @DisplayName("自助更新邮箱：非法格式/空白串拒绝且不落库")
    void updateMyEmailRejectsInvalidAndBlank() {
        when(userMapper.selectById(NORMAL_USER)).thenReturn(user(NORMAL_USER, "NORMAL"));

        assertThatThrownBy(() -> service.updateMyEmail(NORMAL_USER, "not-an-email"))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("邮箱格式不正确");
        assertThatThrownBy(() -> service.updateMyEmail(NORMAL_USER, "   "))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("邮箱不能为空");
        verify(userMapper, never()).updateById(any(SysUser.class));
    }

    @Test
    @DisplayName("创建用户：邮箱格式不合法拒绝（口径与自助/管理编辑一致）")
    void createRejectsInvalidEmail() {
        CreateUserRequest req = new CreateUserRequest();
        req.setUsername("newuser");
        req.setPassword("Str0ngPass");
        req.setEmail("o'neil@example.com");

        assertThatThrownBy(() -> service.create(req, ADMIN_ID))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("邮箱格式不正确");
        verify(userMapper, never()).insert(any(SysUser.class));
    }

    @Test
    @DisplayName("创建用户：首登强制改密 + 密码强度校验")
    void createUserValidates() {
        when(userMapper.selectCount(any())).thenReturn(0L);
        when(userMapper.insert(any(SysUser.class))).thenAnswer(inv -> {
            inv.getArgument(0, SysUser.class).setId(9L);
            return 1;
        });
        CreateUserRequest req = new CreateUserRequest();
        req.setUsername("newuser");
        req.setPassword("Str0ngPass");
        SysUser created = service.create(req, ADMIN_ID);
        assertThat(created.getFirstLoginChange()).isEqualTo(1);
        assertThat(created.getUserType()).isEqualTo("NORMAL");

        req.setPassword("weak"); // 强度不足
        assertThatThrownBy(() -> service.create(req, ADMIN_ID))
                .isInstanceOf(BizException.class)
                .satisfies(e -> assertThat(((BizException) e).getErrorCode())
                        .isEqualTo(ErrorCode.WEAK_PASSWORD));
    }

    @Test
    @DisplayName("修改自己的密码：旧密错误拒绝；成功后解除强制改密状态")
    void changeMyPasswordFlow() {
        SysUser u = user(NORMAL_USER, "NORMAL");
        u.setFirstLoginChange(1);
        when(userMapper.selectById(NORMAL_USER)).thenReturn(u);
        when(passwordHistoryMapper.selectList(any())).thenReturn(java.util.List.of());
        when(passwordHistoryMapper.insert(any(com.openforge.auth.entity.SysPasswordHistory.class))).thenReturn(1);

        assertThatThrownBy(() -> service.changeMyPassword(NORMAL_USER, "wrongpass1", "NewPass1234"))
                .isInstanceOf(BizException.class);

        service.changeMyPassword(NORMAL_USER, "oldpass123", "NewPass1234");
        assertThat(u.getFirstLoginChange()).isEqualTo(0);
        assertThat(u.getPasswordUpdatedAt()).isAfter(LocalDateTime.now().minusMinutes(1));
    }

    // ===== 启停用带审批交接（2026-12-20，用户定：停用可选指定交接人，重新启用时撤销） =====

    private static final Long SUCCESSOR = 4L;

    @Test
    @DisplayName("停用并指定交接人：交接人先校验；停用落库之后才调流程服务，且调用时不在事务里")
    void disableWithHandoverHandsOverAfterTheStatusIsWritten() {
        when(userMapper.selectById(NORMAL_USER)).thenReturn(user(NORMAL_USER, "NORMAL"));
        when(userMapper.selectById(SUCCESSOR)).thenReturn(user(SUCCESSOR, "NORMAL"));
        java.util.List<Boolean> inTransaction = new java.util.ArrayList<>();
        doAnswer(inv -> {
            inTransaction.add(txProbe.active);
            return new WorkflowHandoverClient.Result(NORMAL_USER, SUCCESSOR, 1, 0);
        }).when(handovers).handover(eq(NORMAL_USER), eq(SUCCESSOR), eq(ADMIN_ID), eq("停用时指定交接人"), any());

        SysUser result = service.changeStatus(NORMAL_USER, ADMIN_ID, false, SUCCESSOR);

        assertThat(result.getStatus()).isEqualTo("DISABLED");
        InOrder order = inOrder(handovers, userMapper);
        order.verify(handovers).expireDelegations(eq(NORMAL_USER), any()); // 委托规则先失效
        order.verify(userMapper).update(isNull(), any());
        order.verify(handovers).handover(eq(NORMAL_USER), eq(SUCCESSOR), eq(ADMIN_ID), eq("停用时指定交接人"), any());
        assertThat(inTransaction).containsExactly(false);
    }

    @Test
    @DisplayName("停用并指定交接人，流程服务调不通：人已经停了，如实报「已停用但交接没完成」，不回滚停用")
    void handoverFailureAfterDisableIsReportedHonestly() {
        when(userMapper.selectById(NORMAL_USER)).thenReturn(user(NORMAL_USER, "NORMAL"));
        when(userMapper.selectById(SUCCESSOR)).thenReturn(user(SUCCESSOR, "NORMAL"));
        doThrow(new BizException(ErrorCode.INTERNAL_ERROR, "流程服务不可用: 连接被拒"))
                .when(handovers).handover(eq(NORMAL_USER), eq(SUCCESSOR), eq(ADMIN_ID), eq("停用时指定交接人"), any());

        assertThatThrownBy(() -> service.changeStatus(NORMAL_USER, ADMIN_ID, false, SUCCESSOR))
                .isInstanceOf(BizException.class)
                .satisfies(e -> assertThat(((BizException) e).getErrorCode()).isEqualTo(ErrorCode.HANDOVER_INCOMPLETE))
                .hasMessage("用户已停用，但交接没有完成：流程服务不可用: 连接被拒；可在用户列表里对该用户「指定交接人」重试");
        verify(userMapper).update(isNull(), any()); // 停用已落库
    }

    @Test
    @DisplayName("启用：先撤销交接关系，再启用")
    void enableRevokesTheHandoverFirst() {
        when(userMapper.selectById(NORMAL_USER)).thenReturn(user(NORMAL_USER, "NORMAL"));

        SysUser result = service.changeStatus(NORMAL_USER, ADMIN_ID, true);

        assertThat(result.getStatus()).isEqualTo("ACTIVE");
        InOrder order = inOrder(handovers, userMapper);
        order.verify(handovers).revokeBeforeEnable(eq(NORMAL_USER), any());
        order.verify(userMapper).update(isNull(), any());
    }

    @Test
    @DisplayName("启用：撤销交接关系失败 → 启用被拒，状态不动")
    void enableIsAbortedWhenRevokeFails() {
        SysUser target = user(NORMAL_USER, "NORMAL");
        target.setStatus("DISABLED");
        when(userMapper.selectById(NORMAL_USER)).thenReturn(target);
        doThrow(new BizException(ErrorCode.INTERNAL_ERROR, "流程服务不可用: 超时"))
                .when(handovers).revokeBeforeEnable(eq(NORMAL_USER), any());

        assertThatThrownBy(() -> service.changeStatus(NORMAL_USER, ADMIN_ID, true))
                .isInstanceOf(BizException.class).hasMessage("流程服务不可用: 超时");
        assertThat(target.getStatus()).isEqualTo("DISABLED");
        verify(userMapper, never()).update(any(), any());
    }

    @Test
    @DisplayName("停用不指定交接人：先让他发出的委托规则失效，再停用；不建交接")
    void disableWithoutHandoverExpiresDelegationsFirst() {
        when(userMapper.selectById(NORMAL_USER)).thenReturn(user(NORMAL_USER, "NORMAL"));

        service.changeStatus(NORMAL_USER, ADMIN_ID, false);

        InOrder order = inOrder(handovers, userMapper);
        order.verify(handovers).expireDelegations(eq(NORMAL_USER), any());
        order.verify(userMapper).update(isNull(), any());
        verify(handovers, never()).handover(any(), any(), any(), any(), any());
    }

    @Test
    @DisplayName("停用时委托规则失效不了（流程服务调不通）：不停用，状态不动")
    void disableIsAbortedWhenDelegationsCannotBeExpired() {
        SysUser target = user(NORMAL_USER, "NORMAL");
        when(userMapper.selectById(NORMAL_USER)).thenReturn(target);
        doThrow(new BizException(ErrorCode.INTERNAL_ERROR, "流程服务不可用: 超时"))
                .when(handovers).expireDelegations(eq(NORMAL_USER), any());

        assertThatThrownBy(() -> service.changeStatus(NORMAL_USER, ADMIN_ID, false))
                .isInstanceOf(BizException.class).hasMessage("流程服务不可用: 超时");
        assertThat(target.getStatus()).isEqualTo("ACTIVE");
        verify(userMapper, never()).update(any(), any());
    }

    @Test
    @DisplayName("交接人校验：不能是本人、必须是在用账号、必须存在（跨租户同按不存在）；不通过时什么都不改")
    void handoverTargetMustBeAnotherActiveUser() {
        when(userMapper.selectById(NORMAL_USER)).thenReturn(user(NORMAL_USER, "NORMAL"));
        SysUser disabled = user(SUCCESSOR, "NORMAL");
        disabled.setStatus("DISABLED");
        when(userMapper.selectById(SUCCESSOR)).thenReturn(disabled);
        when(userMapper.selectById(99L)).thenReturn(null);

        assertThatThrownBy(() -> service.changeStatus(NORMAL_USER, ADMIN_ID, false, NORMAL_USER))
                .isInstanceOf(BizException.class).hasMessage("交接人不能是本人");
        assertThatThrownBy(() -> service.changeStatus(NORMAL_USER, ADMIN_ID, false, SUCCESSOR))
                .isInstanceOf(BizException.class).hasMessage("交接人账号已停用，不能作为交接人");
        assertThatThrownBy(() -> service.changeStatus(NORMAL_USER, ADMIN_ID, false, 99L))
                .isInstanceOf(BizException.class).hasMessage("用户不存在");
        verify(userMapper, never()).update(any(), any());
        verifyNoInteractions(handovers);
    }

    @Test
    @DisplayName("给已停用的用户指定交接人：改派结果带回、写审计；在用的用户不走这条路；没选人按参数错误")
    void handoverForDisabledUserOnly() {
        SysUser disabled = user(NORMAL_USER, "NORMAL");
        disabled.setStatus("DISABLED");
        when(userMapper.selectById(NORMAL_USER)).thenReturn(disabled);
        when(userMapper.selectById(SUCCESSOR)).thenReturn(user(SUCCESSOR, "NORMAL"));
        when(handovers.handover(eq(NORMAL_USER), eq(SUCCESSOR), eq(ADMIN_ID), eq("指定交接人"), any()))
                .thenReturn(new WorkflowHandoverClient.Result(NORMAL_USER, SUCCESSOR, 2, 1));

        assertThatThrownBy(() -> service.handover(NORMAL_USER, null, ADMIN_ID))
                .isInstanceOf(BizException.class).hasMessage("请选择交接人");
        UserAdminService.HandoverSummary summary = service.handover(NORMAL_USER, SUCCESSOR, ADMIN_ID);

        assertThat(summary.transferredTasks()).isEqualTo(2);
        assertThat(summary.runningInstances()).isEqualTo(1L);
        verify(securityLogService).audit(eq(ADMIN_ID), eq("USER_HANDOVER"), eq("USER"),
                eq(String.valueOf(NORMAL_USER)), contains("指定交接人"));

        when(userMapper.selectById(NORMAL_USER)).thenReturn(user(NORMAL_USER, "NORMAL"));
        assertThatThrownBy(() -> service.handover(NORMAL_USER, SUCCESSOR, ADMIN_ID))
                .isInstanceOf(BizException.class).hasMessage("该用户没有停用，无需交接（停用时可直接指定交接人）");
    }

    @Test
    @DisplayName("批量启用：保护矩阵全过了才逐个撤销交接关系；批量停用先让委托规则失效、不建交接")
    void batchEnableRevokesAfterProtectionChecks() {
        when(userMapper.selectById(NORMAL_USER)).thenReturn(user(NORMAL_USER, "NORMAL"));
        when(userMapper.selectById(ADMIN_ID)).thenReturn(user(ADMIN_ID, "SUPER"));

        service.changeStatusBatch(java.util.List.of(NORMAL_USER), ADMIN_ID, true);
        verify(handovers).revokeBeforeEnable(eq(NORMAL_USER), any());

        service.changeStatusBatch(java.util.List.of(NORMAL_USER), ADMIN_ID, false);
        verify(handovers).expireDelegations(eq(NORMAL_USER), any()); // 批量停用也先让委托规则失效
        verifyNoMoreInteractions(handovers);

        // 含 admin 的一批：被拒，且没有撤销任何人的交接关系（否则留在停用状态的人反而丢了交接）
        assertThatThrownBy(() -> service.changeStatusBatch(
                java.util.List.of(NORMAL_USER, ADMIN_ID), ADMINS_USER, true))
                .isInstanceOf(BizException.class).hasMessageContaining("固定管理员");
        verifyNoMoreInteractions(handovers);
    }

    @Test
    @DisplayName("交接人必须是同一租户的账号，且所在租户在用：跨租户的、租户已停用的都拦下，什么都不改")
    void handoverTargetMustShareTheTenantAndItsTenantMustBeActive() {
        SysUser from = user(NORMAL_USER, "NORMAL");
        from.setTenantId(5L);
        SysUser other = user(SUCCESSOR, "NORMAL");
        other.setTenantId(6L);
        when(userMapper.selectById(NORMAL_USER)).thenReturn(from);
        when(userMapper.selectById(SUCCESSOR)).thenReturn(other);

        assertThatThrownBy(() -> service.changeStatus(NORMAL_USER, ADMIN_ID, false, SUCCESSOR))
                .isInstanceOf(BizException.class).hasMessage("交接人必须是同一租户的账号");

        SysUser same = user(SUCCESSOR, "NORMAL");
        same.setTenantId(5L);
        when(userMapper.selectById(SUCCESSOR)).thenReturn(same);
        com.openforge.auth.entity.SysTenant disabledTenant = new com.openforge.auth.entity.SysTenant();
        disabledTenant.setEnabled(0);
        when(tenantMapper.selectById(5L)).thenReturn(disabledTenant);
        assertThatThrownBy(() -> service.changeStatus(NORMAL_USER, ADMIN_ID, false, SUCCESSOR))
                .isInstanceOf(BizException.class).hasMessage("交接人所属租户已停用，不能作为交接人");
        verify(userMapper, never()).update(any(), any());
        verifyNoInteractions(handovers);
    }

    @Test
    @DisplayName("批量启用走到一半失败：提示点名「交接关系已撤销、但仍停用」的人")
    void batchEnableNamesTheUsersWhoseHandoverWasAlreadyRevoked() {
        when(userMapper.selectById(NORMAL_USER)).thenReturn(user(NORMAL_USER, "NORMAL"));
        when(userMapper.selectById(SUCCESSOR)).thenReturn(user(SUCCESSOR, "NORMAL"));
        when(handovers.revokeBeforeEnable(eq(NORMAL_USER), any())).thenReturn(true);
        doThrow(new BizException(ErrorCode.INTERNAL_ERROR, "流程服务不可用: 超时"))
                .when(handovers).revokeBeforeEnable(eq(SUCCESSOR), any());

        assertThatThrownBy(() -> service.changeStatusBatch(java.util.List.of(NORMAL_USER, SUCCESSOR), ADMIN_ID, true))
                .isInstanceOf(BizException.class)
                .hasMessage("流程服务不可用: 超时；以下用户的交接关系已撤销、但仍处于停用状态，请重新启用或对他们「指定交接人」：user3");
        verify(userMapper, never()).update(any(), any());
    }

    @Test
    @DisplayName("批量停用中途有人失效不了：整批不执行、谁的状态都没动；提示点名委托规则已经失效的人")
    void batchDisableNamesThoseWhoseDelegationsAlreadyExpired() {
        SysUser first = user(11L, "NORMAL");
        SysUser second = user(12L, "NORMAL");
        when(userMapper.selectById(11L)).thenReturn(first);
        when(userMapper.selectById(12L)).thenReturn(second);
        // 按调用顺序：第一个人（11）失效成功，第二个人（12）失效不了
        doReturn(0).doThrow(new BizException(ErrorCode.INTERNAL_ERROR, "流程服务不可用: 超时"))
                .when(handovers).expireDelegations(anyLong(), any());

        assertThatThrownBy(() -> service.changeStatusBatch(java.util.List.of(11L, 12L), ADMIN_ID, false))
                .isInstanceOf(BizException.class)
                .satisfies(e -> assertThat(((BizException) e).getErrorCode()).isEqualTo(ErrorCode.INTERNAL_ERROR))
                .hasMessage("流程服务不可用: 超时；批量停用没有执行（谁的状态都还没动），"
                        + "但以下用户发出的委托规则已经失效，重新停用会一并完成，不再停用的话他们的委托不会自动恢复：user11");
        verify(userMapper, never()).update(any(), any());
        assertThat(first.getStatus()).isEqualTo("ACTIVE");
        verify(handovers, never()).handover(any(), any(), any(), any(), any());
    }

    @Test
    @DisplayName("删除用户：先让他发出的委托规则失效，再删；失效不了就不删")
    void deleteExpiresDelegationsFirst() {
        SysUser target = user(NORMAL_USER, "NORMAL");
        when(userMapper.selectById(NORMAL_USER)).thenReturn(target);
        doThrow(new BizException(ErrorCode.INTERNAL_ERROR, "流程服务不可用: 超时"))
                .doReturn(0)
                .when(handovers).expireDelegations(eq(NORMAL_USER), any());

        assertThatThrownBy(() -> service.delete(NORMAL_USER, ADMIN_ID))
                .isInstanceOf(BizException.class).hasMessage("流程服务不可用: 超时");
        verify(userMapper, never()).deleteById(anyLong());

        service.delete(NORMAL_USER, ADMIN_ID);

        InOrder order = inOrder(handovers, userMapper);
        order.verify(handovers).expireDelegations(eq(NORMAL_USER), any());
        order.verify(userMapper).deleteById(NORMAL_USER);
        verify(securityLogService).audit(eq(ADMIN_ID), eq("USER_DELETE"), eq("USER"),
                eq(String.valueOf(NORMAL_USER)), anyString());
    }
}
