package com.openforge.auth.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import com.openforge.auth.entity.SysAuditLog;
import com.openforge.auth.entity.SysLoginLog;
import com.openforge.auth.mapper.AuditLogMapper;
import com.openforge.auth.mapper.LoginLogMapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.sql.LikeEscape;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import io.micrometer.core.instrument.Metrics;
import org.springframework.stereotype.Service;

/** 安全日志（方案 F6 登录日志 / F7 权限变更审计）。 */
@Slf4j
@Service
@RequiredArgsConstructor
public class SecurityLogService {

    private final LoginLogMapper loginLogMapper;
    private final AuditLogMapper auditLogMapper;
    private final com.openforge.auth.mapper.UserMapper userMapper;

    public void recordLogin(String username, boolean success, String reason, String ip, String userAgent) {
        try {
            SysLoginLog entry = new SysLoginLog();
            entry.setUsername(username);
            entry.setSuccess(success ? 1 : 0);
            entry.setReason(reason);
            entry.setIp(ip);
            entry.setUserAgent(userAgent == null ? null
                    : userAgent.substring(0, Math.min(userAgent.length(), 255)));
            loginLogMapper.insert(entry);
        } catch (Exception e) {
            log.warn("login log failed: {}", e.getMessage()); // 日志失败不阻断登录
            Metrics.counter("openforge_audit_report_fail_total", "source", "auth-login-log").increment();   // v1.27 P2#11
        }
    }

    public void audit(Long operatorId, String action, String targetType, String targetId, String detail) {
        try {
            SysAuditLog entry = new SysAuditLog();
            entry.setOperatorId(operatorId);
            entry.setAction(action);
            entry.setTargetType(targetType);
            entry.setTargetId(targetId);
            entry.setDetail(detail);
            auditLogMapper.insert(entry);
        } catch (Exception e) {
            log.warn("audit log failed: {}", e.getMessage());
            Metrics.counter("openforge_audit_report_fail_total", "source", "auth-audit-log").increment();   // v1.27 P2#11
        }
    }

    public Page<SysLoginLog> loginLogs(long page, long pageSize, String username) {
        LambdaQueryWrapper<SysLoginLog> wrapper = new LambdaQueryWrapper<SysLoginLog>()
                .orderByDesc(SysLoginLog::getId);
        if (username != null && !username.isBlank()) {
            // 关键字里的 % 与 _ 按字面匹配
            wrapper.like(SysLoginLog::getUsername, LikeEscape.escape(username.trim()));
        }
        return loginLogMapper.selectPage(Page.of(page, Math.min(pageSize, 200)), wrapper);
    }

    public Page<SysAuditLog> auditLogs(long page, long pageSize, String action) {
        LambdaQueryWrapper<SysAuditLog> wrapper = new LambdaQueryWrapper<SysAuditLog>()
                .orderByDesc(SysAuditLog::getId);
        if (action != null && !action.isBlank()) {
            // 关键字里的 % 与 _ 按字面匹配
            wrapper.like(SysAuditLog::getAction, LikeEscape.escape(action.trim()));
        }
        Page<SysAuditLog> result = auditLogMapper.selectPage(Page.of(page, Math.min(pageSize, 200)), wrapper);
        fillOperatorNames(result.getRecords());
        return result;
    }

    /**
     * 操作人的用户名 / 显示名按本页的 operatorId 一次批量补全（一页最多 200 行，只多一次主键查询）。
     * 用户已删除（逻辑删，查不出来）或不存在时留空——页面只显示 id。
     */
    private void fillOperatorNames(java.util.List<SysAuditLog> rows) {
        java.util.Set<Long> ids = rows.stream()
                .map(SysAuditLog::getOperatorId)
                .filter(java.util.Objects::nonNull)
                .collect(java.util.stream.Collectors.toSet());
        if (ids.isEmpty()) {
            return;
        }
        java.util.Map<Long, com.openforge.auth.entity.SysUser> users = userMapper.selectBatchIds(ids).stream()
                .collect(java.util.stream.Collectors.toMap(com.openforge.auth.entity.SysUser::getId, u -> u));
        for (SysAuditLog row : rows) {
            com.openforge.auth.entity.SysUser user = row.getOperatorId() == null ? null : users.get(row.getOperatorId());
            if (user != null) {
                row.setOperatorName(user.getUsername());
                row.setOperatorDisplayName(user.getDisplayName());
            }
        }
    }
}
