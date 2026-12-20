package com.openforge.auth.controller;

import com.openforge.auth.dto.InternalPermissionView;
import com.openforge.auth.service.NumberRuleService;
import com.openforge.auth.service.PermissionService;
import com.openforge.auth.service.RbacService;
import com.openforge.common.api.ApiResponse;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * 服务间内部接口：仅限内网直连调用（不经网关路由，外部访问默认 404），
 * 并强制校验共享内网令牌 X-Internal-Token（部署层网络隔离 + 令牌双重防护）。
 */
@RestController
@RequestMapping("/api/v1/internal")
public class InternalController {

    private final NumberRuleService numberRuleService;
    private final RbacService rbacService;
    private final PermissionService permissionService;
    private final com.openforge.auth.service.ModuleRegistryService moduleRegistryService;
    private final com.openforge.auth.service.SecurityLogService securityLogService;
    private final com.openforge.auth.service.AccountAccessService accountAccessService;
    private final com.openforge.auth.service.PrincipalResolveService principalResolveService;
    private final jakarta.validation.Validator validator;
    private final String internalToken;

    public InternalController(NumberRuleService numberRuleService,
                              RbacService rbacService,
                              PermissionService permissionService,
                              com.openforge.auth.service.ModuleRegistryService moduleRegistryService,
                              com.openforge.auth.service.SecurityLogService securityLogService,
                              com.openforge.auth.service.AccountAccessService accountAccessService,
                              com.openforge.auth.service.PrincipalResolveService principalResolveService,
                              jakarta.validation.Validator validator,
                              @Value("${openforge.internal.token:openforge-internal-dev-token}") String internalToken) {
        this.numberRuleService = numberRuleService;
        this.rbacService = rbacService;
        this.permissionService = permissionService;
        this.moduleRegistryService = moduleRegistryService;
        this.securityLogService = securityLogService;
        this.accountAccessService = accountAccessService;
        this.principalResolveService = principalResolveService;
        this.validator = validator;
        this.internalToken = internalToken;
    }

    @PostMapping("/numbers/next/{ruleKey}")
    public ApiResponse<String> nextNumber(@PathVariable String ruleKey,
                                          @RequestParam(value = "categoryCode", required = false) String categoryCode,
                                          @RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternal(token);
        return ApiResponse.ok(numberRuleService.nextNumber(ruleKey, java.time.LocalDate.now(), categoryCode));
    }

    @GetMapping("/permissions/{userId}")
    public ApiResponse<InternalPermissionView> permissions(
            @PathVariable Long userId,
            @RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternal(token);
        com.openforge.auth.dto.AccountAccessView access = accountAccessService.accessOf(userId);
        if (!access.active()) {
            // 停用账号/停用租户：不下发任何角色与权限点（含 SUPER 免检资格），消费方按 inactive 拒绝
            return ApiResponse.ok(new InternalPermissionView(
                    userId, "NORMAL", java.util.List.of(), java.util.List.of(), false));
        }
        return ApiResponse.ok(new InternalPermissionView(
                userId,
                access.userType(),
                rbacService.getRoleCodesOfUser(userId),
                permissionService.getPermissionCodesOfUser(userId),
                true));
    }

    /**
     * 账号可用性查询（网关请求路径校验，2026-11-29 五域审查 P1）：停用用户/停用租户后旧 JWT 立即失效，
     * 重置/修改密码后签发早于改密时刻的令牌失效。网关带短 TTL 缓存调用。
     */
    @GetMapping("/users/{userId}/access")
    public ApiResponse<com.openforge.auth.dto.AccountAccessView> accountAccess(
            @PathVariable Long userId,
            @RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternal(token);
        return ApiResponse.ok(accountAccessService.accessOf(userId));
    }

    /**
     * 审批人引用批量解析（流程定义部署前校验、运行期预检共用）：只回存在的角色与用户并带可用性，不出现的即不存在。
     * 租户经调用方透传的 X-User-Tenant 解析，按调用者的可见范围收口（别租户的账号 / 角色与不存在同样不回）。
     */
    @PostMapping("/principals/resolve")
    public ApiResponse<com.openforge.auth.dto.PrincipalsResolved> resolvePrincipals(
            @RequestBody ResolvePrincipalsRequest request,
            @RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternal(token);
        requireValid(request);
        return ApiResponse.ok(principalResolveService.resolve(request.getRoleCodes(), request.getUserIds()));
    }

    /**
     * 跨服务操作审计入口（连接器 MVP R8）：各业务域 manage 操作经内部令牌落 sys_audit_log，
     * 供 /api/v1/security/audit-logs 统一检索。尽力而为语义（与 auth 域内审计一致，失败不阻断业务）。
     */
    @PostMapping("/audit")
    public ApiResponse<Void> audit(
            @RequestBody AuditRequest request,
            @RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternal(token);
        requireValid(request);
        securityLogService.audit(request.getOperatorId(), request.getAction(),
                request.getTargetType(), request.getTargetId(), request.getDetail());
        return ApiResponse.ok(null);
    }

    @lombok.Data
    public static class AuditRequest {
        private Long operatorId;
        @jakarta.validation.constraints.NotBlank
        private String action;
        @jakarta.validation.constraints.NotBlank
        private String targetType;
        private String targetId;
        private String detail;
    }

    /**
     * 幂等创建权限点（F2 发布流水线：发布时自动创建 {objectKey}:view/create/update/delete 四点，
     * 可选绑定角色——如 ADMIN）。重复调用复用既有权限点，不报冲突。
     */
    @PostMapping("/permissions")
    public ApiResponse<java.util.Map<String, Object>> ensurePermission(
            @RequestBody EnsurePermissionRequest request,
            @RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternal(token);
        requireValid(request);
        boolean created = permissionService.ensurePermission(
                request.getPermCode(), request.getPermName(), request.getBindRoleCodes());
        return ApiResponse.ok(java.util.Map.of("created", created));
    }

    @lombok.Data
    public static class ResolvePrincipalsRequest {
        @jakarta.validation.constraints.Size(max = 200)
        private java.util.List<String> roleCodes;
        @jakarta.validation.constraints.Size(max = 1000)
        private java.util.List<Long> userIds;
    }

    @lombok.Data
    public static class EnsurePermissionRequest {
        @jakarta.validation.constraints.NotBlank
        private String permCode;
        @jakarta.validation.constraints.NotBlank
        private String permName;
        private java.util.List<String> bindRoleCodes;
    }

    /**
     * 模块自注册/心跳（A4 设计 3.2）：幂等 upsert，路由白名单与 KERNEL 前缀防劫持在服务层校验。
     */
    @PostMapping("/modules")
    public ApiResponse<java.util.Map<String, Object>> registerModule(
            @RequestBody ModuleRegisterRequest request,
            @RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternal(token);
        requireValid(request);
        com.openforge.auth.entity.SysModule module = moduleRegistryService.register(
                request.getModuleKey(), request.getModuleType(), request.getDisplayName(),
                request.getVersion(), request.getRoutes(), request.getMenu(),
                request.getDependencies(), request.getFlywayTable(), request.getHealthPath(),
                request.getServiceUri(), request.getOwnerRef());
        return ApiResponse.ok(java.util.Map.of("moduleKey", module.getModuleKey(),
                "status", module.getStatus()));
    }

    /** 网关动态路由数据源（A4 设计 3.3）：全量模块的状态/路由/服务地址/心跳。 */
    @GetMapping("/modules")
    public ApiResponse<java.util.List<com.openforge.auth.entity.SysModule>> listModules(
            @RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternal(token);
        return ApiResponse.ok(moduleRegistryService.listAll());
    }

    /** 单模块状态（A4 设计 3.4 ensureAvailable 数据源：调用方前置检查依赖模块可用性）。 */
    @GetMapping("/modules/status/{moduleKey}")
    public ApiResponse<java.util.Map<String, String>> moduleStatus(
            @PathVariable String moduleKey,
            @RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternal(token);
        com.openforge.auth.entity.SysModule module = moduleRegistryService.findByKey(moduleKey);
        return ApiResponse.ok(module == null ? java.util.Map.of("moduleKey", moduleKey, "status", "NOT_FOUND")
                : java.util.Map.of("moduleKey", module.getModuleKey(), "status", module.getStatus()));
    }

    @lombok.Data
    public static class ModuleRegisterRequest {
        @jakarta.validation.constraints.NotBlank
        private String moduleKey;
        @jakarta.validation.constraints.NotBlank
        private String moduleType;
        private String displayName;
        private String version;
        private java.util.List<String> routes;
        private java.util.List<java.util.Map<String, String>> menu;
        private java.util.List<String> dependencies;
        private String flywayTable;
        private String healthPath;
        private String serviceUri;
        private Long ownerRef;   // EXTENSION 型必填：指向 meta_object.id
    }

    private void requireInternal(String token) {
        if (internalToken == null || internalToken.isBlank() || !internalToken.equals(token)) {
            throw new BizException(ErrorCode.UNAUTHORIZED, "内部接口令牌无效");
        }
    }

    /**
     * 请求体约束校验（令牌校验之后）。2026-11-29 五域审查实锤：三个写接口的请求体声明了 @NotBlank
     * 却从未生效。不用参数级 @Valid——它先于方法体执行，"无令牌 + 空请求体"会从 401 变成 1000，
     * 内部端点须保持令牌校验优先。
     */
    private void requireValid(Object request) {
        var violations = validator.validate(request);
        if (!violations.isEmpty()) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, violations.iterator().next().getMessage());
        }
    }
}
