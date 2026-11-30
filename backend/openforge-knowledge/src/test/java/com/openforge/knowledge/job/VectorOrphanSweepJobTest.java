package com.openforge.knowledge.job;

import com.openforge.knowledge.service.EmbeddingClient;
import com.openforge.knowledge.service.VectorStore;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * 向量孤儿清扫（v1.27 P2#10 + 2026-11-29 补嵌）：孤儿向量删除照旧；在用条目的向量缺失
 * （为空或在存储中不存在）重新嵌入并回写——此前只报告，内存实现切 pgvector / 重启后存量条目永久检索不到。
 */
@ExtendWith(MockitoExtension.class)
class VectorOrphanSweepJobTest {

    @Mock
    private VectorStore vectorStore;
    @Mock
    private JdbcTemplate jdbc;
    @Mock
    private EmbeddingClient embeddingClient;

    private Map<String, Object> item(long id, long tenantId, String vectorId) {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("id", id);
        row.put("tenant_id", tenantId);
        row.put("vector_id", vectorId);
        return row;
    }

    @Test
    @DisplayName("悬空引用补嵌：向量缺失的在用条目重新嵌入并回写，向量健在的条目不动")
    void reembedsDanglingItemsOnly() {
        when(jdbc.queryForList(
                "SELECT id, tenant_id, vector_id FROM knowledge_item WHERE deleted = 0")).thenReturn(List.of(
                item(1, 7, "v-kept"),
                item(2, 7, "v-lost"),     // 引用存在但存储里没有（内存实现重启 / 切 pgvector 后的存量条目）
                item(3, 8, null),         // 建档时嵌入失败，从未落向量
                item(4, 8, "v-lost")));   // 超出单轮上限的部分（本例上限内）
        when(jdbc.queryForMap("SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 2L))
                .thenReturn(Map.of("title", "变更案例", "content", "法兰加工要点"));
        when(jdbc.queryForMap("SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 3L))
                .thenReturn(Map.of("title", "文档", "content", "装配说明"));
        when(jdbc.queryForMap("SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 4L))
                .thenReturn(Map.of("title", "知识", "content", "正文"));
        when(embeddingClient.embed(anyString())).thenReturn(new float[EmbeddingClient.DIM]);
        when(vectorStore.add(7L, new float[EmbeddingClient.DIM])).thenReturn("v-new-2");
        when(vectorStore.add(8L, new float[EmbeddingClient.DIM])).thenReturn("v-new-8");

        VectorOrphanSweepJob job = new VectorOrphanSweepJob(vectorStore, jdbc, embeddingClient);
        int reembedded = job.reembedDangling(new java.util.HashSet<>(List.of("v-kept")));

        assertThat(reembedded).isEqualTo(3);
        verify(jdbc).update("UPDATE knowledge_item SET vector_id = ? WHERE id = ? AND deleted = 0", "v-new-2", 2L);
        verify(jdbc).update("UPDATE knowledge_item SET vector_id = ? WHERE id = ? AND deleted = 0", "v-new-8", 3L);
        verify(jdbc).update("UPDATE knowledge_item SET vector_id = ? WHERE id = ? AND deleted = 0", "v-new-8", 4L);
        verify(jdbc, never()).queryForMap(
                "SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 1L);
    }

    @Test
    @DisplayName("单条补嵌失败不影响其余条目；单轮处理数不超过上限")
    void failuresAreIsolatedAndBatchIsBounded() {
        List<Map<String, Object>> rows = new java.util.ArrayList<>();
        for (long id = 1; id <= VectorOrphanSweepJob.REEMBED_BATCH + 5; id++) {
            rows.add(item(id, 7, null));
        }
        when(jdbc.queryForList(
                "SELECT id, tenant_id, vector_id FROM knowledge_item WHERE deleted = 0")).thenReturn(rows);
        when(jdbc.queryForMap("SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 1L))
                .thenThrow(new IllegalStateException("row vanished"));
        when(jdbc.queryForMap("SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 2L))
                .thenReturn(Map.of("title", "t", "content", "c"));
        when(embeddingClient.embed(anyString())).thenReturn(new float[EmbeddingClient.DIM]);
        when(vectorStore.add(7L, new float[EmbeddingClient.DIM])).thenReturn("v-ok");

        VectorOrphanSweepJob job = new VectorOrphanSweepJob(vectorStore, jdbc, embeddingClient);
        int reembedded = job.reembedDangling(new java.util.HashSet<>());

        // 上限 500 条进入处理，其中第 1 条读取失败被隔离，其余成功
        assertThat(reembedded).isEqualTo(VectorOrphanSweepJob.REEMBED_BATCH - 1);
    }
}
