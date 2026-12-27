package com.openforge.knowledge.service;

import com.openforge.common.web.InternalRestClientFactory;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Embedding 客户端：在线走 OpenAI 兼容 /embeddings；离线降级为词袋哈希向量
 * （中文 2-gram 分词，256 维归一化——检索质量有限但管道完整可测；生产接 pgvector/Milvus + 真实模型）。
 * 在线时一次请求可以送多段文字（input 数组，2026-12-27 批：一条知识的所有片合并成一次调用）；
 * 向量维度以模型返回为准（不再定维到 256，存储侧按实际维度适配）。
 */
@Slf4j
@Component
public class EmbeddingClient {

    /** 离线词袋向量的维度（哈希桶数）。在线模型的维度以响应里的向量长度为准，不受这个数限制。 */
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

    /** 单段文字的语义向量（批量接口的单条形态）。 */
    public Embedding embedReported(String text) {
        return embedBatchReported(List.of(text)).get(0);
    }

    /**
     * 一次请求里送多段文字（OpenAI 兼容 /embeddings 的 input 支持数组）：建索引时一条正文的各片合并成一次调用。
     * 返回与输入一一对应（按响应里的 index 归位）。离线模式不调模型、不算降级；在线调用失败、响应为空、
     * 条数对不上或维度不一致时整批退回词袋并标 degraded=true（降级的条目与在线向量不在一个空间，语义检索基本命不中）。
     */
    public List<Embedding> embedBatchReported(List<String> texts) {
        if (texts == null || texts.isEmpty()) {
            return List.of();
        }
        if (online) {
            try {
                Map<String, Object> body = Map.of("model", model, "input", texts);
                EmbeddingResponse resp = restClient.post()
                        .uri("/embeddings")
                        .body(body)
                        .retrieve()
                        .body(EmbeddingResponse.class);
                float[][] vectors = vectorsOf(resp, texts.size());
                if (vectors != null) {
                    List<Embedding> out = new ArrayList<>(texts.size());
                    for (float[] vector : vectors) {
                        out.add(new Embedding(vector, false));
                    }
                    return out;
                }
                // v1.28 P2#13：空响应也留痕（不算异常但同样降级）；2026-12-27：条数 / 维度对不上同样按失败处理
                log.warn("embedding 在线响应为空或不完整，降级词袋: model={} — 期望 {} 段，收到 {} 段",
                        model, texts.size(), resp == null || resp.data == null ? 0 : resp.data.size());
                io.micrometer.core.instrument.Metrics.counter(
                        "openforge_embedding_fallback_total", "reason", "empty-response").increment();
            } catch (Exception e) {
                // v1.28 P2#13：网络异常降级词袋不再静默——留痕+计数（检索质量受限可见）
                log.warn("embedding 在线调用失败，降级词袋: model={} — {}", model, e.getMessage());
                io.micrometer.core.instrument.Metrics.counter(
                        "openforge_embedding_fallback_total", "reason", "call-failed").increment();
            }
            return bagOfWordsBatch(texts, true);
        }
        return bagOfWordsBatch(texts, false);
    }

    /** 响应 → 与输入一一对应的向量；条数为空 / 不对、索引越界 / 重复、空向量、同一批维度不一致都返回 null（按失败处理）。 */
    private static float[][] vectorsOf(EmbeddingResponse resp, int expected) {
        if (resp == null || resp.data == null || resp.data.size() != expected) {
            return null;
        }
        float[][] vectors = new float[expected][];
        for (int i = 0; i < resp.data.size(); i++) {
            Item item = resp.data.get(i);
            if (item == null || item.embedding == null || item.embedding.isEmpty()) {
                return null;
            }
            int index = item.index == null ? i : item.index;
            if (index < 0 || index >= expected || vectors[index] != null) {
                return null;
            }
            vectors[index] = toFloats(item.embedding);
        }
        int dim = vectors[0].length;
        for (float[] vector : vectors) {
            if (vector == null || vector.length != dim) {
                return null;
            }
        }
        return vectors;
    }

    private static List<Embedding> bagOfWordsBatch(List<String> texts, boolean degraded) {
        List<Embedding> out = new ArrayList<>(texts.size());
        for (String text : texts) {
            out.add(new Embedding(bagOfWords(text), degraded));
        }
        return out;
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
    }

    private static class Item {
        public Integer index;
        public List<Double> embedding;
    }
}
