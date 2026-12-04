package com.openforge.connector.dto;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 通知渠道连接器模板（v1.26 设计 §3）：每类型一份最小合法 spec 骨架（含 notify.created
 * 事件变量占位——{{title}}/{{content}}/{{email}} 由 TemplateRenderer 按触发 payload 渲染），
 * 前端"从模板新建"预填，用户只需补连接信息（host/webhook/凭据）与触发配置。
 *
 * <p>模板变量必须在 {@code parameterSchema.properties} 声明：spec 校验做占位符闭包检查
 * （{@code ConnectorSpecs}），未声明的 {{var}} 一律 6006——模板自身过不了校验等于
 * 「从模板新建」保存必败（v1.46 e2e 实锤，此前四个模板均缺 parameterSchema）。
 * {@code ConnectorSpecsTest#presetsAreValidSpecs} 钉住每个模板可被各自类型的解析器接受。
 */
public record ConnectorPreset(String connType, String name, String description,
                              Map<String, Object> spec,
                              List<Map<String, Object>> variables) {

    public static List<ConnectorPreset> notifyPresets() {
        return List.of(
                new ConnectorPreset("SMTP_EMAIL", "邮件通知", "按 notify.created 收件人 email 发送站内事件邮件",
                        spec(params("email", "title", "content"),
                                "host", "smtp.example.com",
                                // 连接器只支持 STARTTLS（无隐式 TLS）：587+starttls 才是能跑通的起点；
                                // 原模板 465（隐式 TLS 端口）且不带 starttls——页面默认 true、后端解析默认 false
                                "port", 587,
                                "starttls", true,
                                "from", "plm@example.com",
                                "to", "{{email}}",
                                "subject", "[OpenForge] {{title}}",
                                "bodyText", "{{content}}\n\n—— OpenForge PLM 站内通知转发"),
                        List.of(var("email", "收件人邮箱（notify.created 携带）"),
                                var("title", "通知标题"), var("content", "通知内容"))),
                new ConnectorPreset("DINGTALK_BOT", "钉钉群通知", "站内事件转发钉钉群机器人（加签）",
                        spec(params("title", "content"),
                                "webhookUrl", "https://oapi.dingtalk.com/robot/send?access_token=REPLACE_ME",
                                "msgtype", "text",
                                "title", "OpenForge 通知",
                                "textTemplate", "[{{title}}]\n{{content}}"),
                        List.of(var("title", "通知标题"), var("content", "通知内容"))),
                new ConnectorPreset("FEISHU_BOT", "飞书群通知", "站内事件转发飞书群机器人（payload 内加签）",
                        spec(params("title", "content"),
                                "webhookUrl", "https://open.feishu.cn/open-apis/bot/v2/hook/REPLACE_ME",
                                "msgType", "text",
                                "textTemplate", "[{{title}}]\n{{content}}"),
                        List.of(var("title", "通知标题"), var("content", "通知内容"))),
                new ConnectorPreset("HTTP_REST", "通用 Webhook", "站内事件 POST 到任意外部端点（requestTemplate 渲染）",
                        // requestTemplate 形状=设计文档 §4.1（body 子对象承载模板），与页面写出的形状一致
                        spec(params("title", "content"),
                                "method", "POST",
                                "url", "https://example.com/hook/openforge",
                                "requestTemplate", Map.of("body",
                                        ordered("title", "{{title}}", "content", "{{content}}"))),
                        List.of(var("title", "通知标题"), var("content", "通知内容"))));
    }

    private static Map<String, Object> var(String name, String desc) {
        return Map.of("name", name, "description", desc);
    }

    /** 模板变量 → parameterSchema（全部声明为 string，不设 required——payload 缺键时由渲染期按缺参报错）。 */
    private static Map<String, Object> params(String... names) {
        Map<String, Object> properties = new LinkedHashMap<>();
        for (String n : names) {
            properties.put(n, Map.of("type", "string"));
        }
        Map<String, Object> schema = new LinkedHashMap<>();
        schema.put("type", "object");
        schema.put("properties", properties);
        return schema;
    }

    /**
     * 键值对 → 有序 Map。Map.of 的迭代序每个 JVM 实例随机（SALT）——同一模板在 mono 与独立服务里
     * 序不同，页面回显的模板文本顺序随重启漂移（2026-12-04 full 形态 e2e 实纱）。
     */
    private static Map<String, Object> ordered(Object... kv) {
        Map<String, Object> map = new LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) {
            map.put(String.valueOf(kv[i]), kv[i + 1]);
        }
        return map;
    }

    /** schemaVersion=1 + parameterSchema + 各类型自有键（LinkedHashMap 保持键序，页面回显稳定）。 */
    private static Map<String, Object> spec(Map<String, Object> parameterSchema, Object... kv) {
        Map<String, Object> spec = new LinkedHashMap<>();
        spec.put("schemaVersion", 1);
        for (int i = 0; i < kv.length; i += 2) {
            spec.put(String.valueOf(kv[i]), kv[i + 1]);
        }
        spec.put("parameterSchema", parameterSchema);
        return spec;
    }
}
