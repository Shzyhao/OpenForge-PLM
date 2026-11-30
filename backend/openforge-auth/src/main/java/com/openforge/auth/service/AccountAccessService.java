package com.openforge.auth.service;

import com.openforge.auth.dto.AccountAccessView;
import com.openforge.auth.entity.SysTenant;
import com.openforge.auth.entity.SysUser;
import com.openforge.auth.mapper.TenantMapper;
import com.openforge.auth.mapper.UserMapper;
import com.openforge.common.api.ErrorCode;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;

import java.time.ZoneId;

/**
 * 账号可用性判定（与 AuthService.login 的在用口径一致）：用户在用 + 所属租户在用。
 * 消费方：网关请求路径校验（/api/v1/internal/users/{id}/access）、auth 与各业务服务的权限拦截器。
 */
@Service
@RequiredArgsConstructor
public class AccountAccessService {

    private final UserMapper userMapper;
    private final TenantMapper tenantMapper;

    public AccountAccessView accessOf(Long userId) {
        SysUser user = userId == null ? null : userMapper.selectById(userId);
        if (user == null) {
            return new AccountAccessView(userId, false, ErrorCode.UNAUTHORIZED.getCode(), null, null);
        }
        if (!"ACTIVE".equals(user.getStatus())) {
            return new AccountAccessView(userId, false, ErrorCode.ACCOUNT_DISABLED.getCode(), null, null);
        }
        // 平台租户(0)不校验（与登录口径一致）
        if (user.getTenantId() != null && user.getTenantId() != 0L) {
            SysTenant tenant = tenantMapper.selectById(user.getTenantId());
            if (tenant == null || !Integer.valueOf(1).equals(tenant.getEnabled())) {
                return new AccountAccessView(userId, false, ErrorCode.TENANT_DISABLED.getCode(), null, null);
            }
        }
        Long passwordUpdatedAt = user.getPasswordUpdatedAt() == null ? null
                : user.getPasswordUpdatedAt().atZone(ZoneId.systemDefault()).toInstant().toEpochMilli();
        return new AccountAccessView(userId, true, null, user.getUserType(), passwordUpdatedAt);
    }
}
