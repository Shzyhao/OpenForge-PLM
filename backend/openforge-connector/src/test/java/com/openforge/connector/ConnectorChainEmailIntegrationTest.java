package com.openforge.connector;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.icegreen.greenmail.util.GreenMail;
import com.icegreen.greenmail.util.ServerSetup;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PermissionView;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import jakarta.mail.internet.MimeMessage;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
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

import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;

/**
 * 链内邮件通知步骤（2026-12-27 流程 / 编排批）：CHAIN 的 SMTP_EMAIL 步骤设计态保存 / 发布 /
 * 运行时执行——上游 HTTP 响应经 {{steps.x.body.*}} 渲染进邮件主题与正文，邮件真发到 GreenMail。
 */
@SpringBootTest
@AutoConfigureMockMvc
class ConnectorChainEmailIntegrationTest {

    private static final AtomicInteger SMTP_PORT_SEQ = new AtomicInteger(3125);
    private static GreenMail greenMail;
    private static int smtpPort;
    private static HttpServer target;
    private static int targetPort;
    private static final ObjectMapper MAPPER = new ObjectMapper();

    @BeforeAll
    static void startServers() throws Exception {
        for (int attempt = 0; attempt < 5; attempt++) {
            try {
                smtpPort = SMTP_PORT_SEQ.incrementAndGet();
                greenMail = new GreenMail(new ServerSetup(smtpPort, "127.0.0.1", "smtp"));
                greenMail.start();
                break;
            } catch (Exception e) {
                if (attempt == 4) {
                    throw new IllegalStateException("GreenMail 启动失败", e);
                }
            }
        }
        target = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        target.createContext("/token", (HttpExchange exchange) -> {
            byte[] bytes = "{\"token\":\"T-MAIL-9\"}".getBytes(java.nio.charset.StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(bytes);
            }
            exchange.close();
        });
        target.start();
        targetPort = target.getAddress().getPort();
    }

    @AfterAll
    static void stopServers() {
        if (target != null) {
            target.stop(0);
        }
        if (greenMail != null) {
            greenMail.stop();
        }
    }

    @BeforeEach
    void resetMail() {
        greenMail.reset();
    }

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private JdbcTemplate jdbc;

    @MockBean
    private PermissionQueryClient permissionQueryClient;

    private void grant() {
        when(permissionQueryClient.fetch(ArgumentMatchers.anyLong())).thenReturn(
                new PermissionView(1L, "USER", List.of("ADMINS"),
                        List.of("conn:manage", "conn:invoke", "conn:view")));
    }

    private String chainSpec(String subject, String bodyText) {
        String base = "http://127.0.0.1:" + targetPort;
        return "{\"schemaVersion\":2,\"steps\":["
                + "{\"key\":\"fetch\",\"type\":\"HTTP_REST\",\"spec\":{\"schemaVersion\":1,"
                + "\"method\":\"GET\",\"url\":\"" + base + "/token\"}},"
                + "{\"key\":\"notify\",\"name\":\"发邮件\",\"type\":\"SMTP_EMAIL\",\"spec\":{\"schemaVersion\":1,"
                + "\"host\":\"127.0.0.1\",\"port\":" + smtpPort + ",\"starttls\":false,"
                + "\"from\":\"plm@openforge.local\",\"to\":\"ops@openforge.local\","
                + "\"subject\":\"" + subject + "\",\"bodyText\":\"" + bodyText + "\","
                + "\"timeoutMs\":5000,\"parameterSchema\":{\"type\":\"object\","
                + "\"properties\":{\"note\":{\"type\":\"string\"}},\"required\":[]}}}"
                + "]}";
    }

    @Test
    @DisplayName("链内 SMTP_EMAIL 步骤：HTTP 取令牌 → 邮件主题 / 正文跨步骤渲染 → 主日志两步 SUCCESS")
    void chainSendsEmailWithUpstreamContext() throws Exception {
        grant();
        String code = "chain_mail_" + System.currentTimeMillis();
        String specJson = chainSpec("【链】{{steps.fetch.body.token}}",
                "令牌 {{steps.fetch.body.token}}（{{params.note}}）");
        String body = "{\"connCode\":\"" + code + "\",\"connName\":\"邮件链\",\"connType\":\"CHAIN\","
                + "\"spec\":" + specJson + "}";
        String resp = mockMvc.perform(post("/api/v1/connectors").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(jsonPath("$.code").value(0))
                .andReturn().getResponse().getContentAsString();
        long id = MAPPER.readTree(resp).at("/data/id").asLong();

        // canonical 化保留步骤显示名
        String savedSpec = jdbc.queryForObject(
                "SELECT spec_json FROM conn_definition WHERE id=" + id, String.class);
        assertThat(savedSpec).contains("\"name\":\"发邮件\"");

        mockMvc.perform(post("/api/v1/connectors/" + id + "/publish").header("X-User-Id", 1))
                .andExpect(jsonPath("$.code").value(0));

        mockMvc.perform(post("/api/v1/connectors/" + id + "/test").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"params\":{\"note\":\"链测试\"}}"))
                .andExpect(jsonPath("$.data.status").value("SUCCESS"));

        assertThat(greenMail.waitForIncomingEmail(5000, 1)).isTrue();
        MimeMessage[] received = greenMail.getReceivedMessages();
        assertThat(received).hasSize(1);
        assertThat(received[0].getSubject()).isEqualTo("【链】T-MAIL-9");
        assertThat(String.valueOf(received[0].getContent())).contains("令牌 T-MAIL-9（链测试）");

        Map<String, Object> log = jdbc.queryForMap(
                "SELECT status, steps_json FROM conn_exec_log WHERE conn_id=" + id
                        + " ORDER BY id DESC LIMIT 1");
        assertThat(String.valueOf(log.get("status"))).isEqualTo("SUCCESS");
        assertThat(String.valueOf(log.get("steps_json")))
                .contains("\"key\":\"fetch\"").contains("\"key\":\"notify\"")
                .doesNotContain("FAILED");
    }

    @Test
    @DisplayName("链内 SMTP 步骤运行时走出站白名单：白名单外 host 拦截为失败结果")
    void smtpStepBlockedByEgressWhitelist() throws Exception {
        grant();
        String spec = "{\"schemaVersion\":2,\"steps\":[{\"key\":\"notify\",\"type\":\"SMTP_EMAIL\","
                + "\"spec\":{\"schemaVersion\":1,\"host\":\"smtp.evil.example\",\"port\":25,"
                + "\"from\":\"plm@openforge.local\",\"to\":\"ops@openforge.local\","
                + "\"subject\":\"s\",\"bodyText\":\"b\"}}]}";
        String body = "{\"connCode\":\"chain_mail_blk_" + System.currentTimeMillis() + "\","
                + "\"connName\":\"白名单拦截\",\"connType\":\"CHAIN\",\"spec\":" + spec + "}";
        String created = mockMvc.perform(post("/api/v1/connectors").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(jsonPath("$.code").value(0))
                .andReturn().getResponse().getContentAsString();
        long id = MAPPER.readTree(created).at("/data/id").asLong();
        String resp = mockMvc.perform(post("/api/v1/connectors/" + id + "/test").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"params\":{}}"))
                .andExpect(jsonPath("$.data.status").value("FAILED"))
                .andReturn().getResponse().getContentAsString(java.nio.charset.StandardCharsets.UTF_8);
        assertThat(resp).contains("白名单");
        assertThat(greenMail.getReceivedMessages()).isEmpty();
    }

    @Test
    @DisplayName("链内 SMTP 步骤设计态校验：缺 host 保存即拒（6006）")
    void invalidSmtpStepRejectedAtDesignTime() throws Exception {
        grant();
        String base = "http://127.0.0.1:" + targetPort;
        String spec = "{\"schemaVersion\":2,\"steps\":["
                + "{\"key\":\"fetch\",\"type\":\"HTTP_REST\",\"spec\":{\"schemaVersion\":1,"
                + "\"method\":\"GET\",\"url\":\"" + base + "/token\"}},"
                + "{\"key\":\"notify\",\"type\":\"SMTP_EMAIL\",\"spec\":{\"schemaVersion\":1,"
                + "\"from\":\"plm@openforge.local\",\"to\":\"ops@openforge.local\",\"subject\":\"s\"}}"
                + "]}";
        String body = "{\"connCode\":\"chain_mail_bad_" + System.currentTimeMillis() + "\","
                + "\"connName\":\"坏邮件链\",\"connType\":\"CHAIN\",\"spec\":" + spec + "}";
        mockMvc.perform(post("/api/v1/connectors").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(jsonPath("$.code").value(6006));
    }
}
