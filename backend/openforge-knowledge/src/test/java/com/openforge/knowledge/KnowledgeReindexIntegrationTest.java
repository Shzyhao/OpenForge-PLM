package com.openforge.knowledge;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.knowledge.dto.SearchHit;
import com.openforge.knowledge.entity.KnowledgeItem;
import com.openforge.knowledge.mapper.KnowledgeItemMapper;
import com.openforge.knowledge.service.EmbeddingClient;
import com.openforge.knowledge.service.KnowledgeService;
import com.openforge.knowledge.service.VectorIds;
import com.openforge.knowledge.service.VectorStore;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PermissionView;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 重建全部索引（2026-12-27 晚批 + 独立审查处置）：异步执行（POST 立即返回 running=true，GET 同一路径轮询状态 / 计数）、
 * 分片之前建的整段单向量条目重建出分片组、旧向量移除、按原内容检索得到；计数 degraded / truncated；要 knowledge:manage；
 * 在途守卫挡住并发；期间被编辑 / 删除（条件更新落空）不覆盖别人的新索引、新的一组向量移除；单条异常不影响其余；旧 vector_id 为空走 isNull。
 * 本类把 EmbeddingClient 换成「离线词袋」桩、PermissionQueryClient 换成可控权限；共享 H2 上本类建的条目用完即清。
 */
@SpringBootTest
@AutoConfigureMockMvc
class KnowledgeReindexIntegrationTest {

    private static final ObjectMapper JSON = com.fasterxml.jackson.databind.json.JsonMapper.builder().build();

    @Autowired
    private MockMvc mockMvc;
    @Autowired
    private KnowledgeService knowledgeService;
    @Autowired
    private KnowledgeItemMapper itemMapper;
    @Autowired
    private VectorStore vectorStore;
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

    private KnowledgeItem tracked(KnowledgeItem item) {
        created.add(item.getId());
        return item;
    }

    private void mockPerms(long userId, String... perms) {
        when(permissionQueryClient.fetch(eq(userId)))
                .thenReturn(new PermissionView(userId, "USER", List.of("USER"), List.of(perms)));
    }

    private static List<EmbeddingClient.Embedding> bagOfWords(List<String> texts, boolean degraded) {
        List<EmbeddingClient.Embedding> out = new ArrayList<>(texts.size());
        for (String text : texts) {
            out.add(new EmbeddingClient.Embedding(EmbeddingClient.bagOfWords(text), degraded));
        }
        return out;
    }

    private void offlineBagOfWords() {
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> bagOfWords(i.getArgument(0), false));
        when(embeddingClient.embed(anyString())).thenAnswer(i -> EmbeddingClient.bagOfWords(i.getArgument(0)));
    }

    private List<String> groupIds(String baseId) {
        return vectorStore.listAllIds().stream().filter(id -> VectorIds.base(id).equals(baseId)).toList();
    }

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

    private JsonNode startReindex(long userId) throws Exception {
        String body = mockMvc.perform(post("/api/v1/knowledge/reindex").header("X-User-Id", userId))
                .andExpect(jsonPath("$.code").value(0))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        return JSON.readTree(body).path("data");
    }

    /** 轮询 GET 状态直到 running=false（最多 15 秒），返回最终计数。 */
    private JsonNode awaitReindexDone(long userId) throws Exception {
        long deadline = System.currentTimeMillis() + 15_000;
        while (System.currentTimeMillis() < deadline) {
            String body = mockMvc.perform(get("/api/v1/knowledge/reindex").header("X-User-Id", userId))
                    .andExpect(jsonPath("$.code").value(0))
                    .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
            JsonNode data = JSON.readTree(body).path("data");
            if (!data.path("running").asBoolean()) {
                return data;
            }
            Thread.sleep(20);
        }
        throw new AssertionError("索引重建 15 秒内没有结束");
    }

    @Test
    @DisplayName("重建全部索引：POST 立即返回 running=true；完成后分片前建的单向量条目重建出分片组、旧向量移除、按原内容检索得到")
    void rebuildsLegacySingleVectorItem() throws Exception {
        mockPerms(1L, "knowledge:manage", "knowledge:view");
        offlineBagOfWords();
        KnowledgeItem item = tracked(knowledgeService.create("索引重建旧条目", "legacyword legacyword", null, null, null, 1L));
        // 抹成分片之前的形态：条目行记一个没有序号后缀的 id，向量库里只有它自己
        String legacy = "legacy-reindex-" + item.getId();
        vectorStore.removeGroup(item.getVectorId());
        jdbc.update("UPDATE knowledge_item SET vector_id = ? WHERE id = ?", legacy, item.getId());
        vectorStore.add(com.openforge.common.tenant.TenantContext.DEFAULT_TENANT, legacy,
                EmbeddingClient.bagOfWords("索引重建旧条目\nlegacyword legacyword"));

        JsonNode started = startReindex(1L);
        assertThat(started.path("running").asBoolean()).as("POST 立即返回 running=true（异步执行）").isTrue();
        JsonNode data = awaitReindexDone(1L);
        assertThat(data.path("running").asBoolean()).isFalse();
        assertThat(data.path("failed").asInt()).isZero();
        assertThat(data.path("total").asInt()).isGreaterThanOrEqualTo(1);
        assertThat(data.path("rebuilt").asInt()).isEqualTo(data.path("total").asInt());

        KnowledgeItem saved = itemMapper.selectById(item.getId());
        assertThat(saved.getVectorId()).isNotEqualTo(legacy);
        assertThat(groupIds(saved.getVectorId())).hasSize(1).contains(VectorIds.chunk(saved.getVectorId(), 0));
        assertThat(vectorStore.listAllIds()).doesNotContain(legacy);
        assertThat(knowledgeService.search("legacyword", 5)).extracting(SearchHit::title).contains("索引重建旧条目");
    }

    @Test
    @DisplayName("重建计数：整批降级时计 degraded；正文超长条目截断计 truncated；failed 为 0")
    void reportsDegradedAndTruncatedCounts() throws Exception {
        mockPerms(1L, "knowledge:manage", "knowledge:view");
        offlineBagOfWords();
        tracked(knowledgeService.create("重建计数短条目", "短正文", null, null, null, 1L));
        tracked(knowledgeService.create("重建计数长条目", paragraphs(3000), null, null, null, 1L));
        // 建完之后把桩换成整批降级：重建时每条都退回词袋
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> bagOfWords(i.getArgument(0), true));

        startReindex(1L);
        JsonNode data = awaitReindexDone(1L);
        assertThat(data.path("failed").asInt()).isZero();
        assertThat(data.path("rebuilt").asInt()).isEqualTo(data.path("total").asInt());
        assertThat(data.path("degraded").asInt()).isGreaterThanOrEqualTo(2);
        assertThat(data.path("truncated").asInt()).isGreaterThanOrEqualTo(1);
    }

    @Test
    @DisplayName("重建索引要 knowledge:manage：只有 knowledge:view 的用户发起与查状态都被拒（2004）")
    void reindexRequiresKnowledgeManage() throws Exception {
        mockPerms(2L, "knowledge:view");
        mockMvc.perform(post("/api/v1/knowledge/reindex").header("X-User-Id", 2))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(2004));
        mockMvc.perform(get("/api/v1/knowledge/reindex").header("X-User-Id", 2))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(2004));
    }

    @Test
    @DisplayName("在途守卫：上一次重建还没结束时再发起返回 1000「索引重建正在进行中，请稍后再试」，结束后可再次发起")
    void rejectsConcurrentReindex() throws Exception {
        mockPerms(1L, "knowledge:manage", "knowledge:view");
        offlineBagOfWords();
        tracked(knowledgeService.create("并发守卫条目", "正文", null, null, null, 1L));
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> {
            entered.countDown();
            release.await(5, TimeUnit.SECONDS);
            return bagOfWords(i.getArgument(0), false);
        });

        JsonNode started = startReindex(1L);
        assertThat(started.path("running").asBoolean()).isTrue();
        try {
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            mockMvc.perform(post("/api/v1/knowledge/reindex").header("X-User-Id", 1))
                    .andExpect(jsonPath("$.code").value(1000))
                    .andExpect(jsonPath("$.message").value("索引重建正在进行中，请稍后再试"));
        } finally {
            release.countDown();
        }
        JsonNode first = awaitReindexDone(1L);
        assertThat(first.path("failed").asInt()).isZero();
        // 结束后守卫放开：再发起能正常返回、也能完成
        JsonNode again = startReindex(1L);
        assertThat(again.path("running").asBoolean()).isTrue();
        assertThat(awaitReindexDone(1L).path("failed").asInt()).isZero();
    }

    @Test
    @DisplayName("旧 vector_id 为空：条件更新走 isNull，重建后回写出新的基号")
    void rebuildsItemWhoseVectorIdIsNull() throws Exception {
        mockPerms(1L, "knowledge:manage", "knowledge:view");
        offlineBagOfWords();
        KnowledgeItem item = tracked(knowledgeService.create("无向量条目", "nowvector", null, null, null, 1L));
        jdbc.update("UPDATE knowledge_item SET vector_id = NULL WHERE id = ?", item.getId());

        startReindex(1L);
        JsonNode data = awaitReindexDone(1L);
        assertThat(data.path("failed").asInt()).isZero();
        KnowledgeItem saved = itemMapper.selectById(item.getId());
        assertThat(saved.getVectorId()).isNotNull();
        assertThat(groupIds(saved.getVectorId())).isNotEmpty();
    }

    @Test
    @DisplayName("重建期间条目被编辑（旧 vector_id 已变）：条件更新落空——不覆盖别人的新索引、新的一组向量移除、计 failed")
    void concurrentEditIsNotOverwritten() throws Exception {
        mockPerms(1L, "knowledge:manage", "knowledge:view");
        offlineBagOfWords();
        KnowledgeItem item = tracked(knowledgeService.create("并发编辑条目", "concurrentedit", null, null, null, 1L));
        String originalBase = item.getVectorId();   // 模拟并发编辑只改行不改向量库：原组留着（不在下面引用的集合里）
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> {
            entered.countDown();
            release.await(5, TimeUnit.SECONDS);
            return bagOfWords(i.getArgument(0), false);
        });

        startReindex(1L);
        try {
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            // 模拟重建期间另一条编辑把条目的 vector_id 改走了
            jdbc.update("UPDATE knowledge_item SET vector_id = ? WHERE id = ?", "edited-concurrently", item.getId());
        } finally {
            release.countDown();
        }
        JsonNode data = awaitReindexDone(1L);
        assertThat(data.path("failed").asInt()).isGreaterThanOrEqualTo(1);
        assertThat(itemMapper.selectById(item.getId()).getVectorId()).isEqualTo("edited-concurrently");
        // 新的一组向量被移除：存储里的每个向量都还有活着的条目引用（共享 H2 上别的条目也会被重建，不能比条数）
        java.util.Set<String> referenced = new java.util.HashSet<>(
                jdbc.queryForList("SELECT vector_id FROM knowledge_item WHERE vector_id IS NOT NULL", String.class));
        referenced.add(originalBase);
        assertThat(vectorStore.listAllIds()).allSatisfy(id -> assertThat(referenced).contains(VectorIds.base(id)));
    }

    @Test
    @DisplayName("单条重建抛异常：这一条计 failed、其余条目照常重建完成")
    void singleItemFailureDoesNotStopOthers() throws Exception {
        mockPerms(1L, "knowledge:manage", "knowledge:view");
        offlineBagOfWords();
        KnowledgeItem first = tracked(knowledgeService.create("异常条目一", "异常正文一", null, null, null, 1L));
        KnowledgeItem second = tracked(knowledgeService.create("异常条目二", "异常正文二", null, null, null, 1L));
        String firstBase = first.getVectorId();
        when(embeddingClient.embedBatchReported(anyList())).thenAnswer(i -> {
            List<String> texts = i.getArgument(0);
            if (texts.stream().anyMatch(t -> t.startsWith("异常条目一\n"))) {
                throw new IllegalStateException("模型调用抛异常");
            }
            return bagOfWords(texts, false);
        });

        startReindex(1L);
        JsonNode data = awaitReindexDone(1L);
        int total = data.path("total").asInt();
        int rebuilt = data.path("rebuilt").asInt();
        int failed = data.path("failed").asInt();
        assertThat(failed).isGreaterThanOrEqualTo(1);
        assertThat(rebuilt).isGreaterThanOrEqualTo(1);
        assertThat(rebuilt + failed).isEqualTo(total);
        assertThat(itemMapper.selectById(first.getId()).getVectorId()).as("失败的那条保持原基号").isEqualTo(firstBase);
        assertThat(itemMapper.selectById(second.getId()).getVectorId()).as("后面的条目照常重建").isNotEqualTo(second.getVectorId());
    }
}
