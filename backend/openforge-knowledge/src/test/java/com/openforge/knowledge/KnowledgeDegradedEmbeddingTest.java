package com.openforge.knowledge;

import com.openforge.knowledge.entity.KnowledgeItem;
import com.openforge.knowledge.service.EmbeddingClient;
import com.openforge.knowledge.service.KnowledgeService;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PermissionView;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentMatchers;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;

/**
 * 向量降级要在响应里说出来（2026-12-26 独立审查）：在线模式下模型调用失败退回词袋的条目，语义检索基本命不中，
 * 页面靠响应里的 embeddingDegraded=true 提示用户；没降级时不带这个键（列表 / 检索等既有响应的形状不变）。
 * 本类把 EmbeddingClient 换成桩来造「降级」——离线环境下真客户端永远不算降级（见 EmbeddingClientTest）。
 * 跨测试类共享 H2：本类建的条目用完即清（软删 + 彻底删除）。
 */
@SpringBootTest
@AutoConfigureMockMvc
class KnowledgeDegradedEmbeddingTest {

    private static final com.fasterxml.jackson.databind.ObjectMapper JSON =
            com.fasterxml.jackson.databind.json.JsonMapper.builder().build();

    @Autowired
    private MockMvc mockMvc;
    @Autowired
    private KnowledgeService knowledgeService;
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
            knowledgeService.purgeItem(id);
        }
    }

    private static EmbeddingClient.Embedding embedding(boolean degraded) {
        return new EmbeddingClient.Embedding(EmbeddingClient.bagOfWords("降级标记用"), degraded);
    }

    private static List<EmbeddingClient.Embedding> embeddings(List<String> texts, boolean degraded) {
        List<EmbeddingClient.Embedding> out = new ArrayList<>(texts.size());
        for (int j = 0; j < texts.size(); j++) {
            out.add(embedding(degraded));
        }
        return out;
    }

    private ResultActions upload(String filename, String content) throws Exception {
        return mockMvc.perform(multipart("/api/v1/knowledge/items/upload")
                .file(new MockMultipartFile("file", filename, "application/octet-stream",
                        content.getBytes(StandardCharsets.UTF_8)))
                .header("X-User-Id", 1));
    }

    private ResultActions createViaApi(String title) throws Exception {
        return mockMvc.perform(post("/api/v1/knowledge/items").header("X-User-Id", 1)
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"title\":\"" + title + "\",\"content\":\"正文\"}"));
    }

    /** 从建条目的响应里取 id 并登记（收尾清理）。调用方先把断言挂在同一个 ResultActions 上。 */
    private long idOf(ResultActions created0) throws Exception {
        long id = JSON.readTree(created0.andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8))
                .path("data").path("id").asLong();
        created.add(id);
        return id;
    }

    @Test
    @DisplayName("模型调用失败退回词袋：新建 / 上传 / 编辑的响应带 embeddingDegraded=true；没降级时不带这个键")
    void degradedEmbeddingIsReportedOnlyWhenDegraded() throws Exception {
        when(permissionQueryClient.fetch(ArgumentMatchers.eq(1L)))
                .thenReturn(new PermissionView(1L, "USER", List.of("USER"), List.of("knowledge:manage", "knowledge:view")));
        // 算向量（在线时是一次慢调用）不能在事务里做——占着数据库连接等模型（独立审查：编辑此前包着事务）。桩被调到时记下有没有活动事务
        List<Boolean> inTransaction = new ArrayList<>();
        when(embeddingClient.embedBatchReported(ArgumentMatchers.anyList())).thenAnswer(i -> {
            inTransaction.add(org.springframework.transaction.support.TransactionSynchronizationManager.isActualTransactionActive());
            List<String> texts = i.getArgument(0);
            return embeddings(texts, true);
        });

        // 上传：响应带 true
        long uploaded = idOf(upload("长文本.md", "超过模型上限的长正文")
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.embeddingDegraded").value(true)));
        // 新建（接口与服务层各一次）：带 true
        idOf(createViaApi("接口新建：降级")
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.embeddingDegraded").value(true)));
        KnowledgeItem degradedCreate = knowledgeService.create("服务层新建：降级", "正文", null, null, null, 1L);
        created.add(degradedCreate.getId());
        assertThat(degradedCreate.getEmbeddingDegraded()).isTrue();
        // 编辑（正文变了、重算出来的向量仍是降级的）：带 true
        mockMvc.perform(put("/api/v1/knowledge/items/" + uploaded).header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"title\":\"改过的标题\",\"content\":\"改过的正文\"}"))
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.embeddingDegraded").value(true));

        // 没降级：不带这个键（契约形状不变）
        when(embeddingClient.embedBatchReported(ArgumentMatchers.anyList())).thenAnswer(i -> {
            inTransaction.add(org.springframework.transaction.support.TransactionSynchronizationManager.isActualTransactionActive());
            List<String> texts = i.getArgument(0);
            return embeddings(texts, false);
        });
        KnowledgeItem fresh = knowledgeService.create("服务层新建：没降级", "正文", null, null, null, 1L);
        created.add(fresh.getId());
        assertThat(fresh.getEmbeddingDegraded()).isNull();
        long freshId = idOf(createViaApi("接口新建：没降级")
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.embeddingDegraded").doesNotExist()));
        idOf(upload("正常.md", "正常正文")
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.embeddingDegraded").doesNotExist()));
        mockMvc.perform(put("/api/v1/knowledge/items/" + freshId).header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"title\":\"改过的标题\",\"content\":\"改过的正文\"}"))
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.embeddingDegraded").doesNotExist());
        // 新建 / 上传 / 编辑各走到过算向量，且都不在事务里
        assertThat(inTransaction).isNotEmpty().containsOnly(false);
    }
}
