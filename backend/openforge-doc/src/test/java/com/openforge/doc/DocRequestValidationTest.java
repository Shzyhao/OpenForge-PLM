package com.openforge.doc;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.doc.client.NumberClient;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PermissionView;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentMatchers;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import java.util.List;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.startsWith;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;

/** 文档接口入参校验：标题按列宽（VARCHAR(255)）在入口拦住——此前只有 @NotBlank，超长标题要到落库才被拒。 */
@SpringBootTest
@AutoConfigureMockMvc
class DocRequestValidationTest {

    private static final ObjectMapper JSON = com.fasterxml.jackson.databind.json.JsonMapper.builder().build();
    /** 与 DocIntegrationTest 的取号区间错开（跨测试类共享 H2，文档编号唯一） */
    private static final AtomicLong DOC_SEQ = new AtomicLong(9_000_000_000L);

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private JdbcTemplate jdbc;

    @MockBean
    private NumberClient numberClient;

    @MockBean
    private PermissionQueryClient permissionQueryClient;

    @BeforeEach
    void stub() {
        when(numberClient.next("doc")).thenAnswer(i -> "D" + String.format("%010d", DOC_SEQ.incrementAndGet()));
        when(permissionQueryClient.fetch(ArgumentMatchers.eq(1L)))
                .thenReturn(new PermissionView(1L, "USER", List.of("USER"), List.of("doc:create")));
    }

    @Test
    @DisplayName("新建文档：标题 255 字符放行、256 字符在入口拒绝（列宽 VARCHAR(255)）")
    void titleLengthCheckedAtEntry() throws Exception {
        String content = "{\"title\":\"%s\",\"docType\":\"SPEC\"}";

        // 入口即拒（参数校验 1000）：不到落库那一步
        mockMvc.perform(post("/api/v1/docs").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content(content.formatted("长".repeat(256))))
                .andExpect(jsonPath("$.code").value(1000))
                .andExpect(jsonPath("$.message").value(startsWith("title:")));

        MvcResult ok = mockMvc.perform(post("/api/v1/docs").header("X-User-Id", 1)
                        .contentType(MediaType.APPLICATION_JSON).content(content.formatted("长".repeat(255))))
                .andExpect(jsonPath("$.code").value(0))
                .andReturn();
        long id = JSON.readTree(ok.getResponse().getContentAsString()).path("data").path("id").asLong();
        try {
            assertThat(jdbc.queryForObject("SELECT CHAR_LENGTH(title) FROM doc_info WHERE id = ?", Integer.class, id))
                    .isEqualTo(255);
        } finally {
            jdbc.update("DELETE FROM doc_info WHERE id = ?", id);
        }
    }
}
