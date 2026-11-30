package com.openforge.gateway.security;

import io.jsonwebtoken.Claims;
import io.jsonwebtoken.JwtException;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.server.reactive.ServerHttpResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ServerWebExchange;
import org.springframework.web.server.WebFilter;
import org.springframework.web.server.WebFilterChain;
import reactor.core.publisher.Mono;

import java.nio.charset.StandardCharsets;

/**
 * actuator 内部状态端点鉴权（2026-11-30 子代理审查实锤：Gateway 的 GlobalFilter 只作用于经路由
 * 转发的请求，/actuator/** 由网关自身端点直接服务、天生绕过认证过滤器——module-routes 的路由/模块
 * 状态此前对任意匿名调用方可读）。WebFilter 位于整个 WebHandler 链最外层，可拦 actuator 请求。
 *
 * 仅拦 module-routes（内部拓扑信息；health 供容器 healthcheck、prometheus 供抓取，保持匿名）。
 * 验签即可（网关内部状态，非业务数据）；经网关的业务路径仍由 AuthGlobalFilter 全量校验。
 */
@Component
@Order(-150)
public class ActuatorEndpointAuthFilter implements WebFilter {

    static final String PROTECTED_PATH = "/actuator/module-routes";
    private static final String BEARER_PREFIX = "Bearer ";

    private final JwtVerifier jwtVerifier;

    public ActuatorEndpointAuthFilter(JwtVerifier jwtVerifier) {
        this.jwtVerifier = jwtVerifier;
    }

    @Override
    public Mono<Void> filter(ServerWebExchange exchange, WebFilterChain chain) {
        if (!PROTECTED_PATH.equals(exchange.getRequest().getPath().value())) {
            return chain.filter(exchange);
        }
        String auth = exchange.getRequest().getHeaders().getFirst("Authorization");
        if (auth != null && auth.startsWith(BEARER_PREFIX)) {
            try {
                Claims claims = jwtVerifier.verify(auth.substring(BEARER_PREFIX.length()));
                if (claims.get("uid", Long.class) != null) {
                    return chain.filter(exchange);
                }
            } catch (JwtException | IllegalArgumentException ignored) {
                // 落到 401
            }
        }
        ServerHttpResponse response = exchange.getResponse();
        response.setStatusCode(HttpStatus.UNAUTHORIZED);
        response.getHeaders().setContentType(MediaType.APPLICATION_JSON);
        byte[] bytes = ("{\"code\":2001,\"message\":\"缺少或无效令牌（module-routes 需登录访问）\","
                + "\"data\":null,\"traceId\":\"" + java.util.UUID.randomUUID() + "\"}")
                .getBytes(StandardCharsets.UTF_8);
        return response.writeWith(Mono.just(response.bufferFactory().wrap(bytes)));
    }
}
