package com.openforge.knowledge.service;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * 索引器的批量请求（2026-12-27 晚批「合并」）：各片按 batch-size 分批送进一次 embedBatchReported，
 * 每片都写进向量库、id 是「基号#序号」；预算为 0 时一片都不调模型。
 */
@ExtendWith(MockitoExtension.class)
class KnowledgeIndexerTest {

    @Mock
    private EmbeddingClient embeddingClient;
    @Mock
    private VectorStore vectorStore;

    private static String lines(int n) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < n; i++) {
            sb.append("段落").append(i).append(" ").append("字".repeat(100)).append('\n');
        }
        return sb.toString();
    }

    @Test
    @DisplayName("各片按 batch-size 分批：每批一次 embedBatchReported，所有片都写进向量库")
    void chunksAreSentInBatches() {
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> {
            List<String> texts = i.getArgument(0);
            List<EmbeddingClient.Embedding> out = new ArrayList<>(texts.size());
            for (String text : texts) {
                out.add(new EmbeddingClient.Embedding(EmbeddingClient.bagOfWords(text), false));
            }
            return out;
        });
        // 每行约 108 字符、8 行 1 片（上限 800 / 重叠 80）：16 行约 3 片；每批 2 片 → [2, 1]
        KnowledgeIndexer indexer = new KnowledgeIndexer(embeddingClient, vectorStore, 800, 80, 32, 60, 2);
        KnowledgeIndexer.Indexed result = indexer.index(7L, "标题", lines(16));

        assertThat(result.totalChunks()).isBetween(2, 4);
        int expectedBatches = (result.totalChunks() + 1) / 2;
        @SuppressWarnings("unchecked")
        ArgumentCaptor<List<String>> batches = ArgumentCaptor.forClass(List.class);
        verify(embeddingClient, times(expectedBatches)).embedBatchReported(batches.capture());
        int sent = batches.getAllValues().stream().mapToInt(List::size).sum();
        assertThat(sent).isEqualTo(result.totalChunks());
        for (List<String> batch : batches.getAllValues()) {
            assertThat(batch.size()).isLessThanOrEqualTo(2);
            assertThat(batch).allSatisfy(t -> assertThat(t).startsWith("标题\n"));
        }
        verify(vectorStore, times(result.totalChunks())).add(anyLong(), anyString(), any(float[].class));
    }

    @Test
    @DisplayName("预算为 0（时间预算用完）：不调模型，所有片用词袋补上、标降级")
    void zeroBudgetSkipsModel() {
        KnowledgeIndexer indexer = new KnowledgeIndexer(embeddingClient, vectorStore, 800, 80, 32, 0, 32);
        KnowledgeIndexer.Indexed result = indexer.index(7L, "标题", lines(8));

        assertThat(result.degraded()).isTrue();
        verify(embeddingClient, times(0)).embedBatchReported(anyList());
        verify(vectorStore, times(result.totalChunks())).add(anyLong(), anyString(), any(float[].class));
    }

    @Test
    @DisplayName("batch-size 非法（0 / 负数）：按 1 处理——每批一片")
    void batchSizeIsClampedToOne() {
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> {
            List<String> texts = i.getArgument(0);
            List<EmbeddingClient.Embedding> out = new ArrayList<>(texts.size());
            for (String text : texts) {
                out.add(new EmbeddingClient.Embedding(EmbeddingClient.bagOfWords(text), false));
            }
            return out;
        });
        KnowledgeIndexer indexer = new KnowledgeIndexer(embeddingClient, vectorStore, 800, 80, 32, 60, 0);
        KnowledgeIndexer.Indexed result = indexer.index(7L, "标题", lines(16));

        assertThat(result.totalChunks()).isBetween(2, 4);
        @SuppressWarnings("unchecked")
        ArgumentCaptor<List<String>> batches = ArgumentCaptor.forClass(List.class);
        verify(embeddingClient, times(result.totalChunks())).embedBatchReported(batches.capture());
        assertThat(batches.getAllValues()).allSatisfy(batch -> assertThat(batch).hasSize(1));
    }

    @Test
    @DisplayName("只有 allowDimensionChange=true（重建索引）才调用 ensureDimension；普通建索引不调用")
    void onlyRebuildMayChangeDimension() {
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> {
            List<String> texts = i.getArgument(0);
            List<EmbeddingClient.Embedding> out = new ArrayList<>(texts.size());
            for (String text : texts) {
                out.add(new EmbeddingClient.Embedding(EmbeddingClient.bagOfWords(text), false));
            }
            return out;
        });
        KnowledgeIndexer indexer = new KnowledgeIndexer(embeddingClient, vectorStore, 800, 80, 32, 60, 32);
        indexer.index(7L, "标题", lines(8));
        verify(vectorStore, never()).ensureDimension(anyInt());

        indexer.index(7L, "标题", lines(8), true);
        verify(vectorStore).ensureDimension(EmbeddingClient.DIM);
    }
}
