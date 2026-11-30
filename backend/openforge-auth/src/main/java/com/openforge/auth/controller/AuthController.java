package com.openforge.auth.controller;

import com.openforge.auth.dto.LoginRequest;
import com.openforge.auth.dto.RegisterRequest;
import com.openforge.auth.dto.TokenResponse;
import com.openforge.auth.dto.UserCreatedResponse;
import com.openforge.auth.service.AuthService;
import com.openforge.common.api.ApiResponse;
import jakarta.validation.Valid;
import lombok.RequiredArgsConstructor;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/auth")
@RequiredArgsConstructor
public class AuthController {

    private final AuthService authService;

    @PostMapping("/register")
    public ApiResponse<UserCreatedResponse> register(@Valid @RequestBody RegisterRequest request) {
        return ApiResponse.ok(authService.register(request));
    }

    @PostMapping("/login")
    public ApiResponse<TokenResponse> login(@Valid @RequestBody LoginRequest request,
                                            jakarta.servlet.http.HttpServletRequest httpRequest) {
        return ApiResponse.ok(authService.login(request,
                resolveClientIp(httpRequest),
                httpRequest.getHeader("User-Agent")));
    }

    /** 登录日志的客户端 IP（sys_login_log.ip 宽 45）。
     *  2026-11-29 子代理审查实锤：原样落库整串 X-Forwarded-For——网关只追加不覆盖，其前段客户端可伪造
     *  （登录日志 IP 不可信），且超长整串落库失败被吞（该条登录日志直接丢失）。
     *  仅取最后一跳（网关追加的对端地址）；直连无该头时回退 remoteAddr；超长截断防落库失败。
     *  网关之前还有反向代理时，最后一跳是代理地址——真实客户端 IP 需部署层透传可信头，不在本层猜测。 */
    static String resolveClientIp(jakarta.servlet.http.HttpServletRequest request) {
        String forwarded = request.getHeader("X-Forwarded-For");
        String ip;
        if (forwarded == null || forwarded.isBlank()) {
            ip = request.getRemoteAddr();
        } else {
            String[] hops = forwarded.split(",");
            ip = hops[hops.length - 1].trim();
        }
        if (ip == null || ip.isBlank() || ip.length() <= LOGIN_LOG_IP_MAX_LENGTH) {
            return ip;
        }
        return ip.substring(0, LOGIN_LOG_IP_MAX_LENGTH);
    }

    private static final int LOGIN_LOG_IP_MAX_LENGTH = 45;
}
