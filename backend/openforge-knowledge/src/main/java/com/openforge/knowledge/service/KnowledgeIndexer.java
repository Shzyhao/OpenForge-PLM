package com.openforge.knowledge.service;

import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

/**
 * 建语义索引（2026-12-27 分片）：正文按片算向量、每片一个向量，都挂在同一个基号下（见 VectorIds）。
 * 此前是标题 + 整段正文送一次模型、只出一个向量：正文超过模型输入上限就调用失败、退回词袋，
 * 这样的条目语义检索基本命不中（上传一份长文本尤其明显）。分片之后每片都在上限以内；
 * 片数超过上限的部分不再建索引（截断），在结果里报出来、页面提示用户。
 * 每片都带上标题：检索时标题里的词也参与这一片的向量。
 * 不包事务：算向量可能是在线调用（读超时 30 秒），不能占着数据库连接。
 */
@Slf4j
@Component
public class KnowledgeIndexer {

    /** 连着这么多片调模型都失败（网络不通、限流、服务不可用）：后面的片不再白等，直接退回词袋 */
    public static final int FAIL_FAST_AFTER = 3;

    private final EmbeddingClient embeddingClient;
    private final VectorStore vectorStore;
    private final int chunkSize;
    private final int overlap;
    private final int maxChunks;
    private final int callBudgetSeconds;

    /** callBudgetSeconds：本条目调模型的总时间预算。单片读超时 30 秒、片数最多 32——模型只是慢（不报错）时，
     *  不设预算一次请求能挂十几分钟，页面早就按超时报失败了、服务端还在算。过了预算，余下的片直接退回词袋 */
    public KnowledgeIndexer(EmbeddingClient embeddingClient, VectorStore vectorStore,
                            @Value("${openforge.knowledge.embedding.chunk-size:800}") int chunkSize,
                            @Value("${openforge.knowledge.embedding.chunk-overlap:80}") int overlap,
                            @Value("${openforge.knowledge.embedding.max-chunks:32}") int maxChunks,
                            @Value("${openforge.knowledge.embedding.call-budget-seconds:60}") int callBudgetSeconds) {
        this.embeddingClient = embeddingClient;
        this.vectorStore = vectorStore;
        this.chunkSize = chunkSize;
        this.overlap = overlap;
        this.maxChunks = maxChunks;
        this.callBudgetSeconds = Math.max(0, callBudgetSeconds);
    }

    /**
     * 建索引的结果。degraded：有片退回了词袋；truncated：正文超出分片上限的部分没进索引，
     * indexedChunks / totalChunks 是建了索引的片数与本来该有的片数。
     */
    public record Indexed(String baseId, int indexedChunks, int totalChunks, boolean degraded, boolean truncated) {
    }

    public Indexed index(Long tenantId, String title, String content) {
        List<String> all = TextChunker.split(content, chunkSize, overlap);
        if (all.isEmpty()) {
            all = List.of("");   // 正文为空（接口要求必填，这里只是兜底）：仍建一个只含标题的向量，条目不会成了悬空引用
        }
        int cap = Math.max(1, maxChunks);
        List<String> chunks = all.size() > cap ? all.subList(0, cap) : all;
        String baseId = UUID.randomUUID().toString();
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(callBudgetSeconds);
        boolean degraded = false;
        int consecutiveFailures = 0;
        String skipReason = null;   // 一旦不为空，余下的片都不再调模型
        boolean logged = false;
        for (int k = 0; k < chunks.size(); k++) {
            String text = title + "\n" + chunks.get(k);
            EmbeddingClient.Embedding embedding;
            if (skipReason == null && consecutiveFailures >= FAIL_FAST_AFTER) {
                skipReason = "连续 " + FAIL_FAST_AFTER + " 片调用失败";
            }
            if (skipReason == null && System.nanoTime() >= deadline) {
                skipReason = "调模型超过了 " + callBudgetSeconds + " 秒的时间预算";
            }
            if (skipReason != null) {
                if (!logged) {
                    logged = true;
                    log.warn("embedding {}，本条目余下的 {} 片直接退回词袋: baseId={} — 离线词袋检索（语义检索命不中）",
                            skipReason, chunks.size() - k, baseId);
                }
                embedding = new EmbeddingClient.Embedding(EmbeddingClient.bagOfWords(text), true);
            } else {
                embedding = embeddingClient.embedReported(text);
            }
            consecutiveFailures = embedding.degraded() ? consecutiveFailures + 1 : 0;
            degraded |= embedding.degraded();
            vectorStore.add(tenantId, VectorIds.chunk(baseId, k), embedding.vector());
        }
        return new Indexed(baseId, chunks.size(), all.size(), degraded, all.size() > chunks.size());
    }
}
