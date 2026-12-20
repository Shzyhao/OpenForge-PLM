package com.openforge.auth.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.openforge.auth.dto.AccountAccessView;
import com.openforge.auth.dto.PrincipalsResolved;
import com.openforge.auth.entity.SysRole;
import com.openforge.auth.mapper.RoleMapper;
import com.openforge.auth.mapper.UserMapper;
import com.openforge.common.tenant.TenantContext;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;

import java.util.Collection;
import java.util.List;
import java.util.Objects;

/**
 * 审批人引用解析（流程定义部署前校验、运行期预检共用）：按角色编码 / 用户 id 批量查存在性与可用性。
 * 可用性口径与登录、权限拦截器同源（{@link AccountAccessService}），免得校验时放行、运行期却办理不了。
 * 可见范围沿用 {@link TenantGuard}：报错会说出「哪个 id 不存在」，不按调用者的租户收口的话，
 * 持流程管理权限的租户管理员就能借部署逐个探测他租户的账号与角色是否存在、是否停用。
 * 同一个口径的两头都要记住：租户调用方看不到平台账号（按不存在应答）——租户实例里把平台账号直接填成审批人的，
 * 运行期预检会拦下办理人的提交；要让平台账号审批，用平台共享角色。
 */
@Service
@RequiredArgsConstructor
public class PrincipalResolveService {

    private final RoleMapper roleMapper;
    private final UserMapper userMapper;
    private final AccountAccessService accountAccessService;

    /** 只回「存在且在调用者可见范围内」的；入参里的 null 与空串不参与查询。 */
    public PrincipalsResolved resolve(Collection<String> roleCodes, Collection<Long> userIds) {
        List<String> codes = roleCodes == null ? List.of() : roleCodes.stream()
                .filter(c -> c != null && !c.isBlank()).distinct().toList();
        List<Long> ids = userIds == null ? List.of() : userIds.stream().filter(Objects::nonNull).distinct().toList();
        List<PrincipalsResolved.ResolvedRole> roles = codes.isEmpty() ? List.of()
                : roleMapper.selectList(new LambdaQueryWrapper<SysRole>().in(SysRole::getRoleCode, codes)).stream()
                        .filter(this::roleVisible)
                        .map(r -> new PrincipalsResolved.ResolvedRole(
                                r.getRoleCode(), !Integer.valueOf(0).equals(r.getEnabled())))
                        .toList();
        List<PrincipalsResolved.ResolvedUser> users = ids.isEmpty() ? List.of()
                : userMapper.selectBatchIds(ids).stream()
                        .filter(u -> TenantGuard.inScope(u.getTenantId()))
                        .map(u -> {
                            AccountAccessView access = accountAccessService.accessOf(u.getId());
                            return new PrincipalsResolved.ResolvedUser(u.getId(), access.active(), access.disabledCode());
                        })
                        .toList();
        return new PrincipalsResolved(roles, users);
    }

    /** 与 RbacService.listRoles 同口径：非平台租户见本租户角色与平台共享角色（tenant 0）。 */
    private boolean roleVisible(SysRole role) {
        if (!TenantGuard.restricted()) {
            return true;
        }
        long tenantId = TenantContext.getTenantId();
        return role.getTenantId() != null
                && (role.getTenantId() == tenantId || role.getTenantId() == TenantContext.DEFAULT_TENANT);
    }
}
