package com.openforge.security;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * 审批人目录客户端：令牌与请求体如实带出、应答原样返回；auth 不可达 / 应答异常一律 fail-closed
 * （部署前校验宁可失败，不能把没校验过的审批人放进去）。
 */
class PrincipalQueryClientTest {

    private HttpServer server;
    private String baseUrl;
    private final AtomicInteger responseStatus = new AtomicInteger(200);
    private final AtomicReference<String> responseBody = new AtomicReference<>();
    private final AtomicReference<String> capturedToken = new AtomicReference<>();
    private final AtomicReference<String> capturedPath = new AtomicReference<>();
    private final AtomicReference<String> capturedBody = new AtomicReference<>();
    private final AtomicReference<String> capturedTenant = new AtomicReference<>();
    private final ObjectMapper objectMapper = new ObjectMapper();

    @BeforeEach
    void startServer() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", (HttpExchange exchange) -> {
            capturedToken.set(exchange.getRequestHeaders().getFirst("X-Internal-Token"));
            capturedPath.set(exchange.getRequestURI().getPath());
            capturedBody.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            capturedTenant.set(exchange.getRequestHeaders().getFirst("X-User-Tenant"));
            byte[] bytes = String.valueOf(responseBody.get()).getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(responseStatus.get(), bytes.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(bytes);
            }
        });
        server.start();
        baseUrl = "http://127.0.0.1:" + server.getAddress().getPort();
    }

    @AfterEach
    void stopServer() {
        server.stop(0);
    }

    private PrincipalQueryClient client(String baseUrl) {
        OpenForgeSecurityProperties properties = new OpenForgeSecurityProperties();
        properties.setAuthBaseUrl(baseUrl);
        properties.setInternalToken("tok-unit");
        return new PrincipalQueryClient(properties);
    }

    @Test
    @DisplayName("成功：带内部令牌 POST 清单，应答的解析结果原样返回")
    void resolveSendsTokenAndReturnsPayload() throws Exception {
        responseBody.set("{\"code\":0,\"data\":{\"roles\":[{\"roleCode\":\"ADMINS\",\"enabled\":false}],"
                + "\"users\":[{\"userId\":7,\"active\":true,\"disabledCode\":null}]}}");
        PrincipalResolution resolved = client(baseUrl).resolve(List.of("ADMINS", "X"), List.of(7L));

        assertThat(resolved.roles()).containsExactly(new PrincipalResolution.ResolvedRole("ADMINS", false));
        assertThat(resolved.users()).containsExactly(new PrincipalResolution.ResolvedUser(7L, true, null));
        assertThat(capturedToken.get()).isEqualTo("tok-unit");
        assertThat(capturedPath.get()).isEqualTo("/api/v1/internal/principals/resolve");
        JsonNode sent = objectMapper.readTree(capturedBody.get());
        assertThat(sent.get("roleCodes").toString()).isEqualTo("[\"ADMINS\",\"X\"]");
        assertThat(sent.get("userIds").toString()).isEqualTo("[7]");
    }

    @Test
    @DisplayName("透传调用者的租户头：auth 按它收口可见范围；平台调用（租户 0）照带")
    void forwardsCallerTenant() {
        responseBody.set("{\"code\":0,\"data\":{\"roles\":[],\"users\":[]}}");
        PrincipalQueryClient client = client(baseUrl);
        try {
            com.openforge.common.tenant.TenantContext.setTenantId(7L);
            client.resolve(List.of("ADMINS"), List.of(7L));
            assertThat(capturedTenant.get()).isEqualTo("7");
            com.openforge.common.tenant.TenantContext.setTenantId(
                    com.openforge.common.tenant.TenantContext.DEFAULT_TENANT);
            client.resolve(List.of("ADMINS"), List.of(7L));
            assertThat(capturedTenant.get()).isEqualTo("0");
        } finally {
            com.openforge.common.tenant.TenantContext.clear();
        }
    }

    @Test
    @DisplayName("auth 返回 5xx：fail-closed，按权限服务不可用应答")
    void serverErrorFailsClosed() {
        responseStatus.set(500);
        responseBody.set("boom");
        PrincipalQueryClient client = client(baseUrl);
        assertThatThrownBy(() -> client.resolve(List.of("ADMINS"), List.of()))
                .isInstanceOf(BizException.class)
                .satisfies(e -> {
                    assertThat(((BizException) e).getErrorCode()).isEqualTo(ErrorCode.FORBIDDEN);
                    assertThat(((BizException) e).getMessage()).isEqualTo("权限服务暂不可用，请稍后重试");
                });
    }

    @Test
    @DisplayName("auth 连不上（连接被拒）：同样 fail-closed")
    void unreachableAuthFailsClosed() throws IOException {
        // 先起再停：拿到一个此刻确定没人监听的端口
        HttpServer probe = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        int closedPort = probe.getAddress().getPort();
        probe.stop(0);
        PrincipalQueryClient client = client("http://127.0.0.1:" + closedPort);
        assertThatThrownBy(() -> client.resolve(List.of("ADMINS"), List.of()))
                .isInstanceOf(BizException.class)
                .hasMessage("权限服务暂不可用，请稍后重试");
    }

    @Test
    @DisplayName("业务码非 0 或 data 缺失：拒绝，不把残缺应答当成「都不存在」也不放行")
    void badPayloadRejected() {
        responseBody.set("{\"code\":2001,\"message\":\"内部接口令牌无效\"}");
        PrincipalQueryClient client = client(baseUrl);
        assertThatThrownBy(() -> client.resolve(List.of("ADMINS"), List.of()))
                .isInstanceOf(BizException.class)
                .hasMessage("审批人目录查询失败");

        responseBody.set("{\"code\":0,\"data\":null}");
        assertThatThrownBy(() -> client.resolve(List.of("ADMINS"), List.of()))
                .isInstanceOf(BizException.class)
                .hasMessage("审批人目录查询失败");
    }

    @Test
    @DisplayName("auth 按清单上限拒了（200 + 1000）：按参数错误抛出，原因原样带回去")
    void limitExceededReasonPassedThrough() {
        responseBody.set("{\"code\":1000,\"message\":\"个数必须在0和200之间\"}");
        PrincipalQueryClient client = client(baseUrl);
        assertThatThrownBy(() -> client.resolve(List.of("ADMINS"), List.of()))
                .isInstanceOf(BizException.class)
                .satisfies(e -> assertThat(((BizException) e).getErrorCode()).isEqualTo(ErrorCode.INVALID_ARGUMENT))
                .hasMessage("审批人目录查询被拒：个数必须在0和200之间");
    }

    @Test
    @DisplayName("auth 回 401（内部令牌配错）：同样 fail-closed，不当成「审批人都不存在」")
    void unauthorizedFailsClosed() {
        responseStatus.set(401);
        responseBody.set("{\"code\":2001,\"message\":\"内部接口令牌无效\"}");
        PrincipalQueryClient client = client(baseUrl);
        assertThatThrownBy(() -> client.resolve(List.of("ADMINS"), List.of()))
                .isInstanceOf(BizException.class)
                .hasMessage("权限服务暂不可用，请稍后重试");
    }
}
