package com.openforge.gateway.security;

import io.jsonwebtoken.Jwts;
import io.jsonwebtoken.security.Keys;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.mock.http.server.reactive.MockServerHttpRequest;
import org.springframework.mock.web.server.MockServerWebExchange;
import org.springframework.web.server.WebFilterChain;
import reactor.core.publisher.Mono;

import javax.crypto.SecretKey;
import java.nio.charset.StandardCharsets;
import java.util.Date;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * actuator 内部端点鉴权（2026-11-30 子代理审查实锤：GlobalFilter 只拦路由转发，
 * /actuator/** 由网关自身端点直接服务——module-routes 此前匿名可读路由/模块状态）。
 */
class ActuatorEndpointAuthFilterTest {

    private static final String SECRET = "gateway-test-secret-key-32-bytes-abc";

    private SecretKey key;
    private org.springframework.web.server.WebFilterChain chain;
    private ActuatorEndpointAuthFilter filter;

    @BeforeEach
    void setUp() {
        key = Keys.hmacShaKeyFor(SECRET.getBytes(StandardCharsets.UTF_8));
        filter = new ActuatorEndpointAuthFilter(new JwtVerifier(SECRET));
        chain = mock(org.springframework.web.server.WebFilterChain.class);
        when(chain.filter(any())).thenReturn(Mono.empty());
    }

    private String token() {
        return Jwts.builder()
                .subject("admin")
                .claim("uid", 1L)
                .issuedAt(new Date())
                .expiration(new Date(System.currentTimeMillis() + 60_000))
                .signWith(key)
                .compact();
    }

    @Test
    @DisplayName("module-routes 无令牌：401（2001），不进入端点")
    void moduleRoutesWithoutTokenIsRejected() {        MockServerWebExchange exchange = MockServerWebExchange.from(
                MockServerHttpRequest.get("/actuator/module-routes").build());

        filter.filter(exchange, chain).block();

        verify(chain, never()).filter(any());
        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
    }

    @Test
    @DisplayName("module-routes 有效令牌：放行进入端点")
    void moduleRoutesWithValidTokenPasses() {
        MockServerWebExchange exchange = MockServerWebExchange.from(
                MockServerHttpRequest.get("/actuator/module-routes")
                        .header("Authorization", "Bearer " + token()).build());

        filter.filter(exchange, chain).block();

        verify(chain).filter(any());
        assertThat(exchange.getResponse().getStatusCode()).isNotEqualTo(HttpStatus.UNAUTHORIZED);
    }

    @Test
    @DisplayName("module-routes 篡改令牌：401")
    void moduleRoutesWithTamperedTokenIsRejected() {
        MockServerWebExchange exchange = MockServerWebExchange.from(
                MockServerHttpRequest.get("/actuator/module-routes")
                        .header("Authorization", "Bearer tampered.token.value").build());

        filter.filter(exchange, chain).block();

        verify(chain, never()).filter(any());
        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
    }

    @Test
    @DisplayName("health/prometheus 等其它 actuator 路径不拦截（容器 healthcheck/抓取依赖）")
    void otherActuatorPathsAreNotIntercepted() {
        for (String path : new String[]{"/actuator/health", "/actuator/prometheus", "/actuator/info"}) {
            MockServerWebExchange exchange = MockServerWebExchange.from(
                    MockServerHttpRequest.get(path).build());
            filter.filter(exchange, chain).block();
            verify(chain).filter(any());
            org.mockito.Mockito.clearInvocations(chain);
        }
    }
}
