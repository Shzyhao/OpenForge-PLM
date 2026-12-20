package com.openforge.auth.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import com.openforge.auth.client.WorkflowHandoverClient;
import com.openforge.auth.dto.CreateUserRequest;
import com.openforge.auth.dto.PageResponse;
import com.openforge.auth.entity.SysUser;
import com.openforge.auth.entity.SysUserRole;
import com.openforge.auth.mapper.RoleMapper;
import com.openforge.auth.mapper.UserMapper;
import com.openforge.auth.mapper.UserRoleMapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.sql.LikeEscape;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.LocalDateTime;
import java.util.List;

/**
 * 用户管理（方案 D 组 + A3 admin 保护矩阵）。
 * 保护规则：目标为 SUPER（固定 admin）时——除 admin 本人外的任何操作一律拒绝；
 * admin 永不可停用/删除；任何用户不可删除自己。
 * 启停用带审批交接（2026-12-20，用户定）：停用时可指定交接人接手名下的审批，重新启用时撤销交接关系；
 * 停用 / 删除即令他发出的委托规则失效（失效不了就不停用 / 不删）。
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class UserAdminService {

    private final UserMapper userMapper;
    private final UserRoleMapper userRoleMapper;
    private final RoleMapper roleMapper;
    private final RbacService rbacService;
    private final PasswordEncoder passwordEncoder;
    private final com.openforge.auth.mapper.PasswordHistoryMapper passwordHistoryMapper;
    private final SecurityLogService securityLogService;
    private final HandoverCoordinator handovers;
    private final TransactionTemplate transactionTemplate;
    private final com.openforge.auth.mapper.TenantMapper tenantMapper;

    @Value("${openforge.security.password-expiry-days:180}")
    private int passwordExpiryDays;

    // ===== 保护矩阵（方案 3.3） =====

    private void assertCanOperate(Long operatorId, SysUser target, boolean selfAllowed) {
        if ("SUPER".equals(target.getUserType())) {
            if (!selfAllowed) {
                throw new BizException(ErrorCode.FORBIDDEN, "固定管理员账号不支持该操作");
            }
            if (!target.getId().equals(operatorId)) {
                throw new BizException(ErrorCode.FORBIDDEN, "只有 admin 本人可以修改 admin 账号");
            }
        }
    }

    /**
     * 租户边界（R10）：sys_user 是全局表（登录需跨租户按用户名寻址），租户拦截器不覆盖，
     * 用户管理必须在服务层自守——平台租户(0)操作者管理全部租户，其余操作者仅限本租户。
     * 跨租户一律按"用户不存在"应答，避免账号存在性泄露。
     */
    private void assertTenantScope(SysUser target) {
        Long tenantId = com.openforge.common.tenant.TenantContext.getTenantId();
        if (tenantId != null && tenantId != 0L && !tenantId.equals(target.getTenantId())) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "用户不存在");
        }
    }

    // ===== D2 创建 =====

    @Transactional
    public SysUser create(CreateUserRequest request, Long operatorId) {
        Long existing = userMapper.selectCount(
                new LambdaQueryWrapper<SysUser>().eq(SysUser::getUsername, request.getUsername()));
        if (existing != null && existing > 0) {
            throw new BizException(ErrorCode.USERNAME_ALREADY_EXISTS);
        }
        validatePasswordStrength(request.getPassword());
        validateEmailFormat(request.getEmail());

        SysUser user = new SysUser();
        user.setUsername(request.getUsername());
        user.setPasswordHash(passwordEncoder.encode(request.getPassword()));
        user.setDisplayName(request.getDisplayName() == null ? request.getUsername() : request.getDisplayName());
        user.setEmail(request.getEmail());
        user.setOrgId(request.getOrgId());
        user.setStatus("ACTIVE");
        user.setUserType("NORMAL");
        user.setPasswordUpdatedAt(LocalDateTime.now());
        user.setFirstLoginChange(1); // 创建的账号首登强制改密（方案 D2/E6）
        user.setFailedLoginCount(0);
        user.setTenantId(com.openforge.common.tenant.TenantContext.getTenantId());
        user.setDeleted(0);
        try {
            userMapper.insert(user);
        } catch (org.springframework.dao.DuplicateKeyException e) {
            // 并发创建撞名，或用户名仍被已软删账号占用（username 唯一索引不区分 deleted）——
            // 此前落全局兜底的"数据不合法"，2026-11-29 子代理审查实锤后改为明确提示
            throw new BizException(ErrorCode.USERNAME_ALREADY_EXISTS,
                    "用户名已存在（可能仍被已删除的账号占用），请更换");
        }

        if (request.getRoleIds() != null && !request.getRoleIds().isEmpty()) {
            rbacService.assignRoles(user.getId(), operatorId, request.getRoleIds());
        }
        securityLogService.audit(operatorId, "USER_CREATE", "USER",
                String.valueOf(user.getId()), "创建用户 " + user.getUsername());
        log.info("user created: {} by operator {}", user.getUsername(), operatorId);
        return user;
    }

    /** 用户轻量选项（v1.23 审批委托选人）：仅 id/账号/显示名，登录即可访问，不暴露管理字段。 */
    public List<UserOption> options() {
        LambdaQueryWrapper<SysUser> wrapper = new LambdaQueryWrapper<SysUser>()
                .eq(SysUser::getStatus, "ACTIVE")
                .orderByAsc(SysUser::getId);
        // 租户边界（R10）：平台租户(0)可见全部，其余租户仅见本租户账号
        Long tenantId = com.openforge.common.tenant.TenantContext.getTenantId();
        if (tenantId != null && tenantId != 0L) {
            wrapper.eq(SysUser::getTenantId, tenantId);
        }
        wrapper.select(SysUser::getId, SysUser::getUsername, SysUser::getDisplayName);
        return userMapper.selectList(wrapper).stream()
                .map(u -> new UserOption(u.getId(), u.getUsername(), u.getDisplayName()))
                .toList();
    }

    public record UserOption(Long id, String username, String displayName) {
    }

    // ===== D1 列表 / D10 详情 =====

    public PageResponse<SysUser> page(long page, long pageSize, String username, Long roleId, String status) {
        LambdaQueryWrapper<SysUser> wrapper = new LambdaQueryWrapper<SysUser>().orderByDesc(SysUser::getId);
        // 租户边界（R10）：平台租户(0)可见全部，其余租户仅见本租户账号
        Long tenantId = com.openforge.common.tenant.TenantContext.getTenantId();
        if (tenantId != null && tenantId != 0L) {
            wrapper.eq(SysUser::getTenantId, tenantId);
        }
        if (username != null && !username.isBlank()) {
            // 关键字里的 % 与 _ 按字面匹配
            wrapper.like(SysUser::getUsername, LikeEscape.escape(username.trim()));
        }
        if (status != null && !status.isBlank()) {
            wrapper.eq(SysUser::getStatus, status);
        }
        if (roleId != null) {
            List<Long> userIds = userRoleMapper.selectList(
                            new LambdaQueryWrapper<SysUserRole>().eq(SysUserRole::getRoleId, roleId))
                    .stream().map(SysUserRole::getUserId).toList();
            if (userIds.isEmpty()) {
                return new PageResponse<>(List.of(), 0, page, pageSize);
            }
            wrapper.in(SysUser::getId, userIds);
        }
        Page<SysUser> result = userMapper.selectPage(Page.of(page, Math.min(pageSize, 200)), wrapper);
        return new PageResponse<>(result.getRecords(), result.getTotal(), result.getCurrent(), result.getSize());
    }

    public SysUser require(Long id) {
        SysUser user = userMapper.selectById(id);
        if (user == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "用户不存在");
        }
        assertTenantScope(user);
        return user;
    }

    // ===== D3 编辑 =====

    /** 邮箱格式校验（邮箱改造 2026-11）：null/空串放行（空=未填写/清空），非空必须合法且 ≤128 字符（与 @Size 对齐）。 */
    static final java.util.regex.Pattern EMAIL_PATTERN =
            java.util.regex.Pattern.compile("^[A-Za-z0-9._%+\\-]+@[A-Za-z0-9.\\-]+\\.[A-Za-z]{2,}$");

    static void validateEmailFormat(String email) {
        if (email == null || email.isBlank()) {
            return;
        }
        if (email.length() > 128 || !EMAIL_PATTERN.matcher(email).matches()) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "邮箱格式不正确");
        }
    }

    @Transactional
    public SysUser update(Long id, Long operatorId, String displayName, String email, Long orgId) {
        SysUser target = require(id);
        assertCanOperate(operatorId, target, true);
        validateEmailFormat(email);
        if (displayName != null && !displayName.isBlank()) {
            target.setDisplayName(displayName);
        }
        if (email != null) {
            target.setEmail(email);
        }
        if (orgId != null) {
            target.setOrgId(orgId);
        }
        // 定点更新（2026-11-28 复核顺带发现：整行回写会用读取时快照覆盖并发的密码/计数变更）
        userMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<SysUser>()
                .eq(SysUser::getId, target.getId())
                .set(displayName != null && !displayName.isBlank(), SysUser::getDisplayName, displayName)
                .set(email != null, SysUser::getEmail, email)
                .set(orgId != null, SysUser::getOrgId, orgId));
        return target;
    }

    // ===== 联系邮箱自助维护（邮箱改造 2026-11）：每个用户可自行设置自己的邮箱 =====

    @Transactional
    public void updateMyEmail(Long userId, String email) {
        SysUser user = require(userId);
        if (email == null || email.isBlank()) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "邮箱不能为空");
        }
        validateEmailFormat(email);
        user.setEmail(email.trim());
        userMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<SysUser>()
                .eq(SysUser::getId, userId)
                .set(SysUser::getEmail, email.trim()));
        securityLogService.audit(userId, "EMAIL_CHANGE", "USER",
                String.valueOf(userId), "用户 " + user.getUsername() + " 更新了自己的联系邮箱");
    }

    // ===== D4 启停用（2026-12-20 起带审批交接） =====

    /** 不指定交接人的启停：停用不建交接（委托规则照常失效；名下的审批之后可在用户列表里对该用户「指定交接人」）；启用先撤销交接关系。 */
    public SysUser changeStatus(Long id, Long operatorId, boolean enable) {
        return changeStatus(id, operatorId, enable, null);
    }

    /**
     * 启停用。不带事务：启用要先撤销交接关系、停用要（可选）把名下的审批交给交接人，都是调流程服务的 HTTP，
     * 按约定放在事务之外；状态与审计落库那一小段自己开事务。
     * - 停用：先让他发出的委托规则失效（用户 2026-12-20 定：停用即失效，不管有没有交接人；失效不了就不停用），
     *   再落停用；指定了交接人的，停用之后交接，交接没做成如实报错——人已经停了，可在用户列表里对该用户重试。
     * - 启用：先撤销交接关系，撤不掉就不启用（否则启用之后他的审批还会派给交接人）；已转出去的待办不收回。
     */
    public SysUser changeStatus(Long id, Long operatorId, boolean enable, Long handoverUserId) {
        SysUser target = require(id);
        assertCanChangeStatus(id, operatorId, target);
        if (enable) {
            handovers.revokeBeforeEnable(id, target.getTenantId());
        } else {
            if (handoverUserId != null) {
                assertUsableHandoverTarget(target, handoverUserId);
            }
            // 停用即令他发出的委托规则失效：放在停用之前，失效不了就不停用（指定了交接人的，交接时会再失效一遍，幂等）
            handovers.expireDelegations(id, target.getTenantId());
        }
        transactionTemplate.executeWithoutResult(status -> doChangeStatus(id, operatorId, enable, target));
        if (!enable && handoverUserId != null) {
            try {
                handovers.handover(id, handoverUserId, operatorId, "停用时指定交接人", target.getTenantId());
            } catch (BizException e) {
                throw new BizException(ErrorCode.HANDOVER_INCOMPLETE, "用户已停用，但交接没有完成：" + e.getMessage()
                        + "；可在用户列表里对该用户「指定交接人」重试");
            }
        }
        return target;
    }

    private void assertCanChangeStatus(Long id, Long operatorId, SysUser target) {
        if ("SUPER".equals(target.getUserType())) {
            throw new BizException(ErrorCode.FORBIDDEN, "固定管理员账号不可停用");
        }
        if (id.equals(operatorId)) {
            throw new BizException(ErrorCode.FORBIDDEN, "不能停用自己的账号");
        }
    }

    /** 状态与审计落库（原来 changeStatus 的方法体），调用方负责事务。 */
    private void doChangeStatus(Long id, Long operatorId, boolean enable, SysUser target) {
        target.setStatus(enable ? "ACTIVE" : "DISABLED");
        userMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<SysUser>()
                .eq(SysUser::getId, id)
                .set(SysUser::getStatus, target.getStatus()));
        securityLogService.audit(operatorId, enable ? "USER_ENABLE" : "USER_DISABLE", "USER",
                String.valueOf(id), (enable ? "启用" : "停用") + "用户 " + target.getUsername());
    }

    // ===== 审批交接（2026-12-20，用户定）：给已停用的用户指定 / 更换交接人 =====

    public record HandoverSummary(int transferredTasks, long runningInstances) {
    }

    /** 停用 / 指定交接人弹窗的提示用：他名下没办完的事与现任交接人。 */
    public record HandoverPending(long openTasks, long runningInstances, Long handoverTo, String handoverName) {
    }

    /**
     * 给已停用的用户指定 / 更换交接人：名下未办理的待办改派、在途流程之后走到他这一步时任务派给交接人、
     * 他的委托规则失效。在用的用户不走这里（停用时指定）。
     */
    public HandoverSummary handover(Long fromUserId, Long toUserId, Long operatorId) {
        if (toUserId == null) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "请选择交接人");
        }
        SysUser from = require(fromUserId);
        if (!"DISABLED".equals(from.getStatus())) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "该用户没有停用，无需交接（停用时可直接指定交接人）");
        }
        SysUser to = assertUsableHandoverTarget(from, toUserId);
        WorkflowHandoverClient.Result result = handovers.handover(fromUserId, toUserId, operatorId, "指定交接人",
                from.getTenantId());
        int transferred = result == null ? 0 : result.transferredTasks();
        securityLogService.audit(operatorId, "USER_HANDOVER", "USER", String.valueOf(fromUserId),
                "指定交接人：" + from.getUsername() + " 的审批交给 " + to.getUsername()
                        + "（改派待办 " + transferred + " 个）");
        log.info("handover: user {} -> {} by operator {}, transferred {}", fromUserId, toUserId, operatorId, transferred);
        return new HandoverSummary(transferred, result == null ? 0 : result.runningInstances());
    }

    public HandoverPending handoverPending(Long id) {
        SysUser user = require(id);
        WorkflowHandoverClient.Pending pending = handovers.pending(id, user.getTenantId());
        Long handoverTo = pending == null ? null : pending.handoverTo();
        String handoverName = null;
        if (handoverTo != null) {
            SysUser current = userMapper.selectById(handoverTo);
            handoverName = current == null ? null
                    : (current.getDisplayName() == null || current.getDisplayName().isBlank()
                            ? current.getUsername() : current.getDisplayName());
        }
        return new HandoverPending(pending == null ? 0 : pending.openTasks(),
                pending == null ? 0 : pending.runningInstances(), handoverTo, handoverName);
    }

    /**
     * 交接人必须是与被交接人同租户、在用的账号，且不能是本人；所在租户也须在用（与登录口径一致，平台租户不校验）。
     * 在 auth 这边就拦下：等到流程侧按目录再查时才被拒，人已经停了。同租户——实例按租户隔离，
     * 别的租户的人接了手也打不开那一单。不存在 / 超出操作者可见范围一律按「用户不存在」应答。
     */
    private SysUser assertUsableHandoverTarget(SysUser from, Long handoverUserId) {
        if (handoverUserId.equals(from.getId())) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "交接人不能是本人");
        }
        SysUser handover = require(handoverUserId);
        if (!java.util.Objects.equals(handover.getTenantId(), from.getTenantId())) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "交接人必须是同一租户的账号");
        }
        if (!"ACTIVE".equals(handover.getStatus())) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "交接人账号已停用，不能作为交接人");
        }
        if (handover.getTenantId() != null && handover.getTenantId() != 0L) {
            com.openforge.auth.entity.SysTenant tenant = tenantMapper.selectById(handover.getTenantId());
            if (tenant == null || !Integer.valueOf(1).equals(tenant.getEnabled())) {
                throw new BizException(ErrorCode.INVALID_ARGUMENT, "交接人所属租户已停用，不能作为交接人");
            }
        }
        return handover;
    }

    // ===== D5 重置密码 =====

    @Transactional
    public String resetPassword(Long id, Long operatorId, String newPassword) {
        SysUser target = require(id);
        assertCanOperate(operatorId, target, true);
        validatePasswordStrength(newPassword);
        assertNotRecentPassword(id, newPassword, target.getPasswordHash());
        recordPasswordHistory(id, newPassword);
        target.setPasswordHash(passwordEncoder.encode(newPassword));
        target.setPasswordUpdatedAt(LocalDateTime.now());
        target.setFirstLoginChange(1); // 重置后下次登录强制改密（方案 E6）
        target.setFailedLoginCount(0);
        target.setLockedUntil(null);
        // 定点更新（同上：防整行回写覆盖并发变更）
        userMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<SysUser>()
                .eq(SysUser::getId, id)
                .set(SysUser::getPasswordHash, target.getPasswordHash())
                .set(SysUser::getPasswordUpdatedAt, target.getPasswordUpdatedAt())
                .set(SysUser::getFirstLoginChange, 1)
                .set(SysUser::getFailedLoginCount, 0)
                .set(SysUser::getLockedUntil, null));
        securityLogService.audit(operatorId, "USER_RESET_PASSWORD", "USER",
                String.valueOf(id), "重置用户 " + target.getUsername() + " 的密码");
        log.info("password reset by operator {} for user {}", operatorId, target.getUsername());
        return newPassword;
    }

    // ===== D6 删除 =====

    /**
     * 删除用户。不带事务：删之前先让他发出的委托规则失效（与停用同理，用户 2026-12-20 定），那是调流程服务的 HTTP；
     * 失效不了就不删。名下有未办结的审批不拦——界面上提醒，确认后照删（用户定）。
     */
    public void delete(Long id, Long operatorId) {
        SysUser target = require(id);
        if ("SUPER".equals(target.getUserType())) {
            throw new BizException(ErrorCode.FORBIDDEN, "固定管理员账号不可删除");
        }
        if (id.equals(operatorId)) {
            throw new BizException(ErrorCode.FORBIDDEN, "不能删除自己的账号");
        }
        handovers.expireDelegations(id, target.getTenantId());
        transactionTemplate.executeWithoutResult(status -> doDelete(id, operatorId, target));
    }

    /** 角色绑定与用户行删除 + 审计（原来 delete 的方法体），调用方负责事务。 */
    private void doDelete(Long id, Long operatorId, SysUser target) {
        userRoleMapper.delete(new LambdaQueryWrapper<SysUserRole>().eq(SysUserRole::getUserId, id));
        userMapper.deleteById(id);
        securityLogService.audit(operatorId, "USER_DELETE", "USER",
                String.valueOf(id), "删除用户 " + target.getUsername());
        log.info("user deleted: {} by operator {}", target.getUsername(), operatorId);
    }

    // ===== E5 修改自己的密码 =====

    @Transactional
    public void changeMyPassword(Long userId, String oldPassword, String newPassword) {
        SysUser user = require(userId);
        if (oldPassword == null || oldPassword.isBlank()) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "原密码不能为空");
        }
        if (!passwordEncoder.matches(oldPassword, user.getPasswordHash())) {
            throw new BizException(ErrorCode.BAD_CREDENTIALS, "原密码不正确");
        }
        validatePasswordStrength(newPassword);
        assertNotRecentPassword(userId, newPassword, user.getPasswordHash());
        recordPasswordHistory(userId, newPassword);
        user.setPasswordHash(passwordEncoder.encode(newPassword));
        user.setPasswordUpdatedAt(LocalDateTime.now());
        user.setFirstLoginChange(0); // 完成改密，解除强制状态
        user.setFailedLoginCount(0);
        user.setLockedUntil(null);
        // 定点更新（同上）
        userMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<SysUser>()
                .eq(SysUser::getId, userId)
                .set(SysUser::getPasswordHash, user.getPasswordHash())
                .set(SysUser::getPasswordUpdatedAt, user.getPasswordUpdatedAt())
                .set(SysUser::getFirstLoginChange, 0)
                .set(SysUser::getFailedLoginCount, 0)
                .set(SysUser::getLockedUntil, null));
        securityLogService.audit(userId, "PASSWORD_CHANGE", "USER",
                String.valueOf(userId), "用户 " + user.getUsername() + " 修改了自己的密码");
        log.info("password changed by user {}", user.getUsername());
    }

    /**
     * 批量启停（方案 D9）：逐个走保护矩阵，任一被拒整体不变（状态与审计在一个事务里）。
     * 启用同样先撤销交接关系（HTTP，事务外）：先过完保护矩阵再逐个撤销，免得撤到一半才被拒。
     */
    public java.util.List<String> changeStatusBatch(java.util.List<Long> ids, Long operatorId, boolean enable) {
        java.util.List<SysUser> targets = new java.util.ArrayList<>();
        for (Long id : ids) {
            SysUser target = require(id);
            if ("SUPER".equals(target.getUserType())) {
                throw new BizException(ErrorCode.FORBIDDEN, "固定管理员账号不可停用: " + target.getUsername());
            }
            if (id.equals(operatorId)) {
                throw new BizException(ErrorCode.FORBIDDEN, "不能停用自己的账号: " + target.getUsername());
            }
            targets.add(target);
        }
        if (!enable) {
            // 批量停用同样先让每个人发出的委托规则失效；有一个人失效不了，整批不执行（此时谁的状态都还没动），
            // 但排在他前面的人规则已经失效了——提示里点名
            java.util.List<String> expired = new java.util.ArrayList<>();
            try {
                for (SysUser target : targets) {
                    handovers.expireDelegations(target.getId(), target.getTenantId());
                    expired.add(target.getUsername());
                }
            } catch (RuntimeException e) {
                if (expired.isEmpty()) {
                    throw e;
                }
                String reason = e.getMessage() == null ? "批量停用没有执行" : e.getMessage();
                throw new BizException(ErrorCode.INTERNAL_ERROR, reason + "；批量停用没有执行（谁的状态都还没动），"
                        + "但以下用户发出的委托规则已经失效，重新停用会一并完成，不再停用的话他们的委托不会自动恢复："
                        + String.join("、", expired));
            }
        }
        java.util.List<String> revoked = new java.util.ArrayList<>();
        if (enable) {
            for (SysUser target : targets) {
                try {
                    if (handovers.revokeBeforeEnable(target.getId(), target.getTenantId())) {
                        revoked.add(target.getUsername());
                    }
                } catch (RuntimeException e) {
                    throw batchInterrupted(revoked, e);
                }
            }
        }
        try {
            return transactionTemplate.execute(status -> doChangeStatusBatch(targets, operatorId, enable));
        } catch (RuntimeException e) {
            throw batchInterrupted(revoked, e);
        }
    }

    /** 批量启用走到一半失败：已经撤了交接关系的人还停着，他们的在途流程此刻没人接——提示里点名，让操作者接着处理。 */
    private RuntimeException batchInterrupted(java.util.List<String> revoked, RuntimeException e) {
        if (revoked.isEmpty()) {
            return e;
        }
        String reason = e instanceof BizException ? e.getMessage() : String.valueOf(e.getMessage());
        return new BizException(ErrorCode.INTERNAL_ERROR, (reason == null ? "批量启用没有完成" : reason)
                + "；以下用户的交接关系已撤销、但仍处于停用状态，请重新启用或对他们「指定交接人」："
                + String.join("、", revoked));
    }

    private java.util.List<String> doChangeStatusBatch(java.util.List<SysUser> targets, Long operatorId,
                                                       boolean enable) {
        java.util.List<String> changed = new java.util.ArrayList<>();
        for (SysUser target : targets) {
            Long id = target.getId();
            target.setStatus(enable ? "ACTIVE" : "DISABLED");
            userMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<SysUser>()
                    .eq(SysUser::getId, id)
                    .set(SysUser::getStatus, target.getStatus()));
            changed.add(target.getUsername());
            securityLogService.audit(operatorId, enable ? "USER_ENABLE" : "USER_DISABLE", "USER",
                    String.valueOf(id), "批量" + (enable ? "启用" : "停用") + "用户 " + target.getUsername());
        }
        return changed;
    }

    /** 密码历史（方案 E8）：新密码不得与当前密码及最近 3 次历史重复。 */
    private void assertNotRecentPassword(Long userId, String newPassword, String currentHash) {
        if (currentHash != null && passwordEncoder.matches(newPassword, currentHash)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "新密码与当前密码相同，请更换");
        }
        var recent = passwordHistoryMapper.selectList(
                new LambdaQueryWrapper<com.openforge.auth.entity.SysPasswordHistory>()
                        .eq(com.openforge.auth.entity.SysPasswordHistory::getUserId, userId)
                        .orderByDesc(com.openforge.auth.entity.SysPasswordHistory::getId)
                        .last("LIMIT 3"));
        boolean reused = recent.stream().anyMatch(
                h -> passwordEncoder.matches(newPassword, h.getPasswordHash()));
        if (reused) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "新密码与最近使用的密码重复，请更换");
        }
    }

    private void recordPasswordHistory(Long userId, String rawPassword) {
        com.openforge.auth.entity.SysPasswordHistory h = new com.openforge.auth.entity.SysPasswordHistory();
        h.setUserId(userId);
        h.setPasswordHash(passwordEncoder.encode(rawPassword));
        passwordHistoryMapper.insert(h);
    }

    /** 密码强度（方案 E7 最小集）：≥8 位且同时包含字母与数字。 */
    static void validatePasswordStrength(String password) {
        if (password == null || password.length() < 8
                || !password.matches(".*[A-Za-z].*") || !password.matches(".*\\d.*")) {
            throw new BizException(ErrorCode.WEAK_PASSWORD);
        }
    }
}
