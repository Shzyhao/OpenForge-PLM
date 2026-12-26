package com.openforge.knowledge.service;

import com.openforge.common.web.InternalRestClientFactory;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.ParameterizedTypeReference;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Embedding 客户端：在线走 OpenAI 兼容 /embeddings；离线降级为词袋哈希向量
 * （中文 2-gram 分词，256 维归一化——检索质量有限但管道完整可测；生产接 pgvector/Milvus + 真实模型）。
 */
@Slf4j
@Component
public class EmbeddingClient {

    public static final int DIM = 256;

    private final RestClient restClient;
    private final String model;
    private final boolean online;

    public EmbeddingClient(@Value("${openforge.llm.base-url:}") String baseUrl,
                           @Value("${openforge.llm.api-key:}") String apiKey,
                           @Value("${openforge.llm.embedding-model:embedding-3}") String embeddingModel) {
        this.online = !baseUrl.isBlank() && !apiKey.isBlank();
        this.model = embeddingModel;
        // 外呼 LLM 接口慢于内网调用，read 放宽到 30s（connect 仍 3s）
        this.restClient = online ? InternalRestClientFactory.builder(Duration.ofSeconds(30))
                .baseUrl(baseUrl.replaceAll("/$", ""))
                .defaultHeader("Authorization", "Bearer " + apiKey)
                .build() : null;
    }

    public boolean online() {
        return online;
    }

    /**
     * 向量，以及它是不是「降级来的」：在线模式下调用模型失败（网络、限流，或正文超过模型输入上限），退回了词袋。
     * 降级的条目和在线算出来的查询向量不在一个空间，语义检索基本命不中——调用方据此告知用户（2026-12-26 独立审查：
     * 此前只有一条 warn 和一个计数，上传一份超限的长文本、页面照样提示「已建立向量索引」）。离线模式整库都是词袋，不算降级。
     */
    public record Embedding(float[] vector, boolean degraded) {
    }

    public float[] embed(String text) {
        return embedReported(text).vector();
    }

    public Embedding embedReported(String text) {
        if (online) {
            try {
                Map<String, Object> body = Map.of("model", model, "input", List.of(text));
                EmbeddingResponse resp = restClient.post()
                        .uri("/embeddings")
                        .body(body)
                        .retrieve()
                        .body(EmbeddingResponse.class);
                if (resp != null && resp.data != null && !resp.data.isEmpty()) {
                    return new Embedding(toFloats(resp.data.get(0).embedding), false);
                }
                // v1.28 P2#13：空响应也留痕（不算异常但同样降级）
                log.warn("embedding 在线响应为空，降级词袋: model={}", model);
                io.micrometer.core.instrument.Metrics.counter(
                        "openforge_embedding_fallback_total", "reason", "empty-response").increment();
            } catch (Exception e) {
                // v1.28 P2#13：网络异常降级词袋不再静默——留痕+计数（检索质量受限可见）
                log.warn("embedding 在线调用失败，降级词袋: model={} — {}", model, e.getMessage());
                io.micrometer.core.instrument.Metrics.counter(
                        "openforge_embedding_fallback_total", "reason", "call-failed").increment();
            }
            return new Embedding(bagOfWords(text), true);
        }
        return new Embedding(bagOfWords(text), false);
    }

    /** 离线词袋哈希：中文按 2-gram、英文按单词，哈希落桶后归一化。 */
    public static float[] bagOfWords(String text) {
        float[] v = new float[DIM];
        if (text == null || text.isBlank()) {
            return v;
        }
        String normalized = text.toLowerCase(Locale.ROOT).trim();
        List<String> tokens = new ArrayList<>();
        StringBuilder latin = new StringBuilder();
        for (char c : normalized.toCharArray()) {
            if (String.valueOf(c).matches("[\\u4e00-\\u9fa5]")) {
                tokens.add(String.valueOf(c));
                if (latin.length() > 0) {
                    tokens.add(latin.toString());
                    latin.setLength(0);
                }
            } else if (Character.isLetterOrDigit(c)) {
                latin.append(c);
            } else if (latin.length() > 0) {
                tokens.add(latin.toString());
                latin.setLength(0);
            }
        }
        if (latin.length() > 0) {
            tokens.add(latin.toString());
        }
        // 组 2-gram（中文语义主要来自双字词）
        List<String> grams = new ArrayList<>(tokens);
        for (int i = 0; i + 1 < tokens.size(); i++) {
            grams.add(tokens.get(i) + tokens.get(i + 1));
        }
        for (String g : grams) {
            v[Math.floorMod(g.hashCode(), DIM)] += 1f;
        }
        float norm = 0;
        for (float x : v) {
            norm += x * x;
        }
        norm = (float) Math.sqrt(norm);
        if (norm > 0) {
            for (int i = 0; i < DIM; i++) {
                v[i] /= norm;
            }
        }
        return v;
    }

    private static float[] toFloats(List<Double> values) {
        float[] result = new float[values.size()];
        for (int i = 0; i < values.size(); i++) {
            result[i] = values.get(i).floatValue();
        }
        return result;
    }

    private static class EmbeddingResponse {
        public List<Item> data;

        public static class Item {
            public List<Double> embedding;
        }
    }
}
