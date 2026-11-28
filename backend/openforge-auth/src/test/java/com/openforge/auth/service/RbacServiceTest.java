package com.openforge.auth.service;

import com.openforge.auth.entity.SysRole;
import com.openforge.auth.entity.SysUser;
import com.openforge.auth.entity.SysUserRole;
import com.openforge.auth.mapper.RoleMapper;
import com.openforge.auth.mapper.UserMapper;
import com.openforge.auth.mapper.UserRoleMapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class RbacServiceTest {

    @Mock
    private RoleMapper roleMapper;
    @Mock
    private UserRoleMapper userRoleMapper;
    @Mock
    private UserMapper userMapper;
    @Mock
    private com.openforge.auth.mapper.RolePermissionMapper rolePermissionMapper;
    @Mock
    private SecurityLogService securityLogService;

    private RbacService rbacService;

    @BeforeEach
    void setUp() {
        rbacService = new RbacService(roleMapper, userRoleMapper, userMapper, rolePermissionMapper, securityLogService);
    }

    @Test
    @DisplayName("复核④：ADMINS 成员变更仅 SUPER 可操作（防提权/防踢出 admin）")
    void adminsMemberChangeOnlyBySuper() {
        SysRole admins = new SysRole();
        admins.setId(1L);
        admins.setRoleCode("ADMINS");
        when(roleMapper.selectById(1L)).thenReturn(admins);

        SysUser normal = new SysUser();
        normal.setId(2L);
        normal.setUserType("NORMAL");
        when(userMapper.selectById(2L)).thenReturn(normal);
        assertThatThrownBy(() -> rbacService.addMembers(1L, 2L, List.of(3L)))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("仅固定 admin");
        assertThatThrownBy(() -> rbacService.removeMember(1L, 2L, 3L))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("仅固定 admin");

        SysUser superUser = new SysUser();
        superUser.setId(1L);
        superUser.setUserType("SUPER");
        when(userMapper.selectById(1L)).thenReturn(superUser);
        when(userMapper.selectById(3L)).thenReturn(new SysUser());
        assertThatCode(() -> rbacService.addMembers(1L, 1L, List.of(3L))).doesNotThrowAnyException();
    }

    @Test
    @DisplayName("创建角色：编码重复应抛 ROLE_CODE_ALREADY_EXISTS")
    void createRoleDuplicateShouldFail() {
        when(roleMapper.selectCount(any())).thenReturn(1L);

        assertThatThrownBy(() -> rbacService.createRole("QA", "质量"))
                .isInstanceOf(BizException.class)
                .satisfies(e -> assertThat(((BizException) e).getErrorCode())
                        .isEqualTo(ErrorCode.ROLE_CODE_ALREADY_EXISTS));
    }

    @Test
    @DisplayName("分配角色：包含不存在的 roleId 应抛 ROLE_NOT_FOUND 且不落库")
    void assignRolesWithUnknownRoleShouldFail() {
        when(roleMapper.selectCount(any())).thenReturn(1L); // 传了 2 个角色但只有 1 个有效

        assertThatThrownBy(() -> rbacService.assignRoles(1L, 1L, List.of(10L, 999L)))
                .isInstanceOf(BizException.class)
                .satisfies(e -> assertThat(((BizException) e).getErrorCode())
                        .isEqualTo(ErrorCode.ROLE_NOT_FOUND));
        verify(userRoleMapper, never()).insert(any(SysUserRole.class));
    }

    @Test
    @DisplayName("分配角色：先清空旧绑定再全量插入（覆盖语义）")
    void assignRolesShouldReplaceAll() {
        when(roleMapper.selectCount(any())).thenReturn(2L);

        rbacService.assignRoles(3L, 1L, List.of(10L, 20L, 20L)); // 含重复，应去重后插入 2 条

        verify(userRoleMapper, times(1)).delete(any());
        ArgumentCaptor<SysUserRole> captor = ArgumentCaptor.forClass(SysUserRole.class);
        verify(userRoleMapper, times(2)).insert(captor.capture());
        assertThat(captor.getAllValues())
                .extracting(SysUserRole::getRoleId)
                .containsExactlyInAnyOrder(10L, 20L);
    }

    @Test
    @DisplayName("删除角色：内置角色拒绝")
    void deleteBuiltinRoleRejected() {
        SysRole role = new SysRole();
        role.setId(1L);
        role.setBuiltin(1);
        when(roleMapper.selectById(1L)).thenReturn(role);
        assertThatThrownBy(() -> rbacService.deleteRole(1L))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("内置角色");
    }

    @Test
    @DisplayName("删除角色：仍有成员拒绝；无成员自定义角色可删")
    void deleteRoleMemberGuard() {
        SysRole role = new SysRole();
        role.setId(20L);
        role.setBuiltin(0);
        when(roleMapper.selectById(20L)).thenReturn(role);
        when(userRoleMapper.selectCount(any())).thenReturn(3L);
        assertThatThrownBy(() -> rbacService.deleteRole(20L))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("成员");

        when(userRoleMapper.selectCount(any())).thenReturn(0L);
        org.mockito.Mockito.verify(rolePermissionMapper, org.mockito.Mockito.never())
                .delete(any(com.baomidou.mybatisplus.core.conditions.Wrapper.class));
        rbacService.deleteRole(20L); // 无成员可删（清绑定+删角色）
        org.mockito.Mockito.verify(rolePermissionMapper)
                .delete(any(com.baomidou.mybatisplus.core.conditions.Wrapper.class));
        org.mockito.Mockito.verify(roleMapper).deleteById(20L);
    }

    @Test
    @DisplayName("分配空角色列表：仅清空绑定")
    void assignEmptyRolesShouldOnlyDelete() {
        rbacService.assignRoles(1L, 1L, List.of());

        verify(userRoleMapper, times(1)).delete(any());
        verify(userRoleMapper, never()).insert(any(SysUserRole.class));
    }
}
