package com.openforge.connector.spi;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.util.HashMap;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * 请求体模板取值（设计文档 §4.1）：单键 {body:{…}} 取 body；其余扁平形态整体即模板。
 */
class HttpRestConnectorBodyTemplateTest {

    @Test
    @DisplayName("单键 {body:{…}} → 取 body；扁平形态 → 整体即模板")
    void bodyTemplateOf() {
        Map<String, Object> nested = Map.of("body", Map.of("a", "{{a}}"));
        assertThat(HttpRestConnector.bodyTemplateOf(nested)).isEqualTo(Map.of("a", "{{a}}"));

        Map<String, Object> flat = Map.of("title", "{{title}}", "content", "static");
        assertThat(HttpRestConnector.bodyTemplateOf(flat)).isEqualTo(flat);
    }

    @Test
    @DisplayName("body 不是对象（扁平模板里的字面键）→ 不剥层，整体即模板")
    void literalBodyKeyIsNotUnwrapped() {
        Map<String, Object> literal = new HashMap<>();
        literal.put("body", "plain text");
        literal.put("title", "{{title}}");
        assertThat(HttpRestConnector.bodyTemplateOf(literal)).isEqualTo(literal);
    }

    @Test
    @DisplayName("扁平模板里 body 是对象但另有兄弟键 → 不剥层（审查 P2：否则兄弟键静默丢失）")
    void bodyObjectWithSiblingsIsNotUnwrapped() {
        Map<String, Object> flat = new HashMap<>();
        flat.put("body", Map.of("text", "hi"));
        flat.put("title", "x");
        assertThat(HttpRestConnector.bodyTemplateOf(flat)).isEqualTo(flat);
    }
}
