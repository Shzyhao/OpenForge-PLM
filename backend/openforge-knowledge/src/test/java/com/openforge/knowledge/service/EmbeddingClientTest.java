package com.openforge.knowledge.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * 向量客户端的判定与批量（2026-12-26 独立审查 + 2026-12-27 批「合并」）：
 * 在线模式下调用模型失败要报 degraded，离线词袋不算；在线时多段文字合并成一次批量请求、按响应 index 归位，
 * 向量维度按模型返回原样（不截断到 256）；响应不完整 / 条数对不上 / 维度不一致时整批退回词袋并报降级。
 * 在线用例指向本机临时起的 HTTP 桩（HttpServer），不依赖外部服务；失败用例指向没人监听的端口。
 */
class EmbeddingClientTest {

    private static final ObjectMapper JSON = new ObjectMapper();

    private record Stub(HttpServer server, AtomicReference<String> body, AtomicReference<String> auth,
                        AtomicReference<String> path) implements AutoCloseable {
        String baseUrl() {
            return "http://127.0.0.1:" + server.getAddress().getPort();
        }

        @Override
        public void close() {
            server.stop(0);
        }
    }

    private static Stub server(int status, String response) throws IOException {
        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        AtomicReference<String> body = new AtomicReference<>();
        AtomicReference<String> auth = new AtomicReference<>();
        AtomicReference<String> path = new AtomicReference<>();
        http.createContext("/embeddings", exchange -> {
            path.set(exchange.getRequestURI().getPath());
            auth.set(exchange.getRequestHeaders().getFirst("Authorization"));
            body.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            byte[] out = response.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(status, out.length);
            exchange.getResponseBody().write(out);
            exchange.close();
        });
        http.start();
        return new Stub(http, body, auth, path);
    }

    @Test
    @DisplayName("在线模式：模型调用失败退回词袋，报 degraded=true，向量就是词袋向量")
    void onlineFailureIsReportedAsDegraded() {
        EmbeddingClient client = new EmbeddingClient("http://127.0.0.1:1", "test-key", "embedding-3");
        assertThat(client.online()).isTrue();

        EmbeddingClient.Embedding result = client.embedReported("轴承安装");

        assertThat(result.degraded()).isTrue();
        assertThat(result.vector()).containsExactly(EmbeddingClient.bagOfWords("轴承安装"));
        assertThat(client.embed("轴承安装")).containsExactly(EmbeddingClient.bagOfWords("轴承安装"));
    }

    @Test
    @DisplayName("离线模式：整库都是词袋，不算降级")
    void offlineBagOfWordsIsNotDegraded() {
        EmbeddingClient blankUrl = new EmbeddingClient("", "test-key", "embedding-3");
        EmbeddingClient blankKey = new EmbeddingClient("http://127.0.0.1:1", "", "embedding-3");

        assertThat(blankUrl.online()).isFalse();
        assertThat(blankKey.online()).isFalse();
        assertThat(blankUrl.embedReported("轴承安装").degraded()).isFalse();
        assertThat(blankKey.embedReported("轴承安装").degraded()).isFalse();
    }

    @Test
    @DisplayName("批量请求：一次请求把多段文字放进 input 数组，按响应里的 index 归位；维度按模型返回原样（不截断到 256）")
    @SuppressWarnings("unchecked")
    void batchRequestSendsAllInputsAndKeepsModelDimension() throws Exception {
        String response = "{\"data\":["
                + "{\"index\":1,\"embedding\":[0.3,0.4,0.5,0.6]},"
                + "{\"index\":0,\"embedding\":[0.1,0.2,0.3,0.4]}]}";
        try (Stub stub = server(200, response)) {
            EmbeddingClient client = new EmbeddingClient(stub.baseUrl(), "test-key", "embedding-3");
            List<EmbeddingClient.Embedding> result = client.embedBatchReported(List.of("甲段", "乙段"));

            assertThat(result).hasSize(2);
            assertThat(result.get(0).degraded()).isFalse();
            assertThat(result.get(1).degraded()).isFalse();
            assertThat(result.get(0).vector()).containsExactly(0.1f, 0.2f, 0.3f, 0.4f);
            assertThat(result.get(1).vector()).containsExactly(0.3f, 0.4f, 0.5f, 0.6f);
            Map<String, Object> body = JSON.readValue(stub.body.get(), Map.class);
            assertThat(body.get("model")).isEqualTo("embedding-3");
            assertThat((List<String>) body.get("input")).containsExactly("甲段", "乙段");
            assertThat(stub.path.get()).isEqualTo("/embeddings");
            assertThat(stub.auth.get()).isEqualTo("Bearer test-key");
        }
    }

    @Test
    @DisplayName("批量响应不完整 / 维度不一致 / 请求失败：整批退回词袋并报降级")
    void invalidBatchResponseFallsBackToBagOfWords() throws Exception {
        try (Stub stub = server(200, "{\"data\":[{\"index\":0,\"embedding\":[0.1,0.2]}]}")) {
            EmbeddingClient client = new EmbeddingClient(stub.baseUrl(), "test-key", "embedding-3");
            List<EmbeddingClient.Embedding> result = client.embedBatchReported(List.of("甲段", "乙段"));

            assertThat(result).hasSize(2);
            assertThat(result).allSatisfy(e -> {
                assertThat(e.degraded()).isTrue();
                assertThat(e.vector()).hasSize(EmbeddingClient.DIM);
            });
            assertThat(result.get(0).vector()).containsExactly(EmbeddingClient.bagOfWords("甲段"));
            assertThat(result.get(1).vector()).containsExactly(EmbeddingClient.bagOfWords("乙段"));
        }
        try (Stub stub = server(200, "{\"data\":[{\"index\":0,\"embedding\":[0.1,0.2]},"
                + "{\"index\":1,\"embedding\":[0.1,0.2,0.3]}]}")) {
            EmbeddingClient client = new EmbeddingClient(stub.baseUrl(), "test-key", "embedding-3");
            List<EmbeddingClient.Embedding> result = client.embedBatchReported(List.of("甲段", "乙段"));

            assertThat(result).allSatisfy(e -> assertThat(e.degraded()).isTrue());
        }
        try (Stub stub = server(500, "boom")) {
            EmbeddingClient client = new EmbeddingClient(stub.baseUrl(), "test-key", "embedding-3");
            List<EmbeddingClient.Embedding> result = client.embedBatchReported(List.of("甲段"));

            assertThat(result).hasSize(1);
            assertThat(result.get(0).degraded()).isTrue();
        }
    }

    @Test
    @DisplayName("响应缺 index 时按顺序归位；index 重复 / 空 data 整批退回词袋")
    void missingIndexFallsBackToPositionAndInvalidIndexDegrades() throws Exception {
        try (Stub stub = server(200, "{\"data\":[{\"embedding\":[0.1,0.2]},{\"embedding\":[0.3,0.4]}]}")) {
            EmbeddingClient client = new EmbeddingClient(stub.baseUrl(), "test-key", "embedding-3");
            List<EmbeddingClient.Embedding> result = client.embedBatchReported(List.of("甲段", "乙段"));

            assertThat(result).hasSize(2);
            assertThat(result.get(0).degraded()).isFalse();
            assertThat(result.get(0).vector()).containsExactly(0.1f, 0.2f);
            assertThat(result.get(1).vector()).containsExactly(0.3f, 0.4f);
        }
        try (Stub stub = server(200, "{\"data\":[{\"index\":0,\"embedding\":[0.1,0.2]},"
                + "{\"index\":0,\"embedding\":[0.3,0.4]}]}")) {
            EmbeddingClient client = new EmbeddingClient(stub.baseUrl(), "test-key", "embedding-3");
            assertThat(client.embedBatchReported(List.of("甲段", "乙段")))
                    .allSatisfy(e -> assertThat(e.degraded()).isTrue());
        }
        try (Stub stub = server(200, "{\"data\":[]}")) {
            EmbeddingClient client = new EmbeddingClient(stub.baseUrl(), "test-key", "embedding-3");
            assertThat(client.embedBatchReported(List.of("甲段"))).allSatisfy(e -> assertThat(e.degraded()).isTrue());
        }
    }
}
