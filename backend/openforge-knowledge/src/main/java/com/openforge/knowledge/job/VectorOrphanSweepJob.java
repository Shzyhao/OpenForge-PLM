package com.openforge.knowledge.job;

import com.openforge.knowledge.service.EmbeddingClient;
import com.openforge.knowledge.service.VectorStore;
import io.micrometer.core.instrument.Metrics;
import lombok.extern.slf4j.Slf4j;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 向量孤儿清扫（v1.27 P2#10）：purgeItem 的向量移除是 best-effort，失败后向量存储侧永久残留。
 * 每周对账：向量存储全部 id vs knowledge_item.vector_id 引用集——删除无引用的孤儿向量。
 * 反向差集（悬空引用：在用条目的 vector_id 为空或在存储中不存在）自 2026-11-29 起补嵌——
 * 此前只报告不处理，而向量是条目内容的派生物、重嵌幂等无副作用；从内存实现切到 pgvector
 * （或内存实现每次重启）后，存量条目会永久检索不到，唯有补嵌能恢复。
 * 内存实现为重启自清（列举未实现时整轮跳过），pgvector 实现为收益主体。
 * 单实例语义：knowledge 服务不水平扩缩（对齐 auth/LogRetentionJob 先例）。
 */
@Slf4j
@Component
public class VectorOrphanSweepJob {

    /** 单轮补嵌上限：嵌入可能经 AI 网关，控制单轮耗时与调用量；余量下周继续 */
    static final int REEMBED_BATCH = 500;

    private final VectorStore vectorStore;
    private final JdbcTemplate jdbc;
    private final EmbeddingClient embeddingClient;

    public VectorOrphanSweepJob(VectorStore vectorStore, JdbcTemplate jdbc, EmbeddingClient embeddingClient) {
        this.vectorStore = vectorStore;
        this.jdbc = jdbc;
        this.embeddingClient = embeddingClient;
    }

    @Scheduled(cron = "${openforge.knowledge.orphan-sweep-cron:0 30 4 * * SUN}")
    public void sweep() {
        List<String> ids;
        try {
            ids = vectorStore.listAllIds();
        } catch (UnsupportedOperationException e) {
            log.debug("向量存储不支持列举，孤儿清扫跳过");
            return;
        } catch (Exception e) {
            log.warn("向量存储列举失败，本轮孤儿清扫跳过: {}", e.getMessage());
            return;
        }
        Set<String> referenced = new HashSet<>(jdbc.queryForList(
                "SELECT vector_id FROM knowledge_item WHERE vector_id IS NOT NULL", String.class));
        int removed = 0;
        for (String id : ids) {
            if (referenced.contains(id)) {
                continue;
            }
            try {
                vectorStore.remove(id);
                removed++;
            } catch (Exception e) {
                log.warn("孤儿向量删除失败: vectorId={} — {}", id, e.getMessage());
            }
        }
        long dangling = referenced.stream().filter(r -> !ids.contains(r)).count();
        int reembedded = reembedDangling(new HashSet<>(ids));
        log.info("knowledge 向量孤儿清扫完成: 存储向量={} 引用={} 删除孤儿={} 悬空引用={} 本轮补嵌={}",
                ids.size(), referenced.size(), removed, dangling, reembedded);
        Metrics.counter("openforge_orphan_swept_total", "domain", "knowledge", "side", "vector").increment(removed);
        Metrics.counter("openforge_orphan_dangling_total", "domain", "knowledge").increment(dangling);
        Metrics.counter("openforge_orphan_reembedded_total", "domain", "knowledge").increment(reembedded);
    }

    /** 在用条目中向量缺失者重新嵌入并回写 vector_id（逐条独立，单条失败不影响其余）。 */
    int reembedDangling(Set<String> storedIds) {
        List<Map<String, Object>> active = jdbc.queryForList(
                "SELECT id, tenant_id, vector_id FROM knowledge_item WHERE deleted = 0");
        List<Object[]> dangling = new ArrayList<>();
        for (Map<String, Object> row : active) {
            Object vectorId = row.get("vector_id");
            if (vectorId == null || !storedIds.contains(String.valueOf(vectorId))) {
                dangling.add(new Object[]{row.get("id"), row.get("tenant_id")});
            }
        }
        int reembedded = 0;
        for (Object[] item : dangling.stream().limit(REEMBED_BATCH).toList()) {
            long itemId = ((Number) item[0]).longValue();
            long tenantId = item[1] == null ? com.openforge.common.tenant.TenantContext.DEFAULT_TENANT
                    : ((Number) item[1]).longValue();
            try {
                Map<String, Object> content = jdbc.queryForMap(
                        "SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", itemId);
                String newVectorId = vectorStore.add(tenantId, embeddingClient.embed(
                        content.get("title") + "\n" + content.get("content")));
                // 条目在补嵌期间被并发软删/彻底删除：回写 0 行，新向量成为孤儿由下轮清扫回收
                jdbc.update("UPDATE knowledge_item SET vector_id = ? WHERE id = ? AND deleted = 0", newVectorId, itemId);
                reembedded++;
            } catch (Exception e) {
                log.warn("悬空引用补嵌失败: itemId={} — {}", itemId, e.getMessage());
            }
        }
        return reembedded;
    }
}
