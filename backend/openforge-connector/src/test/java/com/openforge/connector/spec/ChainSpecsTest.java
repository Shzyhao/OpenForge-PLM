package com.openforge.connector.spec;

import com.openforge.common.api.BizException;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** 链规格解析/校验矩阵（P3 刀1，设计 §14.3）。 */
class ChainSpecsTest {

    private static final com.fasterxml.jackson.databind.ObjectMapper MAPPER =
            new com.fasterxml.jackson.databind.ObjectMapper();

    private Map<String, Object> httpStep(String key, String url) {
        return Map.of("key", key, "type", "HTTP_REST",
                "spec", Map.of("schemaVersion", 1, "method", "GET", "url", url));
    }

    @Test
    @DisplayName("isChain 判定：schemaVersion=2 为链；v1/解析失败非链")
    void isChainDetection() throws Exception {
        assertThat(ChainSpecs.isChain(Map.of("schemaVersion", 2, "steps", List.of()))).isTrue();
        assertThat(ChainSpecs.isChain(Map.of("schemaVersion", 1))).isFalse();
        assertThat(ChainSpecs.isChainJson("{\"schemaVersion\":2,\"steps\":[]}", MAPPER)).isTrue();
        assertThat(ChainSpecs.isChainJson("{\"schemaVersion\":1,\"method\":\"GET\"}", MAPPER)).isFalse();
        assertThat(ChainSpecs.isChainJson("{broken", MAPPER)).isFalse();
    }

    @Test
    @DisplayName("合法两步链解析：steps/branches typed 还原")
    void parseValidChain() {
        Map<String, Object> spec = Map.of(
                "schemaVersion", 2,
                "steps", List.of(
                        httpStep("fetch", "http://localhost:8080/a"),
                        Map.of("key", "load", "type", "HTTP_REST", "name", "  加载  ",
                                "spec", Map.of("schemaVersion", 1, "method", "GET",
                                        "url", "http://localhost:8080/b?token={{steps.fetch.body.t}}"),
                                "params", Map.of("x", 1), "continueOnError", true, "x", 5, "y", 6)),
                "branches", List.of(Map.of("from", "fetch", "to", "load", "expr", "#steps.fetch.httpStatus == 200")));
        ChainSpecs.Chain chain = ChainSpecs.parse(spec, MAPPER, null);
        assertThat(chain.steps()).hasSize(2);
        assertThat(chain.steps().get(1).key()).isEqualTo("load");
        assertThat(chain.steps().get(1).name()).as("步骤显示名去首尾空白后保留").isEqualTo("加载");
        assertThat(chain.steps().get(0).name()).isNull();
        assertThat(chain.steps().get(1).continueOnError()).isTrue();
        assertThat(chain.steps().get(1).x()).isEqualTo(5);
        assertThat(chain.branches()).hasSize(1);
    }

    @Test
    @DisplayName("分支表达式设计态语法校验（复核③）：非法 SpEL 在 parse 即拒绝")
    void branchExprSyntaxValidatedAtDesignTime() {
        Map<String, Object> spec = Map.of(
                "schemaVersion", 2,
                "steps", List.of(
                        httpStep("a", "http://localhost:8080/a"),
                        httpStep("b", "http://localhost:8080/b")),
                "branches", List.of(Map.of("from", "a", "to", "b", "expr", "this is( not &&spel")));
        assertThatThrownBy(() -> ChainSpecs.parse(spec, MAPPER, null))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("分支表达式语法不合法");
    }

    @Test
    @DisplayName("校验拒绝矩阵：空 steps/超上限/key 重复非法/缺 spec/分支端点未声明/空 expr")
    void validationRejections() {
        Map<String, Object> base = Map.of("schemaVersion", 2,
                "steps", List.of(httpStep("a", "http://localhost:8080/a")));
        assertThatThrownBy(() -> ChainSpecs.parse(Map.of("schemaVersion", 2), MAPPER, null))
                .isInstanceOf(BizException.class);
        assertThatThrownBy(() -> ChainSpecs.parse(
                Map.of("schemaVersion", 2, "steps", List.of()), MAPPER, null))
                .isInstanceOf(BizException.class);
        // 步数上限
        List<Map<String, Object>> tooMany = new java.util.ArrayList<>();
        for (int i = 0; i < ChainSpecs.MAX_STEPS + 1; i++) {
            tooMany.add(httpStep("s" + i, "http://localhost:8080/x"));
        }
        assertThatThrownBy(() -> ChainSpecs.parse(
                Map.of("schemaVersion", 2, "steps", tooMany), MAPPER, null))
                .isInstanceOf(BizException.class).hasMessageContaining("上限");
        // key 非法/重复
        assertThatThrownBy(() -> ChainSpecs.parse(Map.of("schemaVersion", 2,
                "steps", List.of(httpStep("Bad-Key", "http://localhost:8080/a"))), MAPPER, null))
                .isInstanceOf(BizException.class);
        assertThatThrownBy(() -> ChainSpecs.parse(Map.of("schemaVersion", 2,
                "steps", List.of(httpStep("a", "http://localhost:8080/a"),
                        httpStep("a", "http://localhost:8080/b"))), MAPPER, null))
                .isInstanceOf(BizException.class).hasMessageContaining("重复");
        // 步骤缺 spec
        assertThatThrownBy(() -> ChainSpecs.parse(Map.of("schemaVersion", 2,
                "steps", List.of(Map.of("key", "a", "type", "HTTP_REST"))), MAPPER, null))
                .isInstanceOf(BizException.class);
        // 步骤 spec 非法（url 缺 host）
        assertThatThrownBy(() -> ChainSpecs.parse(Map.of("schemaVersion", 2,
                "steps", List.of(httpStep("a", "http://"))), MAPPER, null))
                .isInstanceOf(BizException.class);
        // 分支端点未声明 / 空 expr
        assertThatThrownBy(() -> ChainSpecs.parse(Map.of("schemaVersion", 2,
                "steps", List.of(httpStep("a", "http://localhost:8080/a")),
                "branches", List.of(Map.of("from", "a", "to", "ghost", "expr", "true"))), MAPPER, null))
                .isInstanceOf(BizException.class);
        // 默认分支（expr 留空）合法但每 from 至多一个（两条空 expr → 拒绝）
        assertThatThrownBy(() -> ChainSpecs.parse(Map.of("schemaVersion", 2,
                "steps", List.of(httpStep("a", "http://localhost:8080/a"),
                        httpStep("b", "http://localhost:8080/b"),
                        httpStep("c", "http://localhost:8080/c")),
                "branches", List.of(
                        Map.of("from", "a", "to", "b"),
                        Map.of("from", "a", "to", "c"))), MAPPER, null))
                .isInstanceOf(BizException.class).hasMessageContaining("默认分支");
    }

    @Test
    @DisplayName("canonical 化：continueOnError=false/缺省坐标不输出；params 空省略")
    void normalizeOutput() {
        Map<String, Object> normalized = ChainSpecs.normalize(Map.of(
                "schemaVersion", 2,
                "steps", List.of(
                        httpStep("a", "http://localhost:8080/a"),
                        Map.of("key", "b", "type", "HTTP_REST", "name", "加载",
                                "spec", Map.of("schemaVersion", 1, "method", "GET", "url", "http://localhost:8080/b"),
                                "params", Map.of(), "continueOnError", false, "x", 1))), MAPPER, null);
        assertThat(normalized.get("schemaVersion")).isEqualTo(2);
        List<Map<String, Object>> steps = castList(normalized.get("steps"));
        assertThat(steps).hasSize(2);
        assertThat(steps.get(0)).doesNotContainKeys("name", "params", "continueOnError", "x", "y");
        assertThat(steps.get(1)).doesNotContainKeys("params", "continueOnError", "y");
        assertThat(steps.get(1)).containsEntry("x", 1).containsEntry("name", "加载");
    }

    @Test
    @DisplayName("SMTP_EMAIL 步骤：允许进链、步骤上下文占位符豁免声明、name 随 canonical 化保留")
    void smtpStepAllowedWithContextPlaceholder() {
        Map<String, Object> smtp = Map.of(
                "key", "notify", "name", "发邮件", "type", "SMTP_EMAIL",
                "spec", Map.of(
                        "schemaVersion", 1, "host", "smtp.example.com", "port", 587,
                        "starttls", true, "from", "plm@example.com", "to", "ops@example.com",
                        "subject", "【链】{{steps.fetch.body.token}}",
                        "bodyText", "令牌 {{steps.fetch.body.token}}；备注 {{params.note}}",
                        "parameterSchema", Map.of("type", "object", "properties", Map.of())));
        Map<String, Object> spec = Map.of("schemaVersion", 2,
                "steps", List.of(httpStep("fetch", "http://localhost:8080/a"), smtp));
        ChainSpecs.Chain chain = ChainSpecs.parse(spec, MAPPER, null);
        assertThat(chain.steps()).hasSize(2);
        assertThat(chain.steps().get(1).type()).isEqualTo("SMTP_EMAIL");
        assertThat(chain.steps().get(1).name()).isEqualTo("发邮件");
        List<Map<String, Object>> steps = castList(ChainSpecs.normalize(spec, MAPPER, null).get("steps"));
        assertThat(steps.get(1)).containsEntry("name", "发邮件")
                .containsEntry("type", "SMTP_EMAIL");
    }

    @Test
    @DisplayName("步骤 name 纯空白视同缺省：parse 为 null、normalize 不输出")
    void blankNameTreatedAsAbsent() {
        Map<String, Object> step = Map.of("key", "a", "type", "HTTP_REST", "name", "   ",
                "spec", Map.of("schemaVersion", 1, "method", "GET", "url", "http://localhost:8080/a"));
        Map<String, Object> spec = Map.of("schemaVersion", 2, "steps", List.of(step));
        ChainSpecs.Chain chain = ChainSpecs.parse(spec, MAPPER, null);
        assertThat(chain.steps().get(0).name()).isNull();
        List<Map<String, Object>> steps = castList(ChainSpecs.normalize(spec, MAPPER, null).get("steps"));
        assertThat(steps.get(0)).doesNotContainKey("name");
    }

    @Test
    @DisplayName("链内 SMTP 步骤同样走单步 spec 校验；其它通知类型（钉钉 / 飞书）仍拒绝")
    void smtpStepValidationAndOtherNotifyTypesStillRejected() {
        // 缺 host：parseSmtpEmail 拒绝
        assertThatThrownBy(() -> ChainSpecs.parse(Map.of("schemaVersion", 2,
                "steps", List.of(Map.of("key", "notify", "type", "SMTP_EMAIL",
                        "spec", Map.of("schemaVersion", 1, "from", "plm@example.com",
                                "to", "ops@example.com", "subject", "s")))), MAPPER, null))
                .isInstanceOf(BizException.class);
        // 未声明的普通占位符：仍按闭包拒绝
        assertThatThrownBy(() -> ChainSpecs.parse(Map.of("schemaVersion", 2,
                "steps", List.of(Map.of("key", "notify", "type", "SMTP_EMAIL",
                        "spec", Map.of("schemaVersion", 1, "host", "smtp.example.com",
                                "from", "plm@example.com", "to", "ops@example.com",
                                "subject", "{{undeclared}}")))), MAPPER, null))
                .isInstanceOf(BizException.class).hasMessageContaining("parameterSchema");
        // 钉钉 / 飞书未放开
        assertThatThrownBy(() -> ChainSpecs.parse(Map.of("schemaVersion", 2,
                "steps", List.of(Map.of("key", "notify", "type", "DINGTALK_BOT",
                        "spec", Map.of("schemaVersion", 1, "webhookUrl", "https://example.com/x",
                                "textTemplate", "hi")))), MAPPER, null))
                .isInstanceOf(BizException.class).hasMessageContaining("不支持的步骤类型");
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> castList(Object o) {
        return (List<Map<String, Object>>) o;
    }
}
