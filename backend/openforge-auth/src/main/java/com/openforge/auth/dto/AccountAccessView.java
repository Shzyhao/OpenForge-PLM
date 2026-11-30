package com.openforge.auth.dto;

/**
 * 账号可用性视图（网关请求路径校验用）。
 * 2026-11-29 五域审查实锤：权限拦截器与内部权限接口此前都不读 status——停用用户/停用租户后，
 * 已签发的 JWT 在 TTL（默认 120 分钟）内仍可访问全部未加权限注解的端点。
 * active=false 时 disabledCode 为应答码（2001 账号不存在 / 2003 账号已停用 / 2007 租户已停用）；
 * userType = SUPER/NORMAL（仅在用时下发，auth 拦截器据此做固定 admin 免检）；
 * passwordUpdatedAt = 最近一次改密时刻（epoch 毫秒，null=无记录），签发早于它的令牌视为已吊销。
 */
public record AccountAccessView(Long userId, boolean active, Integer disabledCode, String userType,
                                Long passwordUpdatedAt) {
}
