package com.openforge.material;

import com.openforge.common.api.BizException;
import com.openforge.material.client.NumberClient;
import com.openforge.material.dto.CreatePartRequest;
import com.openforge.material.dto.PageResponse;
import com.openforge.material.dto.UpdatePartRequest;
import com.openforge.material.entity.Part;
import com.openforge.material.entity.PartCategory;
import com.openforge.material.mapper.PartMapper;
import com.openforge.material.service.CategoryService;
import com.openforge.material.service.PartService;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.jdbc.core.JdbcTemplate;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;

/**
 * 物料域 H2 集成验证：分类树 → 自动取号建料 → 分页过滤 → 草态保护。
 * NumberClient 以 MockBean 替换（真实取号链路由 auth 侧 InternalControllerTest 覆盖）。
 */
@SpringBootTest
class MaterialIntegrationTest {

    @Autowired
    private CategoryService categoryService;
    @Autowired
    private PartService partService;
    @Autowired
    private PartMapper partMapper;
    @Autowired
    private JdbcTemplate jdbc;

    @MockBean
    private NumberClient numberClient;

    private Long createCategory(String code, String name, Long parentId) {
        return categoryService.create(code, name, parentId, 0).getId();
    }

    private CreatePartRequest partRequest(String name, Long categoryId) {
        CreatePartRequest r = new CreatePartRequest();
        r.setName(name);
        r.setType("MADE");
        r.setCategoryId(categoryId);
        r.setUnit("件");
        r.setAttrs("{\"材质\":\"45#钢\",\"外径\":\"120\"}");
        return r;
    }

    @Test
    @DisplayName("分类树 + 自动取号 + 分页含子级过滤 + 草态保护 全链路")
    void partLifecycleDraftFlow() {
        when(numberClient.next(anyString())).thenReturn("P2026082300999");
        when(numberClient.next(anyString(), any())).thenReturn("P2026082300999");   // 批三-A 双参（携带分类编码）

        // 分类树：机械(根) → 标准件(子)
        Long root = createCategory("MECH", "机械件", null);
        Long child = createCategory("STD", "标准件", root);

        // 建物料（挂子分类）
        Part part = partService.create(partRequest("法兰盘", child));
        assertThat(part.getPartNumber()).isEqualTo("P2026082300999");
        assertThat(part.getLifecycleState()).isEqualTo("DRAFT");
        assertThat(part.getVersion()).isEqualTo("A/1");

        // 按父分类过滤应命中子分类下的物料（物化路径前缀）
        PageResponse<Part> byRoot = partService.page(1, 10, root, null, null, null);
        assertThat(byRoot.total()).isEqualTo(1);
        PageResponse<Part> byName = partService.page(1, 10, null, "法兰", null, null);
        assertThat(byName.total()).isEqualTo(1);

        // 草稿可编辑
        UpdatePartRequest upd = new UpdatePartRequest();
        upd.setName("法兰盘 45#");
        partService.updateDraft(part.getId(), upd);
        assertThat(partService.detail(part.getId()).getName()).isEqualTo("法兰盘 45#");

        // 模拟发布后（非草稿）不可编辑/删除
        part.setLifecycleState("RELEASED");
        partMapper.updateById(part);
        assertThatThrownBy(() -> partService.updateDraft(part.getId(), new UpdatePartRequest()))
                .isInstanceOf(BizException.class);
        assertThatThrownBy(() -> partService.deleteDraft(part.getId()))
                .isInstanceOf(BizException.class);

        // 清理
        partMapper.deleteById(part.getId());
    }

    @Test
    @DisplayName("分类不存在时建物料失败")
    void createWithUnknownCategoryShouldFail() {
        CreatePartRequest r = partRequest("幽灵件", 999999L);
        assertThatThrownBy(() -> partService.create(r))
                .isInstanceOf(BizException.class);
    }

    @Test
    @DisplayName("列表名称关键字按字面匹配：% 与 _ 不是通配符")
    void pageKeywordTreatsWildcardsLiterally() {
        String mark = "kw" + Long.toHexString(System.nanoTime());
        // 自建分类、独占的物料编码：不与上一条用例的物料和「法兰」关键字互相干扰
        Long categoryId = createCategory(mark, "通配符转义探针分类", null);
        when(numberClient.next(anyString(), any())).thenReturn("KW" + mark + "01", "KW" + mark + "02");
        Part first = partService.create(partRequest(mark + "a_x甲", categoryId));
        Part second = partService.create(partRequest(mark + "ab_y乙", categoryId));
        try {
            assertThat(partService.page(1, 50, null, mark, null, null).total()).isEqualTo(2);
            // 不转义时 a_ 里的下划线匹配任意单字符，第二条也命中（2）
            assertThat(partService.page(1, 50, null, mark + "a_", null, null).total()).isEqualTo(1);
            // 不转义时 % 匹配任意串（2）
            assertThat(partService.page(1, 50, null, mark + "%", null, null).total()).isZero();
        } finally {
            jdbc.update("DELETE FROM part WHERE id IN (?, ?)", first.getId(), second.getId());
            jdbc.update("DELETE FROM part_category WHERE id = ?", categoryId);
        }
    }
}
