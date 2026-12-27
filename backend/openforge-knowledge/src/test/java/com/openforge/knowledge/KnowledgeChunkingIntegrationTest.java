package com.openforge.knowledge;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.knowledge.dto.SearchHit;
import com.openforge.knowledge.entity.KnowledgeItem;
import com.openforge.knowledge.service.EmbeddingClient;
import com.openforge.knowledge.service.KnowledgeIndexer;
import com.openforge.knowledge.service.KnowledgeService;
import com.openforge.knowledge.service.TextChunker;
import com.openforge.knowledge.service.VectorIds;
import com.openforge.knowledge.service.VectorStore;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PermissionView;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;

/**
 * 语义索引分片（2026-12-27）：长正文按片算向量，每片都在模型输入上限以内；片数超过上限的部分不进语义索引、
 * 在响应里报出来；检索命中同一条目的多个分片时归并成一条；编辑 / 彻底删除按基号整组替换 / 移除。
 * 本类把 EmbeddingClient 换成「离线词袋」桩（每片的向量 = 这片文字的词袋），检索可以按片里的独有词命中。
 * 跨测试类共享 H2：本类建的条目用完即清（软删 + 彻底删除）。
 */
@SpringBootTest
@AutoConfigureMockMvc
class KnowledgeChunkingIntegrationTest {

    private static final ObjectMapper JSON = com.fasterxml.jackson.databind.json.JsonMapper.builder().build();
    private static final int CHUNK_SIZE = 800;
    private static final int MAX_CHUNKS = 32;

    @Autowired
    private MockMvc mockMvc;
    @Autowired
    private KnowledgeService knowledgeService;
    @Autowired
    private VectorStore vectorStore;
    @Autowired
    private com.openforge.knowledge.mapper.KnowledgeItemMapper itemMapper;
    @Autowired
    private JdbcTemplate jdbc;
    @MockBean
    private PermissionQueryClient permissionQueryClient;
    @MockBean
    private EmbeddingClient embeddingClient;

    private final List<Long> created = new ArrayList<>();

    @AfterEach
    void purgeCreated() {
        for (Long id : created) {
            try {
                knowledgeService.deleteItem(id);
            } catch (com.openforge.common.api.BizException ignored) {
                // 已在回收站
            }
            try {
                knowledgeService.purgeItem(id);
            } catch (com.openforge.common.api.BizException ignored) {
                // 用例里已经彻底删除的
            }
        }
    }

    /**
     * 每段一行：行首是这一段独有的词（段号，重复 8 次——词袋向量里才压得过填充字符），后面接互不相同的填充字符。
     * 填充字符不重复：同一个字重复几百次的话，它在片的向量里占大头，独有词的权重被压到检索阈值（0.01）以下。
     */
    private static String paragraphs(int n) {
        StringBuilder sb = new StringBuilder();
        int seq = 0;
        for (int i = 1; i <= n; i++) {
            sb.append(String.format("para%04d ", i).repeat(8));
            for (int j = 0; j < 60; j++) {
                sb.append((char) (0x4E00 + ((seq++ * 37) % 20902)));
            }
            sb.append('\n');
        }
        return sb.toString();
    }

    /** 桩 = 离线词袋：每片的向量就是送进来的这段文字的词袋（一次批量请求里按输入顺序逐段返回），查询向量是查询词的词袋。 */
    private void offlineBagOfWords() {
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> {
            List<String> texts = i.getArgument(0);
            List<EmbeddingClient.Embedding> out = new ArrayList<>(texts.size());
            for (String text : texts) {
                out.add(new EmbeddingClient.Embedding(EmbeddingClient.bagOfWords(text), false));
            }
            return out;
        });
        when(embeddingClient.embed(anyString())).thenAnswer(i -> EmbeddingClient.bagOfWords(i.getArgument(0)));
    }

    /** 向量库里属于某个基号的全部向量 id。 */
    private List<String> groupIds(String baseId) {
        return vectorStore.listAllIds().stream().filter(id -> VectorIds.base(id).equals(baseId)).toList();
    }

    private KnowledgeItem tracked(KnowledgeItem item) {
        created.add(item.getId());
        return item;
    }

    private void mockPerms(long userId, String... perms) {
        when(permissionQueryClient.fetch(org.mockito.ArgumentMatchers.eq(userId)))
                .thenReturn(new PermissionView(userId, "USER", List.of("USER"), List.of(perms)));
    }

    private ResultActions upload(String filename, String content) throws Exception {
        return mockMvc.perform(multipart("/api/v1/knowledge/items/upload")
                .file(new MockMultipartFile("file", filename, "application/octet-stream",
                        content.getBytes(StandardCharsets.UTF_8)))
                .header("X-User-Id", 1));
    }

    /** 从建条目的响应里取 id 并登记（收尾清理）。调用方先把断言挂在同一个 ResultActions 上。 */
    private long idOf(ResultActions result) throws Exception {
        long id = JSON.readTree(result.andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8))
                .path("data").path("id").asLong();
        created.add(id);
        return id;
    }

    private KnowledgeItem reloaded(long id) {
        return itemMapper.selectById(id);
    }

    @Test
    @DisplayName("长正文按片建索引：各片合并成一次批量请求（每片不超过上限、片首带标题）；向量库里基号#0 … 基号#n-1 齐全；靠后的段落也进了索引")
    void everyChunkIsIndexedWithinLimit() {
        offlineBagOfWords();
        String content = paragraphs(60);
        List<String> expected = TextChunker.split(content, CHUNK_SIZE, 80);
        assertThat(expected.size()).as("60 段、每段约 130 字符：首片 6 行、之后每片 5 行，约 12 片").isBetween(8, 16);

        KnowledgeItem item = tracked(knowledgeService.create("分片索引", content, "分片", null, null, 1L));

        // 默认每批 32 片 = 单条目上限：12 片一次请求送完（2026-12-27 晚批「合并」）
        @SuppressWarnings("unchecked")
        ArgumentCaptor<List<String>> batches = ArgumentCaptor.forClass(List.class);
        verify(embeddingClient, times(1)).embedBatchReported(batches.capture());
        List<String> texts = batches.getValue();
        assertThat(texts).hasSize(expected.size());
        for (int k = 0; k < expected.size(); k++) {
            String text = texts.get(k);
            assertThat(text).isEqualTo("分片索引\n" + expected.get(k));
            assertThat(text.length()).isLessThanOrEqualTo("分片索引".length() + 1 + CHUNK_SIZE);
        }
        String base = item.getVectorId();
        assertThat(groupIds(base)).hasSize(expected.size())
                .contains(VectorIds.chunk(base, 0), VectorIds.chunk(base, expected.size() - 1));
        assertThat(item.getEmbeddingDegraded()).isNull();
        assertThat(item.getEmbeddingTruncated()).isNull();
        assertThat(item.getEmbeddingIndexedChunks()).isNull();

        // 此前整段正文只出一个向量：第 59 段的独有词按片命中这一条，且只出一条（多个分片命中同一本条目时归并）。
        // 只断言「排第一且只出一条」：词袋是 256 维哈希，别的条目与查询词撞桶是正常的
        List<SearchHit> hits = knowledgeService.search("para0059", 5);
        assertThat(hits.get(0).title()).isEqualTo("分片索引");
        assertThat(hits.stream().filter(h -> h.itemId().equals(item.getId())).count()).isEqualTo(1);
    }

    @Test
    @DisplayName("正文超过分片上限：只给前 32 片建索引（一次批量请求送 32 片），响应带 embeddingTruncated=true 与两个片数；短正文不带这些键")
    void contentBeyondMaxChunksIsTruncatedAndReported() throws Exception {
        mockPerms(1L, "knowledge:manage", "knowledge:view");
        offlineBagOfWords();
        String content = paragraphs(3000);   // 约 30 万字符、约 430 片，远超上限
        int total = TextChunker.split(content, CHUNK_SIZE, 80).size();
        assertThat(total).isGreaterThan(MAX_CHUNKS);

        long uploaded = idOf(upload("长文档.md", content)
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.embeddingTruncated").value(true))
                .andExpect(jsonPath("$.data.embeddingIndexedChunks").value(MAX_CHUNKS))
                .andExpect(jsonPath("$.data.embeddingTotalChunks").value(total))
                .andExpect(jsonPath("$.data.embeddingDegraded").doesNotExist()));
        verify(embeddingClient, times(1)).embedBatchReported(argThat(texts -> texts.size() == MAX_CHUNKS));
        assertThat(groupIds(reloaded(uploaded).getVectorId())).hasSize(MAX_CHUNKS);

        // 编辑成另一篇长文档：同样截断、同样报出来
        mockMvc.perform(put("/api/v1/knowledge/items/" + uploaded).header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(java.util.Map.of("title", "长文档（改）", "content", paragraphs(2500)))))
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.embeddingTruncated").value(true))
                .andExpect(jsonPath("$.data.embeddingIndexedChunks").value(MAX_CHUNKS))
                .andExpect(jsonPath("$.data.embeddingTotalChunks")
                        .value(TextChunker.split(paragraphs(2500), CHUNK_SIZE, 80).size()));

        // 短正文：没截断就不带这些键（契约形状不变）
        idOf(mockMvc.perform(post("/api/v1/knowledge/items").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(java.util.Map.of("title", "短正文", "content", "就一句话"))))
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.embeddingTruncated").doesNotExist())
                .andExpect(jsonPath("$.data.embeddingIndexedChunks").doesNotExist())
                .andExpect(jsonPath("$.data.embeddingTotalChunks").doesNotExist()));
        idOf(upload("短文档.md", "就一句话")
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.embeddingTruncated").doesNotExist()));
        // 列表响应里也不带（不落库）
        mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                        .get("/api/v1/knowledge/items?page=1&pageSize=200").header("X-User-Id", 1))
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.list[?(@.embeddingTruncated)]").isEmpty());
    }

    @Test
    @DisplayName("检索归并：命中同一条目的多个分片只出一条（留得分最高的那片）；多条条目各出一条、按得分排")
    void searchMergesChunksOfTheSameItem() {
        offlineBagOfWords();
        // 两个互不相干的词（英文按整个单词入袋，没有公共的字符 / 双字组）：带甲词的片才与查询有交
        String tokenA = "zbdhqj";
        String tokenB = "xkfwpl";
        KnowledgeItem longItem = tracked(knowledgeService.create("长条目", paragraphs(60) + (tokenA + " ").repeat(8) + "\n", null, null, null, 1L));
        KnowledgeItem other = tracked(knowledgeService.create("别的条目", (tokenB + " ").repeat(3), null, null, null, 1L));

        // 长条目的最后一个分片带着甲词（相邻分片的重叠可能让上一片也命中）：同一条目的多个分片归并成一条、排第一。
        // 只断言「排第一且只出一条」：词袋是 256 维哈希，别的条目与查询词撞桶是正常的
        List<SearchHit> hits = knowledgeService.search(tokenA, 5);
        assertThat(hits.get(0).title()).isEqualTo("长条目");
        assertThat(hits.get(0).itemId()).isEqualTo(longItem.getId());
        assertThat(hits.stream().filter(h -> h.itemId().equals(longItem.getId())).count()).isEqualTo(1);

        // topK=1：只出得分最高的那一条（候选多取一些再归并，不会被同一条目的多个分片占满名额）
        assertThat(knowledgeService.search(tokenA, 1)).extracting(SearchHit::title).containsExactly("长条目");
        assertThat(knowledgeService.search(tokenB, 5).get(0).itemId()).isEqualTo(other.getId());
    }

    @Test
    @DisplayName("一条长文档的多片把候选占满时：候选翻倍再取，照样凑满 topK 条（归并后不够数不就此打住）")
    void searchKeepsFillingWhenOneItemsChunksDominate() {
        offlineBagOfWords();
        String token = "kbzqwx";
        // 长文档：9 行、每行 740 个字符（超过「一片 800、重叠 80」下两行同片的门槛）——一行一片，每片都带 40 遍查询词、
        // 得分高于短条目；填充字符互不相同（重复的填充字会在向量里占大头，见 paragraphs 的注释）
        StringBuilder doc = new StringBuilder();
        int seq = 0;
        for (int i = 0; i < 9; i++) {
            doc.append((token + " ").repeat(40));
            for (int j = 0; j < 460; j++) {
                doc.append((char) (0x4E00 + ((seq++ * 37) % 20902)));
            }
            doc.append('\n');
        }
        KnowledgeItem longDoc = tracked(knowledgeService.create("长文档", doc.toString(), null, null, null, 1L));
        assertThat(groupIds(longDoc.getVectorId())).hasSize(9);
        StringBuilder shortText = new StringBuilder((token + " ").repeat(16));
        for (int j = 0; j < 200; j++) {
            shortText.append((char) (0x4E00 + ((seq++ * 37) % 20902)));
        }
        KnowledgeItem shortItem = tracked(knowledgeService.create("带词的短条目", shortText.toString(), null, null, null, 1L));
        tracked(knowledgeService.create("不相干的条目", paragraphs(3), null, null, null, 1L));

        // topK=2：第一轮候选 8 个全是长文档的分片，归并后只有 1 条——扩大候选再取一轮，短条目才出得来
        List<SearchHit> hits = knowledgeService.search(token, 2);
        assertThat(hits).hasSize(2);
        assertThat(hits.get(0).itemId()).isEqualTo(longDoc.getId());
        assertThat(hits.get(1).itemId()).isEqualTo(shortItem.getId());
    }

    @Test
    @DisplayName("分片之前建的条目（单向量、id 没有序号后缀）：基号就是它自己，照样检索得到")
    void legacySingleVectorItemIsStillFound() {
        offlineBagOfWords();
        KnowledgeItem legacy = tracked(knowledgeService.create("旧的单向量条目", "legacyword legacyword", null, null, null, 1L));
        // 抹成分片之前的形态：条目行记一个没有序号后缀的 id，向量库里只有它自己
        jdbc.update("UPDATE knowledge_item SET vector_id = ? WHERE id = ?", "legacy-vec", legacy.getId());
        vectorStore.removeGroup(legacy.getVectorId());
        vectorStore.add(com.openforge.common.tenant.TenantContext.getTenantId(), "legacy-vec",
                EmbeddingClient.bagOfWords("旧的单向量条目\nlegacyword legacyword"));

        // 共享 H2 上还可能有别的测试类留下的条目（词袋 256 维哈希撞桶可得正分），不假设结果只有自己：
        // 旧条目必须被找到且排在第一位
        List<SearchHit> legacyHits = knowledgeService.search("legacyword", 5);
        assertThat(legacyHits).isNotEmpty();
        assertThat(legacyHits.get(0).itemId()).isEqualTo(legacy.getId());
        assertThat(legacyHits.get(0).title()).isEqualTo("旧的单向量条目");
    }

    @Test
    @DisplayName("编辑换整组、彻底删除清整组：旧基号的分片一片不剩、新基号的分片齐全；只改标签不重算")
    void editReplacesWholeGroupAndPurgeRemovesIt() {
        offlineBagOfWords();
        KnowledgeItem item = tracked(knowledgeService.create("整组替换", paragraphs(60), "a", null, null, 1L));
        String oldBase = item.getVectorId();
        assertThat(groupIds(oldBase)).hasSize(TextChunker.split(paragraphs(60), CHUNK_SIZE, 80).size());

        KnowledgeItem updated = knowledgeService.updateItem(item.getId(), "整组替换", paragraphs(20), "a");
        String newBase = updated.getVectorId();
        assertThat(newBase).isNotEqualTo(oldBase);
        assertThat(groupIds(oldBase)).isEmpty();
        assertThat(groupIds(newBase)).hasSize(TextChunker.split(paragraphs(20), CHUNK_SIZE, 80).size());

        // 只改标签：向量原样保留（基号不变、片数不变）
        KnowledgeItem tagsOnly = knowledgeService.updateItem(item.getId(), "整组替换", paragraphs(20), "b");
        assertThat(tagsOnly.getVectorId()).isEqualTo(newBase);
        assertThat(groupIds(newBase)).hasSize(TextChunker.split(paragraphs(20), CHUNK_SIZE, 80).size());

        knowledgeService.deleteItem(item.getId());
        knowledgeService.purgeItem(item.getId());
        assertThat(groupIds(newBase)).isEmpty();
    }

    @Test
    @DisplayName("模型调不通（网络 / 限流）：批量请求整批退回词袋、整条标降级，片数照旧全部写进向量库")
    void stopsCallingModelWhenItKeepsFailing() {
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> {
            List<String> texts = i.getArgument(0);
            List<EmbeddingClient.Embedding> out = new ArrayList<>(texts.size());
            for (int j = 0; j < texts.size(); j++) {
                out.add(new EmbeddingClient.Embedding(new float[EmbeddingClient.DIM], true));
            }
            return out;
        });
        int chunks = TextChunker.split(paragraphs(60), CHUNK_SIZE, 80).size();
        assertThat(chunks).isGreaterThan(KnowledgeIndexer.FAIL_FAST_AFTER);

        KnowledgeItem item = tracked(knowledgeService.create("模型不通", paragraphs(60), null, null, null, 1L));

        // 各片一次批量请求送完（12 片 < 默认每批 32 片）：一批失败即整条退回词袋
        verify(embeddingClient, times(1)).embedBatchReported(argThat(texts -> texts.size() == chunks));
        assertThat(item.getEmbeddingDegraded()).isTrue();
        assertThat(groupIds(item.getVectorId())).hasSize(chunks);
    }
}
