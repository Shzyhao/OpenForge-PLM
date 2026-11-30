package com.openforge.auth.interceptor;

import com.openforge.auth.service.AccountAccessService;
import com.openforge.auth.service.PermissionService;
import com.openforge.common.annotation.RequirePermission;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import lombok.RequiredArgsConstructor;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.HandlerInterceptor;

import java.nio.charset.StandardCharsets;
import java.util.UUID;

/**
 * @RequirePermission 注解校验拦截器（auth 服务库直查版）。
 * 身份来自网关信任头 X-User-Id。
 * 免检：SUPER 账号（固定 admin，方案 A4）；ADMINS 角色经由"绑定全部权限点"路径通过而非免检。
 * 前置：账号与所属租户必须在用（2026-11-29 五域审查实锤：此前不读 status，停用账号的旧 JWT
 * 在 TTL 内仍可通过权限校验）——与网关请求路径校验、业务服务通用拦截器保持一致口径。
 */
@Component
@RequiredArgsConstructor
public class PermissionInterceptor implements HandlerInterceptor {

    static final String HEADER_USER_ID = "X-User-Id";

    private final AccountAccessService accountAccessService;
    private final PermissionService permissionService;

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler)
            throws Exception {
        if (!(handler instanceof HandlerMethod handlerMethod)) {
            return true;
        }
        RequirePermission anno = handlerMethod.getMethodAnnotation(RequirePermission.class);
        if (anno == null) {
            anno = handlerMethod.getBeanType().getAnnotation(RequirePermission.class);
        }
        if (anno == null) {
            return true; // 无注解不拦截
        }

        String userIdHeader = request.getHeader(HEADER_USER_ID);
        if (userIdHeader == null) {
            return reject(response, 2001, "缺少网关信任头，请经由网关访问");
        }
        Long userId;
        try {
            userId = Long.valueOf(userIdHeader);
        } catch (NumberFormatException e) {
            return reject(response, 2001, "信任头格式非法");
        }

        com.openforge.auth.dto.AccountAccessView access = accountAccessService.accessOf(userId);
        if (!access.active()) {
            return reject(response, 2001, "账号已停用或令牌已失效，请重新登录");
        }
        if ("SUPER".equals(access.userType())) {
            return true; // 固定 admin 账号免检（方案 A4）
        }
        if (permissionService.getPermissionCodesOfUser(userId).contains(anno.value())) {
            return true;
        }
        return reject(response, 2004, "无操作权限: " + anno.value());
    }

    private boolean reject(HttpServletResponse response, int code, String message) throws Exception {
        response.setStatus(code == 2001 ? HttpServletResponse.SC_UNAUTHORIZED : HttpServletResponse.SC_FORBIDDEN);
        response.setContentType(MediaType.APPLICATION_JSON_VALUE);
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        response.getWriter().write(
                "{\"code\":" + code + ",\"message\":\"" + message + "\",\"data\":null,\"traceId\":\""
                        + UUID.randomUUID() + "\"}");
        return false;
    }
}
