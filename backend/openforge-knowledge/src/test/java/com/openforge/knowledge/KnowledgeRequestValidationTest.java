package com.openforge.knowledge;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.knowledge.service.KnowledgeService;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PermissionView;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentMatchers;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.startsWith;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;

/** 知识库接口入参校验：标题按列宽（VARCHAR(255)）在入口拦住——此前只有 @NotBlank，超长标题要到落库才被拒。 */
@SpringBootTest
@AutoConfigureMockMvc
class KnowledgeRequestValidationTest {

    private static final ObjectMapper JSON = com.fasterxml.jackson.databind.json.JsonMapper.builder().build();

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private KnowledgeService knowledgeService;

    @MockBean
    private PermissionQueryClient permissionQueryClient;

    @Test
    @DisplayName("新建知识条目：标题 255 字符放行、256 字符在入口拒绝（列宽 VARCHAR(255)）")
    void titleLengthCheckedAtEntry() throws Exception {
        when(permissionQueryClient.fetch(ArgumentMatchers.eq(1L)))
                .thenReturn(new PermissionView(1L, "USER", List.of("USER"), List.of("knowledge:manage")));
        String content = "{\"title\":\"%s\",\"content\":\"入参校验用例\"}";

        // 入口即拒（参数校验 1000）：不到落库那一步
        mockMvc.perform(post("/api/v1/knowledge/items").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content(content.formatted("长".repeat(256))))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(startsWith("title:")));

        MvcResult ok = mockMvc.perform(post("/api/v1/knowledge/items").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content(content.formatted("长".repeat(255))))
                .andExpect(jsonPath("$.code").value(0))
                .andReturn();
        long id = JSON.readTree(ok.getResponse().getContentAsString()).path("data").path("id").asLong();
        try {
            // 跨测试类共享 H2：按整串标题搜，只可能命中本用例建的这一条
            assertThat(knowledgeService.page(1, 10, "长".repeat(255)).total()).isEqualTo(1);
        } finally {
            // 软删 + 彻底删除，回收站不留
            knowledgeService.deleteItem(id);
            knowledgeService.purgeItem(id);
        }
    }
}
