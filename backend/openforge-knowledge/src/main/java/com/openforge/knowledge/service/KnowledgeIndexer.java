package com.openforge.knowledge.service;

import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

/**
 * 建语义索引（2026-12-27 分片）：正文按片算向量、每片一个向量，都挂在同一个基号下（见 VectorIds）。
 * 此前是标题 + 整段正文送一次模型、只出一个向量：正文超过模型输入上限就调用失败、退回词袋，
 * 这样的条目语义检索基本命不中（上传一份长文本尤其明显）。分片之后每片都在上限以内；
 * 片数超过上限的部分不再建索引（截断），在结果里报出来、页面提示用户。
 * 每片都带上标题：检索时标题里的词也参与这一片的向量。
 * 一次批量请求送多片（2026-12-27 批「合并」：默认每批 32 片 = 单条目上限，通常一条就一次调用；模型批量上限更小的把
 * batch-size 调小）。单次请求仍有 30 秒读超时、单条目有总时间预算，连着失败或过了预算余下的片退回词袋。
 * 不包事务：算向量可能是在线调用（读超时 30 秒），不能占着数据库连接。
 */
@Slf4j
@Component
public class KnowledgeIndexer {

    /** 连着这么多片（按片计：同一批里退回词袋的每片各算一次）调模型都失败（网络不通、限流、服务不可用）：
     *  后面的片不再白等，直接退回词袋。默认每批 32 片——首批失败即达到门槛、余下批次不再调模型 */
    public static final int FAIL_FAST_AFTER = 3;

    private final EmbeddingClient embeddingClient;
    private final VectorStore vectorStore;
    private final int chunkSize;
    private final int overlap;
    private final int maxChunks;
    private final int callBudgetSeconds;
    private final int batchSize;

    /** callBudgetSeconds：本条目调模型的总时间预算。单片读超时 30 秒、片数最多 32——模型只是慢（不报错）时，
     *  不设预算一次请求能挂十几分钟，页面早就按超时报失败了、服务端还在算。过了预算，余下的片直接退回词袋。
     *  batchSize：一次向模型请求送几片（OpenAI 兼容 /embeddings 的 input 数组）；模型有批量上限的调小。 */
    public KnowledgeIndexer(EmbeddingClient embeddingClient, VectorStore vectorStore,
                            @Value("${openforge.knowledge.embedding.chunk-size:800}") int chunkSize,
                            @Value("${openforge.knowledge.embedding.chunk-overlap:80}") int overlap,
                            @Value("${openforge.knowledge.embedding.max-chunks:32}") int maxChunks,
                            @Value("${openforge.knowledge.embedding.call-budget-seconds:60}") int callBudgetSeconds,
                            @Value("${openforge.knowledge.embedding.batch-size:32}") int batchSize) {
        this.embeddingClient = embeddingClient;
        this.vectorStore = vectorStore;
        this.chunkSize = chunkSize;
        this.overlap = overlap;
        this.maxChunks = maxChunks;
        this.callBudgetSeconds = Math.max(0, callBudgetSeconds);
        this.batchSize = Math.max(1, batchSize);
    }

    /**
     * 建索引的结果。degraded：有片退回了词袋；truncated：正文超出分片上限的部分没进索引，
     * indexedChunks / totalChunks 是建了索引的片数与本来该有的片数。
     */
    public record Indexed(String baseId, int indexedChunks, int totalChunks, boolean degraded, boolean truncated) {
    }

    public Indexed index(Long tenantId, String title, String content) {
        return index(tenantId, title, content, false);
    }

    /**
     * allowDimensionChange：只有「重建索引」传 true——向量比存储列长（换过更大的模型）时允许显式改列
     * （会清空所有租户的旧向量，由重建流程随后重建）；普通新建 / 编辑 / 上传传 false，维度不匹配由存储层给明确提示。
     */
    public Indexed index(Long tenantId, String title, String content, boolean allowDimensionChange) {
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
        int k = 0;
        while (k < chunks.size()) {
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
                for (; k < chunks.size(); k++) {
                    vectorStore.add(tenantId, VectorIds.chunk(baseId, k),
                            EmbeddingClient.bagOfWords(title + "\n" + chunks.get(k)));
                }
                degraded = true;
                break;
            }
            int end = Math.min(k + batchSize, chunks.size());
            List<String> texts = new ArrayList<>(end - k);
            for (int i = k; i < end; i++) {
                texts.add(title + "\n" + chunks.get(i));
            }
            List<EmbeddingClient.Embedding> embeddings = embeddingClient.embedBatchReported(texts);
            if (allowDimensionChange && !embeddings.isEmpty() && embeddings.get(0).vector() != null) {
                vectorStore.ensureDimension(embeddings.get(0).vector().length);
            }
            for (int i = 0; i < embeddings.size(); i++) {
                EmbeddingClient.Embedding embedding = embeddings.get(i);
                consecutiveFailures = embedding.degraded() ? consecutiveFailures + 1 : 0;
                degraded |= embedding.degraded();
                vectorStore.add(tenantId, VectorIds.chunk(baseId, k + i), embedding.vector());
            }
            k = end;
        }
        return new Indexed(baseId, chunks.size(), all.size(), degraded, all.size() > chunks.size());
    }
}
