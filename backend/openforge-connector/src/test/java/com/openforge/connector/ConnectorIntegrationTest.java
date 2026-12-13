package com.openforge.connector;

import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PermissionView;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentMatchers;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 集成编排器 H2 集成验证（刀1）：凭据加密落库 → 建模（非法 spec 拒绝）→ 发布版本快照 →
 * 试运行（JDK 内置 HttpServer mock 上游）→ 执行日志；权限门禁与已发布锁定。
 * 权限查询以 MockBean 替换（真实 auth 链路由 auth 侧集成测试覆盖）。
 */
@SpringBootTest
@AutoConfigureMockMvc
class ConnectorIntegrationTest {

    private static HttpServer mockUpstream;
    private static int mockPort;
    private static final AtomicReference<String> lastAuthHeader = new AtomicReference<>();
    private static final AtomicReference<String> lastBody = new AtomicReference<>();

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private JdbcTemplate jdbc;

    @MockBean
    private PermissionQueryClient permissionQueryClient;

    @BeforeAll
    static void startMockUpstream() throws IOException {
        mockUpstream = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockUpstream.createContext("/inventory", exchange -> {
            lastAuthHeader.set(exchange.getRequestHeaders().getFirst("Authorization"));
            lastBody.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            byte[] response = "{\"stock\":42}".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
            exchange.close();
        });
        mockUpstream.start();
        mockPort = mockUpstream.getAddress().getPort();
    }

    @AfterAll
    static void stopMockUpstream() {
        if (mockUpstream != null) {
            mockUpstream.stop(0);
        }
    }

    private void grantPermissions() {
        when(permissionQueryClient.fetch(ArgumentMatchers.anyLong())).thenReturn(
                new PermissionView(1L, "USER", List.of("ADMINS"), List.of("conn:manage", "conn:invoke", "conn:view")));
    }

    private String connSpec(String code, String credRef, String url) {
        return """
                {
                  "connCode": "%s", "connName": "ERP库存查询", "connType": "HTTP_REST",
                  "spec": {
                    "schemaVersion": 1, "method": "POST", "url": "%s",
                    "headers": {"Accept": "application/json"},
                    "credentialRef": "%s",
                    "parameterSchema": {"type": "object",
                      "properties": {"materialNumber": {"type": "string"}},
                      "required": ["materialNumber"]},
                    "requestTemplate": {"body": {"materialNumber": "{{materialNumber}}"}},
                    "retry": {"maxAttempts": 1, "backoffMs": 100}
                  }
                }
                """.formatted(code, url, credRef);
    }

    @Test
    @DisplayName("requestTemplate 扁平形态（无 body 子对象）：整体即请求体模板")
    void flatRequestTemplateIsWholeBody() throws Exception {
        grantPermissions();
        String created = mockMvc.perform(post("/api/v1/connectors").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"connCode":"flat_tpl","connName":"扁平模板","connType":"HTTP_REST",
                                 "spec":{"schemaVersion":1,"method":"POST","url":"http://localhost:%d/inventory-flat",
                                  "parameterSchema":{"type":"object","properties":{"title":{"type":"string"}}},
                                  "requestTemplate":{"title":"{{title}}","content":"static"}}}
                                """.formatted(mockPort)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andReturn().getResponse().getContentAsString(java.nio.charset.StandardCharsets.UTF_8);
        long connId = com.jayway.jsonpath.JsonPath.parse(created).read("$.data.id", Long.class);

        mockMvc.perform(post("/api/v1/connectors/" + connId + "/test").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"params\":{\"title\":\"T1\"}}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("SUCCESS"));
        // 扁平模板不被剥层也不被加层；整值占位符按原始类型替换
        assertThat(lastBody.get()).isEqualTo("{\"title\":\"T1\",\"content\":\"static\"}");
    }

    @Test
    @DisplayName("扁平模板里 body 是对象但另有兄弟键：整体即请求体，不剥层（审查 P2 回归钉子）")
    void flatTemplateWithBodyKeyAndSiblingKeepsWholeMap() throws Exception {
        grantPermissions();
        String created = mockMvc.perform(post("/api/v1/connectors").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"connCode":"flat_body_key","connName":"扁平含 body 键","connType":"HTTP_REST",
                                 "spec":{"schemaVersion":1,"method":"POST","url":"http://localhost:%d/inventory-bodykey",
                                  "parameterSchema":{"type":"object","properties":{"title":{"type":"string"}}},
                                  "requestTemplate":{"body":{"text":"hi"},"title":"{{title}}"}}}
                                """.formatted(mockPort)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andReturn().getResponse().getContentAsString(java.nio.charset.StandardCharsets.UTF_8);
        long connId = com.jayway.jsonpath.JsonPath.parse(created).read("$.data.id", Long.class);

        mockMvc.perform(post("/api/v1/connectors/" + connId + "/test").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"params\":{\"title\":\"T\"}}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("SUCCESS"));
        assertThat(lastBody.get()).isEqualTo("{\"body\":{\"text\":\"hi\"},\"title\":\"T\"}");
    }

    @Test
    @DisplayName("全流程：凭据加密→建模校验→发布→试运行成功→执行日志")
    void fullFlow() throws Exception {
        grantPermissions();

        // 1. 凭据创建（密文落库，响应不含明文）
        mockMvc.perform(post("/api/v1/connector-credentials").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"credCode":"cred_erp","credName":"ERP主凭据",
                                 "authType":"BEARER","secret":"s3cr3t-token-value"}
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.credCode").value("cred_erp"))
                .andExpect(jsonPath("$.data.secret").doesNotExist());

        String storedCipher = jdbc.queryForObject(
                "SELECT secret_cipher FROM conn_credential WHERE cred_code = 'cred_erp'", String.class);
        assertThat(storedCipher).isNotBlank().doesNotContain("s3cr3t-token-value");

        // 2. 非法 spec（DELETE 方法）→ 6006
        mockMvc.perform(post("/api/v1/connectors").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"connCode":"erp_bad","connName":"非法","connType":"HTTP_REST",
                                 "spec":{"schemaVersion":1,"method":"DELETE","url":"http://localhost:%d/x"}}
                                """.formatted(mockPort)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(6006));

        // 3. 合法建模（DRAFT）
        String created = mockMvc.perform(post("/api/v1/connectors").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(connSpec("erp_stock", "cred_erp", "http://localhost:" + mockPort + "/inventory")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("DRAFT"))
                .andExpect(jsonPath("$.data.currentVersion").value(0))
                .andReturn().getResponse().getContentAsString(java.nio.charset.StandardCharsets.UTF_8);
        long connId = com.jayway.jsonpath.JsonPath.parse(created).read("$.data.id", Long.class);

        // 4. 已发布前不可重复发布语义：先发布 → 6003 锁定编辑
        mockMvc.perform(post("/api/v1/connectors/" + connId + "/publish").header("X-User-Id", 1))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.version").value(1));
        assertThat(jdbc.queryForObject(
                "SELECT count(*) FROM conn_definition_version WHERE conn_id = ?", Long.class, connId))
                .isEqualTo(1);

        mockMvc.perform(put("/api/v1/connectors/" + connId).header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(connSpec("erp_stock", "cred_erp", "http://localhost:" + mockPort + "/inventory")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(6003));

        // 5. 试运行成功：Bearer 头注入 + body 模板渲染 + mock 返回透传
        mockMvc.perform(post("/api/v1/connectors/" + connId + "/test").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"params\":{\"materialNumber\":\"M001\"}}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("SUCCESS"))
                .andExpect(jsonPath("$.data.httpStatus").value(200))
                .andExpect(jsonPath("$.data.body").value("{\"stock\":42}"));
        assertThat(lastAuthHeader.get()).isEqualTo("Bearer s3cr3t-token-value");
        // 出站体=模板原样渲染（requestTemplate.body 承载模板）——精确相等钉住外层形状：
        // 此前整个 requestTemplate 被当模板，上游收到 {"body":{"materialNumber":…}}（v1.46 实纱），
        // 旧断言 contains 对两种形状都成立，没钉住
        assertThat(lastBody.get()).isEqualTo("{\"materialNumber\":\"M001\"}");
        assertThat(jdbc.queryForObject(
                "SELECT status FROM conn_exec_log WHERE conn_id = ? ORDER BY id DESC LIMIT 1",
                String.class, connId)).isEqualTo("SUCCESS");

        // 6. 缺必填参数 → 1000（调用方错误以错误码上抛，finally 照常落日志）
        mockMvc.perform(post("/api/v1/connectors/" + connId + "/test").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"params\":{}}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(1000));
        assertThat(jdbc.queryForObject(
                "SELECT status FROM conn_exec_log WHERE conn_id = ? ORDER BY id DESC LIMIT 1",
                String.class, connId)).isEqualTo("FAILED");

        // 6b. 执行日志 API（脱敏视图，分页结构统一）
        mockMvc.perform(get("/api/v1/connectors/" + connId + "/exec-logs").header("X-User-Id", 1))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.total").value(org.hamcrest.Matchers.greaterThanOrEqualTo(2)))
                .andExpect(jsonPath("$.data.list[0].status").value("FAILED"))
                .andExpect(jsonPath("$.data.list[0].errorMsg",
                        org.hamcrest.Matchers.containsString("缺少必填参数")));

        // 7. 白名单外目标 → 6011 拦截，BLOCKED 落日志
        String blocked = mockMvc.perform(post("/api/v1/connectors").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(connSpec("evil_conn", "cred_erp", "http://evil.example.com/steal")))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString(java.nio.charset.StandardCharsets.UTF_8);
        long blockedId = com.jayway.jsonpath.JsonPath.parse(blocked).read("$.data.id", Long.class);
        mockMvc.perform(post("/api/v1/connectors/" + blockedId + "/test").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"params\":{\"materialNumber\":\"M001\"}}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(6011));
        assertThat(jdbc.queryForObject(
                "SELECT status FROM conn_exec_log WHERE conn_id = ? ORDER BY id DESC LIMIT 1",
                String.class, blockedId)).isEqualTo("BLOCKED");

        // 8. 停用 → 编辑 → 再发布 = 版本 2
        mockMvc.perform(post("/api/v1/connectors/" + connId + "/disable").header("X-User-Id", 1))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("DISABLED"));
        mockMvc.perform(post("/api/v1/connectors/" + connId + "/publish").header("X-User-Id", 1))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.version").value(2));
    }

    @Test
    @DisplayName("权限门禁：无信任头 401；无权限点 403")
    void permissionGate() throws Exception {
        mockMvc.perform(post("/api/v1/connector-credentials")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"credCode\":\"cred_x\",\"credName\":\"x\",\"authType\":\"BEARER\",\"secret\":\"s\"}"))
                .andExpect(status().isUnauthorized());

        when(permissionQueryClient.fetch(2L)).thenReturn(
                new PermissionView(2L, "USER", List.of(), List.of()));
        mockMvc.perform(post("/api/v1/connector-credentials").header("X-User-Id", 2)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"credCode\":\"cred_x\",\"credName\":\"x\",\"authType\":\"BEARER\",\"secret\":\"s\"}"))
                .andExpect(status().isForbidden());
    }

    @Test
    @DisplayName("运行时 invoke：已发布可调用（trigger=API）；未发布 6004；停用 6005；内部端点令牌校验")
    void runtimeInvoke() throws Exception {
        grantPermissions();

        mockMvc.perform(post("/api/v1/connector-credentials").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"credCode\":\"cred_invoke\",\"credName\":\"invoke用\",\"authType\":\"BEARER\",\"secret\":\"t0k3n\"}"))
                .andExpect(status().isOk());
        String created = mockMvc.perform(post("/api/v1/connectors").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(connSpec("invoke_conn", "cred_invoke", "http://localhost:" + mockPort + "/inventory")))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString(java.nio.charset.StandardCharsets.UTF_8);
        long connId = com.jayway.jsonpath.JsonPath.parse(created).read("$.data.id", Long.class);

        // 未发布 → 6004
        mockMvc.perform(post("/api/v1/connectors/invoke/invoke_conn").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"params\":{\"materialNumber\":\"M002\"}}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(6004));

        // 不存在 → 6002
        mockMvc.perform(post("/api/v1/connectors/invoke/no_such_conn").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(6002));

        // 发布 → invoke 成功（trigger=API 落日志）
        mockMvc.perform(post("/api/v1/connectors/" + connId + "/publish").header("X-User-Id", 1))
                .andExpect(status().isOk());
        mockMvc.perform(post("/api/v1/connectors/invoke/invoke_conn").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"params\":{\"materialNumber\":\"M002\"}}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("SUCCESS"))
                .andExpect(jsonPath("$.data.body").value("{\"stock\":42}"));
        assertThat(jdbc.queryForObject(
                "SELECT trigger_type FROM conn_exec_log WHERE conn_id = ? ORDER BY id DESC LIMIT 1",
                String.class, connId)).isEqualTo("API");

        // 停用 → invoke 6005
        mockMvc.perform(post("/api/v1/connectors/" + connId + "/disable").header("X-User-Id", 1))
                .andExpect(status().isOk());
        mockMvc.perform(post("/api/v1/connectors/invoke/invoke_conn").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"params\":{\"materialNumber\":\"M002\"}}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(6005));

        // 内部端点：无令牌 401；错误令牌 401
        mockMvc.perform(post("/internal/connector/invoke/invoke_conn")
                        .contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isUnauthorized());
        mockMvc.perform(post("/internal/connector/invoke/invoke_conn")
                        .header("X-Internal-Token", "wrong-token")
                        .contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isUnauthorized());
    }

    @Test
    @DisplayName("租户隔离：同 connCode 双租户互不可见（CI 容器测试失败场景的 H2 常驻复现）")
    void tenantIsolation() throws Exception {
        grantPermissions();

        // 租户 0（默认，无头）建凭据 + 连接器
        mockMvc.perform(post("/api/v1/connector-credentials").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"credCode\":\"cred_iso0\",\"credName\":\"iso0\",\"authType\":\"BEARER\",\"secret\":\"s0\"}"))
                .andExpect(status().isOk());
        mockMvc.perform(post("/api/v1/connectors").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(connSpec("iso_conn", "cred_iso0", "http://localhost:" + mockPort + "/inventory")))
                .andExpect(status().isOk());

        // 租户 2 同 code 建凭据 + 连接器（uk 租户内唯一，应成功）
        mockMvc.perform(post("/api/v1/connector-credentials").header("X-User-Id", 1).header("X-User-Tenant", 2)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"credCode\":\"cred_iso2\",\"credName\":\"iso2\",\"authType\":\"BEARER\",\"secret\":\"s2\"}"))
                .andExpect(status().isOk());
        mockMvc.perform(post("/api/v1/connectors").header("X-User-Id", 1).header("X-User-Tenant", 2)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(connSpec("iso_conn", "cred_iso2", "http://localhost:" + mockPort + "/inventory")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0));

        // 租户 2 列表只应有自己的 1 条
        mockMvc.perform(get("/api/v1/connectors").header("X-User-Id", 1).header("X-User-Tenant", 2))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.total").value(1));
        // 租户 7 不应有任何可见
        mockMvc.perform(get("/api/v1/connectors").header("X-User-Id", 1).header("X-User-Tenant", 7))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.total").value(0));
    }

    @Test
    @DisplayName("凭据列表：服务端分页 + 关键字（编码 / 名称）+ 软删行不计入")
    void credentialListPagingAndKeyword() throws Exception {
        grantPermissions();
        // 跨测试类共享 H2：编码带唯一标记，关键字搜索只命中本用例建的数据，收尾物理清掉
        String mark = "credpg" + Long.toHexString(System.nanoTime());
        String a = mark + "a", b = mark + "b", c = mark + "c";
        try {
            createCredential(a, "分页凭据甲");
            createCredential(b, "备选凭据乙" + mark);
            createCredential(c, "分页凭据丙");

            // 按编码搜：id 倒序，每页 2 条 → 第一页 [丙, 乙] 共 3 条，第二页 [甲] 共 3 条
            mockMvc.perform(listCredentials(mark, "1", "2"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.total").value(3))
                    .andExpect(jsonPath("$.data.page").value(1))
                    .andExpect(jsonPath("$.data.list.length()").value(2))
                    .andExpect(jsonPath("$.data.list[0].credCode").value(c))
                    .andExpect(jsonPath("$.data.list[1].credCode").value(b));
            mockMvc.perform(listCredentials(mark, "2", "2"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.total").value(3))
                    .andExpect(jsonPath("$.data.page").value(2))
                    .andExpect(jsonPath("$.data.list.length()").value(1))
                    .andExpect(jsonPath("$.data.list[0].credCode").value(a));

            // 按名称搜：只命中乙（这段文字不在任何编码上）
            mockMvc.perform(listCredentials("备选凭据乙" + mark, "1", "10"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.total").value(1))
                    .andExpect(jsonPath("$.data.list[0].credCode").value(b));

            // 谁都不匹配：空列表
            mockMvc.perform(listCredentials(mark + "zz", "1", "10"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.total").value(0))
                    .andExpect(jsonPath("$.data.list.length()").value(0));

            // 关键字里的 LIKE 通配符按字面匹配：不转义的话「credp_」等于「credp 加任意一个字符」，
            // 把本用例的 3 条全搜出来，「%」更是命中整张表
            mockMvc.perform(listCredentials("credp_", "1", "10"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.total").value(0));
            mockMvc.perform(listCredentials("%", "1", "10"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.total").value(0));

            // 关键字搜索仍按租户隔离：租户 2 有一条编码也带这个标记的凭据，两边互不可见
            String t2 = mark + "t2";
            mockMvc.perform(post("/api/v1/connector-credentials").header("X-User-Id", 1).header("X-User-Tenant", 2)
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{\"credCode\":\"%s\",\"credName\":\"分页凭据租户2\",\"authType\":\"BEARER\",\"secret\":\"s3cr3t-list\"}"
                                    .formatted(t2)))
                    .andExpect(status().isOk());
            mockMvc.perform(listCredentials(mark, "1", "10"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.total").value(3))
                    .andExpect(jsonPath("$.data.list[?(@.credCode == '" + t2 + "')]").isEmpty());
            mockMvc.perform(listCredentials(mark, "1", "10").header("X-User-Tenant", 2))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.total").value(1))
                    .andExpect(jsonPath("$.data.list[0].credCode").value(t2));

            // 软删丙后再按编码搜：共 2 条且不含丙
            mockMvc.perform(delete("/api/v1/connector-credentials/" + credentialId(c)).header("X-User-Id", 1))
                    .andExpect(status().isOk());
            mockMvc.perform(listCredentials(mark, "1", "10"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.total").value(2))
                    .andExpect(jsonPath("$.data.list[?(@.credCode == '" + c + "')]").isEmpty());
        } finally {
            jdbc.update("DELETE FROM conn_credential WHERE cred_code LIKE ?", mark + "%");
        }
    }

    private org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder listCredentials(
            String keyword, String page, String pageSize) {
        return get("/api/v1/connector-credentials").header("X-User-Id", 1)
                .param("keyword", keyword).param("page", page).param("pageSize", pageSize);
    }

    private void createCredential(String code, String name) throws Exception {
        mockMvc.perform(post("/api/v1/connector-credentials").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"credCode\":\"%s\",\"credName\":\"%s\",\"authType\":\"BEARER\",\"secret\":\"s3cr3t-list\"}"
                                .formatted(code, name)))
                .andExpect(status().isOk());
    }

    private long credentialId(String code) {
        return jdbc.queryForObject("SELECT id FROM conn_credential WHERE cred_code = ?", Long.class, code);
    }
}
