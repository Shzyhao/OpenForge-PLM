package com.openforge.knowledge.job;

import com.openforge.knowledge.service.EmbeddingClient;
import com.openforge.knowledge.service.KnowledgeIndexer;
import com.openforge.knowledge.service.VectorStore;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.startsWith;
import static org.mockito.Mockito.lenient;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * 向量孤儿清扫（v1.27 P2#10 + 2026-11-29 补嵌）：孤儿向量删除照旧；在用条目的向量缺失
 * （为空或在存储中一片都没有）重新嵌入并回写——此前只报告，内存实现切 pgvector / 重启后存量条目永久检索不到。
 * 2026-12-27 分片起，条目的向量成组（基号 + 「基号#序号」的分片）：对账两边都按基号比；
 * 健在的口径是「基号下有第 0 片」（分片之前建的条目：基号那一个向量）——缺第 0 片的残组按悬空补嵌。
 */
@ExtendWith(MockitoExtension.class)
class VectorOrphanSweepJobTest {

    private static final String UPDATE_VECTOR =
            "UPDATE knowledge_item SET vector_id = ? WHERE id = ? AND deleted = 0";

    @Mock
    private VectorStore vectorStore;
    @Mock
    private JdbcTemplate jdbc;
    @Mock
    private EmbeddingClient embeddingClient;

    @BeforeEach
    void realIndexerOverMocks() {
        // 宽松打桩（各片合并成一次批量请求）：有的用例会把它改写成「调模型失败」，这一条桩在那条用例里用不上
        lenient().when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> {
            List<String> texts = i.getArgument(0);
            List<EmbeddingClient.Embedding> out = new ArrayList<>(texts.size());
            for (int j = 0; j < texts.size(); j++) {
                out.add(new EmbeddingClient.Embedding(new float[EmbeddingClient.DIM], false));
            }
            return out;
        });
    }

    private Map<String, Object> item(long id, long tenantId, String vectorId) {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("id", id);
        row.put("tenant_id", tenantId);
        row.put("vector_id", vectorId);
        return row;
    }

    private KnowledgeIndexer indexer() {
        return new KnowledgeIndexer(embeddingClient, vectorStore, 800, 80, 32, 60, 32);
    }

    @Test
    @DisplayName("悬空引用补嵌：向量缺失的在用条目重新嵌入并回写新的基号（第一片的向量 id 是「基号#0」），向量健在的条目不动")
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

        VectorOrphanSweepJob job = new VectorOrphanSweepJob(vectorStore, jdbc, indexer());
        int reembedded = job.reembedDangling(new HashSet<>(List.of("v-kept")));

        assertThat(reembedded).isEqualTo(3);
        // 三条各建了一组新向量：基号互不相同，每组的向量 id 是「基号#0」（正文短、只有一片）
        ArgumentCaptor<String> written = ArgumentCaptor.forClass(String.class);
        ArgumentCaptor<String> stored = ArgumentCaptor.forClass(String.class);
        verify(jdbc, times(3)).update(eq(UPDATE_VECTOR), written.capture(), any(Long.class));
        verify(vectorStore, times(3)).add(anyLong(), stored.capture(), any(float[].class));
        for (int i = 0; i < 3; i++) {
            assertThat(stored.getAllValues().get(i)).isEqualTo(written.getAllValues().get(i) + "#0");
        }
        assertThat(written.getAllValues()).doesNotHaveDuplicates();
        verify(jdbc).update(UPDATE_VECTOR, written.getAllValues().get(0), 2L);
        verify(jdbc).update(UPDATE_VECTOR, written.getAllValues().get(1), 3L);
        verify(jdbc).update(UPDATE_VECTOR, written.getAllValues().get(2), 4L);
        verify(vectorStore).add(eq(7L), eq(written.getAllValues().get(0) + "#0"), any(float[].class));
        verify(vectorStore).add(eq(8L), eq(written.getAllValues().get(1) + "#0"), any(float[].class));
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

        VectorOrphanSweepJob job = new VectorOrphanSweepJob(vectorStore, jdbc, indexer());
        int reembedded = job.reembedDangling(new HashSet<>());

        // 上限 500 条进入处理，其中第 1 条读取失败被隔离，其余成功
        assertThat(reembedded).isEqualTo(VectorOrphanSweepJob.REEMBED_BATCH - 1);
    }

    @Test
    @DisplayName("整轮清扫：存储里的分片向量按基号认领——条目引用的基号下的分片不算孤儿；别的基号的分片与没有引用的旧单向量照删；基号下一片都没有的条目补嵌")
    void sweepClaimsChunksByBaseAndRemovesOrphans() {
        when(vectorStore.listAllIds()).thenReturn(List.of(
                "base-a#0", "base-a#1", "base-a#2",   // 条目 1 的三个分片
                "legacy-plain",                        // 分片之前建的条目 2：单向量，id 就是基号
                "orphan#3", "orphan#0",                // 建到一半失败的一组：没有条目引用 orphan
                "nobody"));                            // 分片之前的孤儿单向量
        when(jdbc.queryForList("SELECT vector_id FROM knowledge_item WHERE vector_id IS NOT NULL", String.class))
                .thenReturn(List.of("base-a", "legacy-plain", "base-b"));
        when(jdbc.queryForList(
                "SELECT id, tenant_id, vector_id FROM knowledge_item WHERE deleted = 0")).thenReturn(List.of(
                item(1, 7, "base-a"),
                item(2, 7, "legacy-plain"),
                item(3, 7, "base-b")));   // 引用的基号在存储里一片都没有：悬空
        when(jdbc.queryForMap("SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 3L))
                .thenReturn(Map.of("title", "补嵌", "content", "正文"));

        new VectorOrphanSweepJob(vectorStore, jdbc, indexer()).sweep();

        verify(vectorStore).remove("orphan#3");
        verify(vectorStore).remove("orphan#0");
        verify(vectorStore).remove("nobody");
        verify(vectorStore, never()).remove(startsWith("base-a"));
        verify(vectorStore, never()).remove("legacy-plain");
        // 只有悬空的条目 3 补嵌
        verify(jdbc, times(1)).update(eq(UPDATE_VECTOR), anyString(), any(Long.class));
        verify(jdbc).update(eq(UPDATE_VECTOR), anyString(), eq(3L));
        verify(jdbc, never()).queryForMap(
                "SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 1L);
        verify(jdbc, never()).queryForMap(
                "SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 2L);
    }

    @Test
    @DisplayName("悬空判断按基号：分片条目有第 0 片、分片之前的单向量条目有基号那一个向量，就不算悬空；一片都没有才算")
    void danglingIsJudgedByBase() {
        when(jdbc.queryForList(
                "SELECT id, tenant_id, vector_id FROM knowledge_item WHERE deleted = 0")).thenReturn(List.of(
                item(1, 7, "base-a"),    // 存储里有它的分片（基号#序号）：不算悬空
                item(2, 7, "base-none"), // 一片都没有：悬空
                item(3, 7, "legacy")));  // 分片之前的单向量

        when(jdbc.queryForMap("SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 2L))
                .thenReturn(Map.of("title", "t", "content", "c"));

        VectorOrphanSweepJob job = new VectorOrphanSweepJob(vectorStore, jdbc, indexer());
        int reembedded = job.reembedDangling(new HashSet<>(List.of("base-a#0", "base-a#1", "legacy")));   // 存储里的原始向量 id

        assertThat(reembedded).isEqualTo(1);
        verify(jdbc).update(eq(UPDATE_VECTOR), anyString(), eq(2L));
        verify(jdbc, never()).queryForMap(
                "SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 1L);
        verify(jdbc, never()).queryForMap(
                "SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 3L);
    }

    @Test
    @DisplayName("残组算悬空：条目引用的基号下只有后面的片、没有第 0 片（清扫撞上建索引的窗口、把先写的片当孤儿删了），整组重建")
    void halfGroupWithoutFirstChunkIsDangling() {
        when(jdbc.queryForList(
                "SELECT id, tenant_id, vector_id FROM knowledge_item WHERE deleted = 0")).thenReturn(List.of(
                item(1, 7, "base-c")));   // 存储里只剩 base-c#4 / base-c#5：先写的第 0~3 片被上一轮清扫当孤儿删了
        when(jdbc.queryForMap("SELECT title, content FROM knowledge_item WHERE id = ? AND deleted = 0", 1L))
                .thenReturn(Map.of("title", "残组", "content", "正文"));

        VectorOrphanSweepJob job = new VectorOrphanSweepJob(vectorStore, jdbc, indexer());
        int reembedded = job.reembedDangling(new HashSet<>(List.of("base-c#4", "base-c#5")));

        assertThat(reembedded).isEqualTo(1);
        // 回写的是新的基号（新的一组从「新基号#0」起），残片的基号不再被引用、下轮当孤儿回收
        ArgumentCaptor<Object> written = ArgumentCaptor.forClass(Object.class);
        verify(jdbc).update(eq(UPDATE_VECTOR), written.capture(), eq(1L));
        assertThat(String.valueOf(written.getValue())).isNotEqualTo("base-c");
        verify(vectorStore).add(eq(7L), eq(written.getValue() + "#0"), any(float[].class));
    }

    @Test
    @DisplayName("调模型的时间预算用完：余下的片不再调模型（直接退回词袋），结果标降级；预算 0 即一片都不调")
    void stopsCallingModelWhenTimeBudgetRunsOut() {
        KnowledgeIndexer noBudget = new KnowledgeIndexer(embeddingClient, vectorStore, 800, 80, 32, 0, 32);
        KnowledgeIndexer.Indexed result = noBudget.index(7L, "标题", "字".repeat(100) + "\n" + "词".repeat(100));

        assertThat(result.indexedChunks()).isEqualTo(1);
        assertThat(result.degraded()).isTrue();
        verify(embeddingClient, never()).embedBatchReported(anyList());
        // 片照旧写进了向量库（退回词袋的片也要能被离线词袋检索到）
        verify(vectorStore, times(1)).add(anyLong(), anyString(), any(float[].class));
    }

    @Test
    @DisplayName("模型连着失败（每批一片时）：连着 3 片不通后，余下的片不再调模型（直接退回词袋），结果标降级")
    void stopsCallingModelAfterConsecutiveFailures() {
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> {
            List<String> texts = i.getArgument(0);
            List<EmbeddingClient.Embedding> out = new ArrayList<>(texts.size());
            for (int j = 0; j < texts.size(); j++) {
                out.add(new EmbeddingClient.Embedding(new float[EmbeddingClient.DIM], true));
            }
            return out;
        });
        // 每批 1 片：短正文 1 片失败（1 < 3，照常调了模型）
        KnowledgeIndexer oneByOne = new KnowledgeIndexer(embeddingClient, vectorStore, 800, 80, 32, 60, 1);
        KnowledgeIndexer.Indexed shortResult = oneByOne.index(7L, "标题", "字".repeat(100) + "\n" + "词".repeat(100));
        assertThat(shortResult.indexedChunks()).isEqualTo(1);
        // 长正文：凑够 3 片连续失败后，第 4 片起不再调模型
        StringBuilder longText = new StringBuilder();
        for (int i = 0; i < 40; i++) {
            longText.append("字".repeat(100)).append('\n');
        }
        KnowledgeIndexer.Indexed result = oneByOne.index(7L, "标题", longText.toString());
        assertThat(result.totalChunks()).isGreaterThan(KnowledgeIndexer.FAIL_FAST_AFTER);
        verify(embeddingClient, times(KnowledgeIndexer.FAIL_FAST_AFTER + 1)).embedBatchReported(anyList());
        assertThat(result.degraded()).isTrue();
        // 片数照旧全部写进了向量库（退回词袋的片也要能被离线词袋检索到）
        verify(vectorStore, times(result.totalChunks() + shortResult.totalChunks())).add(anyLong(), anyString(), any(float[].class));
    }

    @Test
    @DisplayName("批量请求失败（默认每批 32 片）：一批里的片全算失败、后面的片不再调模型，整条退回词袋")
    void oneFailedBatchStopsFurtherModelCalls() {
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> {
            List<String> texts = i.getArgument(0);
            List<EmbeddingClient.Embedding> out = new ArrayList<>(texts.size());
            for (int j = 0; j < texts.size(); j++) {
                out.add(new EmbeddingClient.Embedding(new float[EmbeddingClient.DIM], true));
            }
            return out;
        });
        // 100 行、每行 100 字符：约 13 片；每批 4 片——首批 4 片全失败（4 ≥ 3）就不再调后面的批次
        StringBuilder text = new StringBuilder();
        for (int i = 0; i < 100; i++) {
            text.append("字".repeat(100)).append('\n');
        }
        KnowledgeIndexer batched = new KnowledgeIndexer(embeddingClient, vectorStore, 800, 80, 32, 60, 4);
        KnowledgeIndexer.Indexed result = batched.index(7L, "标题", text.toString());

        assertThat(result.totalChunks()).isGreaterThan(8);
        verify(embeddingClient, times(1)).embedBatchReported(anyList());
        assertThat(result.degraded()).isTrue();
        verify(vectorStore, times(result.totalChunks())).add(anyLong(), anyString(), any(float[].class));
    }
}
