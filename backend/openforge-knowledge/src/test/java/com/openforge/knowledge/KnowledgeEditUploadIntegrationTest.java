package com.openforge.knowledge;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.knowledge.dto.SearchHit;
import com.openforge.knowledge.entity.KnowledgeItem;
import com.openforge.knowledge.service.KnowledgeService;
import com.openforge.knowledge.service.VectorIds;
import com.openforge.knowledge.service.VectorStore;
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
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.startsWith;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 知识条目编辑 / 上传文本文件建条目 / 反馈权限门禁。跨测试类共享 H2：本类建的条目用完即清（软删 + 彻底删除）。
 */
@SpringBootTest
@AutoConfigureMockMvc
class KnowledgeEditUploadIntegrationTest {

    private static final ObjectMapper JSON = com.fasterxml.jackson.databind.json.JsonMapper.builder().build();

    @Autowired
    private MockMvc mockMvc;
    @Autowired
    private KnowledgeService knowledgeService;
    @Autowired
    private VectorStore vectorStore;
    @MockBean
    private PermissionQueryClient permissionQueryClient;

    private final List<Long> created = new ArrayList<>();

    @AfterEach
    void purgeCreated() {
        for (Long id : created) {
            // 用例里已经软删过的（「软删之后不能再编辑」那条）这里再删会报不存在：忽略，接着彻底删除
            try {
                knowledgeService.deleteItem(id);
            } catch (com.openforge.common.api.BizException ignored) {
                // 已在回收站
            }
            knowledgeService.purgeItem(id);
        }
    }

    private KnowledgeItem tracked(KnowledgeItem item) {
        created.add(item.getId());
        return item;
    }

    /** 向量库里有没有属于这个基号的向量（基号本身或「基号#序号」的分片）。 */
    private boolean groupPresent(String baseId) {
        return vectorStore.listAllIds().stream().anyMatch(id -> VectorIds.base(id).equals(baseId));
    }

    private void mockPerms(long userId, String... perms) {
        when(permissionQueryClient.fetch(ArgumentMatchers.eq(userId)))
                .thenReturn(new PermissionView(userId, "USER", List.of("USER"), List.of(perms)));
    }

    private static MockMultipartFile file(String name, byte[] bytes) {
        return new MockMultipartFile("file", name, "application/octet-stream", bytes);
    }

    private ResultActions upload(long userId, MockMultipartFile file, String... params) throws Exception {
        var request = multipart("/api/v1/knowledge/items/upload").file(file).header("X-User-Id", userId);
        for (int i = 0; i < params.length; i += 2) {
            request = request.param(params[i], params[i + 1]);
        }
        return mockMvc.perform(request);
    }

    private ResultActions update(long userId, long id, String body) throws Exception {
        return mockMvc.perform(put("/api/v1/knowledge/items/" + id).header("X-User-Id", userId)
                .contentType(MediaType.APPLICATION_JSON).content(body));
    }

    // ===== 编辑 =====

    @Test
    @DisplayName("编辑：标题 / 正文 / 标签落库，摘要重算，向量换成新的、旧的移除；来源 / 质量分 / 引用数不动；标签传空即清空")
    void updateReplacesContentAndVector() {
        KnowledgeItem item = tracked(knowledgeService.create(
                "轴承安装指引", "轴承安装前需清洁轴颈，使用专用工装压入，禁止直接敲击外圈。", "轴承,工艺", null, null, 1L));
        String oldVectorId = item.getVectorId();
        assertThat(oldVectorId).isNotBlank();

        KnowledgeItem updated = knowledgeService.updateItem(item.getId(),
                "法兰加工工艺", "法兰盘采用 45# 钢锻造，加工后需做防锈处理，螺栓孔按对角顺序配钻。", "法兰,工艺");

        assertThat(updated.getTitle()).isEqualTo("法兰加工工艺");
        assertThat(updated.getContent()).startsWith("法兰盘采用 45# 钢锻造");
        assertThat(updated.getTags()).isEqualTo("法兰,工艺");
        assertThat(updated.getSummary()).isEqualTo("法兰盘采用 45# 钢锻造，加工后需做防锈处理，螺栓孔按对角顺序配钻。");
        assertThat(updated.getVectorId()).isNotBlank().isNotEqualTo(oldVectorId);
        // 来源、质量分、引用数、状态不随编辑变
        assertThat(updated.getSourceType()).isEqualTo("MANUAL");
        assertThat(updated.getQualityScore()).isEqualByComparingTo("60");
        assertThat(updated.getUsageCount()).isZero();
        assertThat(updated.getStatus()).isEqualTo("PUBLISHED");
        // 旧向量已移除：按旧内容检索不会再借旧向量命中（向量成组：基号 + 各分片，按基号认）
        assertThat(groupPresent(oldVectorId)).isFalse();
        assertThat(groupPresent(updated.getVectorId())).isTrue();
        List<String> hitTitles = knowledgeService.search("法兰怎么加工", 5).stream().map(SearchHit::title).toList();
        assertThat(hitTitles).contains("法兰加工工艺");

        // 标签传空即清空（整体覆盖）；标题与正文没变：向量原样保留，不重算、不换 id
        String vectorAfterRewrite = updated.getVectorId();
        KnowledgeItem tagsOnly = knowledgeService.updateItem(item.getId(), "法兰加工工艺", updated.getContent(), null);
        assertThat(tagsOnly.getTags()).isNull();
        assertThat(tagsOnly.getVectorId()).isEqualTo(vectorAfterRewrite);
        assertThat(groupPresent(vectorAfterRewrite)).isTrue();
        assertThat(tagsOnly.getEmbeddingDegraded()).as("离线词袋不算降级，响应里不该带这个键").isNull();

        // 没传标题长度校验之外的坑：256 字符由入口校验拦（见 HTTP 用例），服务层不重复判
        assertThatThrownBy(() -> knowledgeService.updateItem(999999999L, "标题", "正文", null))
                .isInstanceOf(com.openforge.common.api.BizException.class)
                .hasMessageContaining("知识条目不存在");
        // 软删之后的条目不能再编辑
        KnowledgeItem gone = tracked(knowledgeService.create("待删后编辑", "内容", null, null, null, 1L));
        knowledgeService.deleteItem(gone.getId());
        assertThatThrownBy(() -> knowledgeService.updateItem(gone.getId(), "标题", "正文", null))
                .isInstanceOf(com.openforge.common.api.BizException.class)
                .hasMessageContaining("知识条目不存在");
    }

    @Test
    @DisplayName("编辑接口：标题 / 正文必填且标题按列宽（255）；要 knowledge:manage")
    void updateRequestValidatedAtEntry() throws Exception {
        mockPerms(1L, "knowledge:manage", "knowledge:view");
        KnowledgeItem item = tracked(knowledgeService.create("编辑校验用例", "原标题正文", null, null, null, 1L));
        long id = item.getId();

        update(1, id, "{\"title\":\"   \",\"content\":\"正文\"}")
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(startsWith("title:")));
        update(1, id, "{\"title\":\"" + "长".repeat(256) + "\",\"content\":\"正文\"}")
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(startsWith("title:")));
        update(1, id, "{\"title\":\"标题\",\"content\":\"\"}")
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(startsWith("content:")));
        // 入口被拒的请求没有落库
        assertThat(knowledgeService.page(1, 5, "编辑校验用例").list().get(0).getContent()).isEqualTo("原标题正文");

        update(1, id, "{\"title\":\"" + "长".repeat(255) + "\",\"content\":\"改过的正文\",\"tags\":\"a,b\"}")
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.title").value("长".repeat(255)))
                .andExpect(jsonPath("$.data.content").value("改过的正文"))
                .andExpect(jsonPath("$.data.tags").value("a,b"));
        // 越权：只有 knowledge:view 的用户不能编辑
        mockPerms(2L, "knowledge:view");
        update(2, id, "{\"title\":\"越权\",\"content\":\"正文\"}")
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(2004));
        // 不存在的条目：4001
        update(1, 999999999L, "{\"title\":\"标题\",\"content\":\"正文\"}")
                .andExpect(jsonPath("$.code").value(4001));
    }

    // ===== 上传 =====

    @Test
    @DisplayName("上传：UTF-8 文本文件建成条目（来源 UPLOAD，标题默认取文件名）；可用 title / tags 参数覆盖")
    void uploadCreatesItemFromTextFile() throws Exception {
        mockPerms(1L, "knowledge:manage", "knowledge:view");
        String text = "叶轮装配前先去毛刺，螺栓按对角顺序紧固，力矩 45 N·m。";
        byte[] withBom = ("\uFEFF" + text).getBytes(StandardCharsets.UTF_8);

        long id = JSON.readTree(upload(1, file("装配要点.md", withBom))
                        .andExpect(jsonPath("$.code").value(0))
                        .andExpect(jsonPath("$.data.sourceType").value("UPLOAD"))
                        .andExpect(jsonPath("$.data.sourceRef").value("装配要点.md"))
                        .andExpect(jsonPath("$.data.title").value("装配要点"))
                        .andExpect(jsonPath("$.data.content").value(text))       // BOM 已去掉
                        .andExpect(jsonPath("$.data.status").value("PUBLISHED"))
                        .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8))
                .path("data").path("id").asLong();
        created.add(id);
        assertThat(knowledgeService.search("叶轮装配注意什么", 5).stream().map(SearchHit::title)).contains("装配要点");

        long custom = JSON.readTree(upload(1, file("notes.TXT", text.getBytes(StandardCharsets.UTF_8)),
                        "title", "自定义标题", "tags", "装配,扭矩")
                        .andExpect(jsonPath("$.code").value(0))
                        .andExpect(jsonPath("$.data.title").value("自定义标题"))   // 扩展名不分大小写
                        .andExpect(jsonPath("$.data.tags").value("装配,扭矩"))
                        .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8))
                .path("data").path("id").asLong();
        created.add(custom);
    }

    @Test
    @DisplayName("上传：非文本扩展名 / 非 UTF-8 / 空文件 / 空白内容 / 二进制 / 超过 1 MB 都在入口拒绝；要 knowledge:manage")
    void uploadRejectsNonText() throws Exception {
        mockPerms(1L, "knowledge:manage", "knowledge:view");
        String ok = "装配前先确认零件清洁";

        upload(1, file("图纸.pdf", "%PDF-1.7 …".getBytes(StandardCharsets.UTF_8)))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(containsString("只支持文本文件")));
        upload(1, file("无扩展名", ok.getBytes(StandardCharsets.UTF_8)))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(containsString("无扩展名")));
        upload(1, file("gbk编码.txt", ok.getBytes(java.nio.charset.Charset.forName("GBK"))))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(containsString("不是 UTF-8")));
        upload(1, file("空文件.txt", new byte[0]))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(containsString("上传文件为空")));
        upload(1, file("只有空白.txt", "   \n\t\n".getBytes(StandardCharsets.UTF_8)))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(containsString("文件内容为空")));
        upload(1, file("二进制.log", new byte[]{'a', 'b', 0, 'c', 'd', 'e', 'f', 'g'}))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(containsString("不是文本文件")));
        upload(1, file("太大.txt", new byte[KnowledgeService.MAX_UPLOAD_BYTES + 1]))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(containsString("超过上限")));

        // 被拒的请求一条都没建
        assertThat(knowledgeService.page(1, 5, "装配前先确认零件清洁").list()).isEmpty();

        mockPerms(2L, "knowledge:view");
        upload(2, file("越权.txt", ok.getBytes(StandardCharsets.UTF_8)))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(2004));
    }

    // ===== 反馈权限 =====

    @Test
    @DisplayName("反馈接口要 knowledge:view：没有任何知识库权限的登录用户被拒（此前没有权限注解）")
    void feedbackRequiresKnowledgeView() throws Exception {
        String body = "{\"action\":\"ADOPT\",\"queryText\":\"权限门禁用例\"}";
        mockPerms(3L);
        mockMvc.perform(post("/api/v1/knowledge/feedback").header("X-User-Id", 3)
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(2004));
        mockPerms(3L, "knowledge:view");
        mockMvc.perform(post("/api/v1/knowledge/feedback").header("X-User-Id", 3)
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(jsonPath("$.code").value(0));
    }
}
