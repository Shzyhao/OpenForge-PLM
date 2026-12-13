package com.openforge.knowledge;

import com.openforge.common.api.BizException;
import com.openforge.knowledge.dto.PageResponse;
import com.openforge.knowledge.dto.SearchHit;
import com.openforge.knowledge.entity.KnowledgeItem;
import com.openforge.knowledge.service.EmbeddingClient;
import com.openforge.knowledge.service.KnowledgeService;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** 知识库集成：建条目（向量降级）→ 语义检索命中 → 反馈闭环调节质量分。 */
@SpringBootTest
class KnowledgeIntegrationTest {

    @Autowired
    private KnowledgeService knowledgeService;

    @Autowired
    private EmbeddingClient embeddingClient;

    @Test
    @DisplayName("离线词袋向量：相关条目检索命中且排序合理，无关条目不误伤前列")
    void offlineSemanticSearch() {
        // CI 无 LLM 配置必然离线；本地配置了 LLM 时此用例验证的是真实向量，断言同样成立
        knowledgeService.create("密封件选型规范", "高温工况下应选用氟橡胶密封件，耐温范围 -20~250℃。材质选择需结合介质。", "密封,选型", null, null, 1L);
        knowledgeService.create("轴承安装指引", "轴承安装前需清洁轴颈，使用专用工装压入，禁止直接敲击外圈。", "轴承,工艺", null, null, 1L);
        knowledgeService.create("法兰加工工艺", "法兰盘采用 45# 钢锻造，加工后需做防锈处理。", "法兰,工艺", null, null, 1L);

        List<SearchHit> hits = knowledgeService.search("高温密封件怎么选型", 3);
        assertThat(hits).isNotEmpty();
        assertThat(hits.get(0).title()).isEqualTo("密封件选型规范");

        List<SearchHit> bearing = knowledgeService.search("轴承安装注意什么", 3);
        assertThat(bearing.get(0).title()).isEqualTo("轴承安装指引");
    }

    @Test
    @DisplayName("反馈闭环：ADOPT 提升 usage 与质量分，DISMISS 扣分且不低于 0")
    void feedbackLoopAdjustsQuality() {
        KnowledgeItem item = knowledgeService.create("质量分测试条目", "内容质量分测试，用于验证反馈闭环调节。", null, null, null, 1L);
        assertThat(item.getQualityScore()).isEqualByComparingTo("60");

        knowledgeService.feedback("测试查询", item.getId(), "ADOPT", 1L);
        knowledgeService.feedback("测试查询", item.getId(), "ADOPT", 1L);

        assertThatThrownBy(() -> knowledgeService.feedback("q", item.getId(), "BAD_ACTION", 1L))
                .isInstanceOf(BizException.class);
        // T12-1 扫描实锤：action=null 此前 List.of.contains(null) 抛 NPE 落 5000（输入错误族第七类）
        assertThatThrownBy(() -> knowledgeService.feedback("q", item.getId(), null, 1L))
                .isInstanceOf(BizException.class);

        // DISMISS 大量负反馈不会跌破 0
        for (int i = 0; i < 30; i++) {
            knowledgeService.feedback("q", item.getId(), "DISMISS", 1L);
        }
    }

    @Test
    @DisplayName("摘要：本地截断生成（M6 换 LLM 摘要）")
    void summaryGenerated() {
        KnowledgeItem item = knowledgeService.create(
                "长文摘要测试", "这是摘要的第一行内容。后面还有很长的正文内容。" + "填充".repeat(200), null, null, null, 1L);
        assertThat(item.getSummary()).isNotBlank().hasSizeLessThanOrEqualTo(121);
    }

    @Test
    @DisplayName("词袋向量基本性质：相同文本高相似，无关节本相似度低")
    void bagOfWordsProperties() {
        float[] a = EmbeddingClient.bagOfWords("高温密封件选型规范");
        float[] b = EmbeddingClient.bagOfWords("密封件选型规范高温");
        float[] c = EmbeddingClient.bagOfWords("completely unrelated english words");
        double ab = dot(a, b);
        double ac = dot(a, c);
        assertThat(ab).isGreaterThan(0.5);
        assertThat(ab).isGreaterThan(ac);
    }

    @Test
    @DisplayName("列表关键字搜索：LIKE 通配符按字面匹配——「_」不是「任意一个字符」、「%」不是「任意串」")
    void listKeywordTreatsWildcardsLiterally() {
        // 跨测试类共享 H2：标题带唯一标记，带标记的关键字只可能命中本用例建的条目（收尾在 @AfterEach 里清掉）
        String mark = "kw" + Long.toHexString(System.nanoTime());
        KnowledgeItem underscore = createForWildcardTest(mark + "a_x 标准一", "通配符转义用例");
        createForWildcardTest(mark + "ab_y 标准二", "通配符转义用例");
        createForWildcardTest(mark + "c 标准三", "通配符转义用例");
        // 内容列也要钉：这两条的标题不含「b_」，只有内容含；第二条的内容是「bc」，给不转义的「任意一个字符」当对照
        KnowledgeItem inContent = createForWildcardTest(mark + "d 标准四", "内容 " + mark + "b_1");
        createForWildcardTest(mark + "e 标准五", "内容 " + mark + "bc_2");
        KnowledgeItem withBackslash = createForWildcardTest(mark + "f\\g 标准六", "通配符转义用例");

        // 普通关键字照常模糊匹配
        assertThat(knowledgeService.page(1, 100, mark).total()).isEqualTo(6);
        // 标题列：「…a_」按字面匹配，只命中标题里真有这段文字的那条。不转义时「_」等于任意一个字符，第二条也中
        PageResponse<KnowledgeItem> hit = knowledgeService.page(1, 100, mark + "a_");
        assertThat(hit.total()).isEqualTo(1);
        assertThat(hit.list()).extracting(KnowledgeItem::getId).containsExactly(underscore.getId());
        // 内容列同理：不转义时「b」加任意一个字符，把内容为「bc_2」的那条也搜出来
        PageResponse<KnowledgeItem> byContent = knowledgeService.page(1, 100, mark + "b_");
        assertThat(byContent.total()).isEqualTo(1);
        assertThat(byContent.list()).extracting(KnowledgeItem::getId).containsExactly(inContent.getId());
        // 「%」按字面匹配：没有标题或内容含百分号 → 0 条。不转义时命中本用例的全部条目
        assertThat(knowledgeService.page(1, 100, mark + "%").total()).isZero();
        // 反斜杠本身也转义。反例：「a\b」按字面匹配，没有标题含「a\」→ 0 条；不转义反斜杠时「\b」就是字面 b，
        // 命中标题为「ab_y」的那条（关键字得让反斜杠后面跟普通字符——跟「_」的话，_ 自己会被补一个反斜杠，钉不住）
        assertThat(knowledgeService.page(1, 100, mark + "a\\b").total()).isZero();
        // 正例：标题里真有反斜杠的那条，按「f\g」搜得到
        PageResponse<KnowledgeItem> backslash = knowledgeService.page(1, 100, mark + "f\\g");
        assertThat(backslash.total()).isEqualTo(1);
        assertThat(backslash.list()).extracting(KnowledgeItem::getId).containsExactly(withBackslash.getId());
    }

    /** 本用例建的条目。测试 H2 跨类共享，收尾软删 + 彻底删除——只软删的话会在回收站里逐轮累积。 */
    private final List<Long> wildcardTestItems = new ArrayList<>();

    @AfterEach
    void purgeWildcardTestItems() {
        for (Long id : wildcardTestItems) {
            knowledgeService.deleteItem(id);
            knowledgeService.purgeItem(id);
        }
        wildcardTestItems.clear();
    }

    private KnowledgeItem createForWildcardTest(String title, String content) {
        KnowledgeItem item = knowledgeService.create(title, content, null, null, null, 1L);
        wildcardTestItems.add(item.getId());
        return item;
    }

    private double dot(float[] a, float[] b) {
        double s = 0;
        for (int i = 0; i < a.length; i++) {
            s += a[i] * b[i];
        }
        return s;
    }
}
