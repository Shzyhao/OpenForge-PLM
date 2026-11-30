package com.openforge.gateway.security;

import io.jsonwebtoken.Jwts;
import io.jsonwebtoken.security.Keys;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.cloud.gateway.filter.GatewayFilterChain;
import org.springframework.http.HttpStatus;
import org.springframework.mock.http.server.reactive.MockServerHttpRequest;
import org.springframework.mock.web.server.MockServerWebExchange;
import org.springframework.web.server.ServerWebExchange;
import reactor.core.publisher.Mono;

import javax.crypto.SecretKey;
import java.nio.charset.StandardCharsets;
import java.util.Date;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class AuthGlobalFilterTest {

    private static final String SECRET = "gateway-test-secret-key-32-bytes-abc";
    private static final String WHITELIST_CSV = "/api/v1/auth/login,/actuator/**";

    private SecretKey key;
    private GatewayFilterChain chain;
    private AuthGlobalFilter filter;

    @BeforeEach
    void setUp() {
        key = Keys.hmacShaKeyFor(SECRET.getBytes(StandardCharsets.UTF_8));
        filter = new AuthGlobalFilter(new JwtVerifier(SECRET), WHITELIST_CSV);
        chain = mock(GatewayFilterChain.class);
        when(chain.filter(any())).thenReturn(Mono.empty());
    }

    private String token(long uid, String username) {
        return Jwts.builder()
                .subject(username)
                .claim("uid", uid)
                .claim("displayName", "张三")
                .issuedAt(new Date())
                .expiration(new Date(System.currentTimeMillis() + 60_000))
                .signWith(key)
                .compact();
    }

    @Test
    @DisplayName("白名单路径直接放行，不做 Token 校验")
    void whitelistShouldPassThrough() {
        MockServerWebExchange exchange = MockServerWebExchange.from(
                MockServerHttpRequest.post("/api/v1/auth/login").build());

        filter.filter(exchange, chain).block();

        verify(chain).filter(any());
        assertThat(exchange.getResponse().getStatusCode()).isNotEqualTo(HttpStatus.UNAUTHORIZED);
    }

    @Test
    @DisplayName("无 Authorization 头：返回 401 且不进入下游")
    void missingTokenShouldReturn401() {
        MockServerWebExchange exchange = MockServerWebExchange.from(
                MockServerHttpRequest.get("/api/v1/users/me").build());

        filter.filter(exchange, chain).block();

        verify(chain, never()).filter(any());
        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
    }

    @Test
    @DisplayName("无效 Token：返回 401")
    void invalidTokenShouldReturn401() {
        MockServerWebExchange exchange = MockServerWebExchange.from(
                MockServerHttpRequest.get("/api/v1/users/me")
                        .header("Authorization", "Bearer invalid.token.value")
                        .build());

        filter.filter(exchange, chain).block();

        verify(chain, never()).filter(any());
        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
    }

    @Test
    @DisplayName("有效 Token：清除外部伪造头并注入网关信任头")
    void validTokenShouldInjectTrustedHeadersAndStripSpoofed() {
        MockServerWebExchange exchange = MockServerWebExchange.from(
                MockServerHttpRequest.get("/api/v1/users/me")
                        .header("Authorization", "Bearer " + token(42L, "zhangsan"))
                        // 外部伪造的信任头，必须被清除
                        .header(AuthGlobalFilter.HEADER_USER_ID, "999")
                        .header(AuthGlobalFilter.HEADER_USERNAME, "attacker")
                        .build());

        filter.filter(exchange, chain).block();

        ArgumentCaptor<ServerWebExchange> captor = ArgumentCaptor.forClass(ServerWebExchange.class);
        verify(chain).filter(captor.capture());
        ServerWebExchange forwarded = captor.getValue();
        assertThat(forwarded.getRequest().getHeaders().getFirst(AuthGlobalFilter.HEADER_USER_ID)).isEqualTo("42");
        assertThat(forwarded.getRequest().getHeaders().getFirst(AuthGlobalFilter.HEADER_USERNAME)).isEqualTo("zhangsan");
        assertThat(forwarded.getRequest().getHeaders().getFirst(AuthGlobalFilter.HEADER_DISPLAY_NAME)).isEqualTo("张三");
        // 伪造值不得残留（同名头被整体移除后重设，只保留网关注入的值）
        assertThat(forwarded.getRequest().getHeaders().get(AuthGlobalFilter.HEADER_USER_ID)).hasSize(1);
    }

    // ===== 账号可用性校验（2026-11-29 五域审查 P1：停用/改密后的旧 JWT 此前在 TTL 内仍可用） =====

    private static UserAccessClient accessClientReturning(UserAccessClient.AccountAccessView view) {
        return new UserAccessClient("http://localhost:1", "test-internal-token", 60) {
            @Override
            Mono<UserAccessClient.AccountAccessView> requestAuth(Long userId) {
                return Mono.just(view);
            }
        };
    }

    private MockServerWebExchange authenticated(long uid) {
        return MockServerWebExchange.from(
                MockServerHttpRequest.get("/api/v1/notifications")
                        .header("Authorization", "Bearer " + token(uid, "user-" + uid))
                        .build());
    }

    private void assertRejected401(MockServerWebExchange exchange) {
        verify(chain, never()).filter(any());
        assertThat(exchange.getResponse().getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(exchange.getResponse().getBodyAsString().block()).contains("\"code\":2001");
    }

    @Test
    @DisplayName("在用账号：验签 + 账号校验通过后放行并注入信任头")
    void activeAccountShouldPass() {
        AuthGlobalFilter checking = new AuthGlobalFilter(new JwtVerifier(SECRET), WHITELIST_CSV,
                accessClientReturning(new UserAccessClient.AccountAccessView(42L, true, null, "NORMAL", null)));
        MockServerWebExchange exchange = authenticated(42L);

        checking.filter(exchange, chain).block();

        ArgumentCaptor<ServerWebExchange> captor = ArgumentCaptor.forClass(ServerWebExchange.class);
        verify(chain).filter(captor.capture());
        assertThat(captor.getValue().getRequest().getHeaders().getFirst(AuthGlobalFilter.HEADER_USER_ID)).isEqualTo("42");
    }

    @Test
    @DisplayName("账号已停用：验签通过仍返回 401（2001），不进入下游")
    void disabledAccountShouldBeRejected() {
        AuthGlobalFilter checking = new AuthGlobalFilter(new JwtVerifier(SECRET), WHITELIST_CSV,
                accessClientReturning(new UserAccessClient.AccountAccessView(42L, false, 2003, null, null)));
        MockServerWebExchange exchange = authenticated(42L);

        checking.filter(exchange, chain).block();

        assertRejected401(exchange);
        assertThat(exchange.getResponse().getBodyAsString().block()).contains("账号已停用");
    }

    @Test
    @DisplayName("所属租户已停用：返回 401，不进入下游")
    void disabledTenantShouldBeRejected() {
        AuthGlobalFilter checking = new AuthGlobalFilter(new JwtVerifier(SECRET), WHITELIST_CSV,
                accessClientReturning(new UserAccessClient.AccountAccessView(42L, false, 2007, null, null)));
        MockServerWebExchange exchange = authenticated(42L);

        checking.filter(exchange, chain).block();

        assertRejected401(exchange);
    }

    @Test
    @DisplayName("签发早于改密时刻的旧令牌：返回 401 提示重新登录")
    void tokenIssuedBeforePasswordChangeShouldBeRejected() {
        // 令牌刚签发（now），改密时刻在其后 1 分钟 → 该令牌已吊销
        AuthGlobalFilter checking = new AuthGlobalFilter(new JwtVerifier(SECRET), WHITELIST_CSV,
                accessClientReturning(new UserAccessClient.AccountAccessView(
                        42L, true, null, "NORMAL", System.currentTimeMillis() + 60_000)));
        MockServerWebExchange exchange = authenticated(42L);

        checking.filter(exchange, chain).block();

        assertRejected401(exchange);
        assertThat(exchange.getResponse().getBodyAsString().block()).contains("密码已变更");
    }

    @Test
    @DisplayName("账号校验关闭（TTL=0）：退回纯验签行为，放行")
    void accountCheckDisabledFallsBackToSignatureOnly() {
        // TTL=0：客户端自身判定为关闭（恒放行，不回源）
        AuthGlobalFilter checking = new AuthGlobalFilter(new JwtVerifier(SECRET), WHITELIST_CSV,
                new UserAccessClient("http://localhost:1", "test-internal-token", 0));

        checking.filter(authenticated(42L), chain).block();

        verify(chain).filter(any());
    }
}
