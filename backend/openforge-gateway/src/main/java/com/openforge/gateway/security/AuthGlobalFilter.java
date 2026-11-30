package com.openforge.gateway.security;

import io.jsonwebtoken.Claims;
import io.jsonwebtoken.JwtException;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.cloud.gateway.filter.GatewayFilterChain;
import org.springframework.cloud.gateway.filter.GlobalFilter;
import org.springframework.core.Ordered;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.server.reactive.ServerHttpRequest;
import org.springframework.stereotype.Component;
import org.springframework.util.AntPathMatcher;
import org.springframework.web.server.ServerWebExchange;
import reactor.core.publisher.Mono;

import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * 全局认证过滤器：架构文档 3.2 接入层职责的 M1 实现。
 * - 白名单路径直接放行
 * - 其余请求校验 Bearer Token，失败统一 401（ApiResponse 结构）
 * - 验证通过后校验账号可用性（{@link UserAccessClient}：停用用户/停用租户/改密后旧令牌即时失效）
 * - 注入信任头（X-User-Id/X-Username/X-Display-Name），
 *   并先清除外部传入的同名头，防止伪造绕过（下游服务只信任网关注入的信任头）
 */
@Slf4j
@Component
public class AuthGlobalFilter implements GlobalFilter, Ordered {

    public static final String HEADER_USER_ID = "X-User-Id";
    public static final String HEADER_USERNAME = "X-Username";
    public static final String HEADER_DISPLAY_NAME = "X-Display-Name";
    public static final String HEADER_USER_TENANT = "X-User-Tenant";
    /** 服务间内部令牌头：仅限不经网关的直连调用，网关入口一律剥除（十轮 F2 实纱：认证用户可携默认令牌触达内部端点） */
    public static final String INTERNAL_TOKEN_HEADER = "X-Internal-Token";

    private static final String BEARER_PREFIX = "Bearer ";

    private final JwtVerifier jwtVerifier;
    private final List<String> whitelist;
    private final UserAccessClient userAccessClient;
    private final AntPathMatcher pathMatcher = new AntPathMatcher();

    /** 不带账号校验的构造（纯验签，等价于校验关闭；单测与历史调用方沿用） */
    public AuthGlobalFilter(JwtVerifier jwtVerifier,
                            @org.springframework.beans.factory.annotation.Value(
                                    "${openforge.security.whitelist}") String whitelistCsv) {
        this(jwtVerifier, whitelistCsv, null);
    }

    @Autowired
    public AuthGlobalFilter(JwtVerifier jwtVerifier,
                            @org.springframework.beans.factory.annotation.Value(
                                    "${openforge.security.whitelist}") String whitelistCsv,
                            UserAccessClient userAccessClient) {
        // @Value 占位符不支持 yml 列表绑定，用逗号分隔字符串注入（真实启动冒烟暴露）
        this.jwtVerifier = jwtVerifier;
        this.whitelist = List.of(whitelistCsv.split("\\s*,\\s*"));
        this.userAccessClient = userAccessClient;
    }

    @Override
    public Mono<Void> filter(ServerWebExchange exchange, GatewayFilterChain chain) {
        String path = exchange.getRequest().getPath().value();
        if (whitelist.stream().anyMatch(p -> pathMatcher.match(p, path))) {
            // 白名单路径同样剥除信任头（子代理实锤：直连绕过网关可伪造 X-User-Id 到白名单端点）
            ServerWebExchange whitelisted = exchange.mutate()
                    .request(exchange.getRequest().mutate()
                            .headers(this::stripTrustHeaders)
                            .build())
                    .build();
            return chain.filter(whitelisted);
        }

        String auth = exchange.getRequest().getHeaders().getFirst("Authorization");
        if (auth == null || !auth.startsWith(BEARER_PREFIX)) {
            return unauthorized(exchange, "缺少 Bearer Token");
        }

        Claims claims;
        try {
            claims = jwtVerifier.verify(auth.substring(BEARER_PREFIX.length()));
        } catch (JwtException | IllegalArgumentException e) {
            return unauthorized(exchange, "令牌无效或已过期");
        }

        Long userId = claims.get("uid", Long.class);
        if (userAccessClient == null || !userAccessClient.enabled()) {
            return chain.filter(withTrustedHeaders(exchange, claims));
        }
        // 账号可用性校验先于转发：停用/改密后的旧令牌在此终结，不触达任何业务服务。
        // auth 不可达按 503 应答（非 2001）——前端不清令牌，auth 恢复后无需重新登录
        return userAccessClient.check(userId, claims.getIssuedAt())
                .flatMap(decision -> {
                    if (decision.allowed()) {
                        return chain.filter(withTrustedHeaders(exchange, claims));
                    }
                    return decision.unavailable()
                            ? serviceUnavailable(exchange, decision.reason())
                            : unauthorized(exchange, decision.reason());
                });
    }

    /** 清除外部同名头后注入信任头，防止下游被伪造；内部令牌头一并剥除 */
    private ServerWebExchange withTrustedHeaders(ServerWebExchange exchange, Claims claims) {
        ServerHttpRequest request = exchange.getRequest().mutate()
                .headers(this::stripTrustHeaders)
                .header(HEADER_USER_ID, String.valueOf(claims.get("uid", Long.class)))
                .header(HEADER_USERNAME, claims.getSubject())
                .header(HEADER_DISPLAY_NAME, claims.get("displayName", String.class))
                .header(HEADER_USER_TENANT, String.valueOf(resolveTenant(claims)))
                .build();
        return exchange.mutate().request(request).build();
    }

    /** 剥除全部信任头（认证与白名单路径共用——白名单端点直连伪造 X-User-Id 曾可直达下游）。 */
    private void stripTrustHeaders(org.springframework.http.HttpHeaders headers) {
        headers.remove(HEADER_USER_ID);
        headers.remove(HEADER_USERNAME);
        headers.remove(HEADER_DISPLAY_NAME);
        headers.remove(HEADER_USER_TENANT);
        headers.remove(INTERNAL_TOKEN_HEADER);
    }

    /** 旧令牌（无 tenant 声明）按默认租户 0 处理。 */
    private static long resolveTenant(Claims claims) {
        Long tenant = claims.get("tenant", Long.class);
        return tenant == null ? 0L : tenant;
    }

    private Mono<Void> unauthorized(ServerWebExchange exchange, String reason) {
        return reject(exchange, HttpStatus.UNAUTHORIZED, 2001, reason);
    }

    /** 依赖的 auth 不可达（非令牌失效）：503 + 非 2001 码——前端保留会话，恢复后自动续用。 */
    private Mono<Void> serviceUnavailable(ServerWebExchange exchange, String reason) {
        return reject(exchange, HttpStatus.SERVICE_UNAVAILABLE, 5003, reason);
    }

    private Mono<Void> reject(ServerWebExchange exchange, HttpStatus status, int code, String reason) {
        log.debug("auth rejected: {} path={}", reason, exchange.getRequest().getPath().value());
        exchange.getResponse().setStatusCode(status);
        exchange.getResponse().getHeaders().setContentType(MediaType.APPLICATION_JSON);
        String body = "{\"code\":" + code + ",\"message\":\"" + reason + "\",\"data\":null,\"traceId\":\""
                + java.util.UUID.randomUUID() + "\"}";
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        return exchange.getResponse().writeWith(
                Mono.just(exchange.getResponse().bufferFactory().wrap(bytes)));
    }

    @Override
    public int getOrder() {
        // 优先于路由过滤器执行
        return -100;
    }
}
