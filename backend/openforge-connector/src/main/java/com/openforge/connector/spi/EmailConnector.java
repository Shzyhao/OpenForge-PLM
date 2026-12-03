package com.openforge.connector.spi;

import com.openforge.connector.security.EgressGuard;
import com.openforge.connector.spec.ConnectorSpecs;
import com.openforge.connector.spec.SmtpEmailSpec;
import com.openforge.connector.spec.TemplateRenderer;
import lombok.extern.slf4j.Slf4j;
import org.springframework.mail.SimpleMailMessage;
import org.springframework.mail.javamail.JavaMailSenderImpl;
import org.springframework.stereotype.Component;

import java.util.Map;
import java.util.Properties;
import java.util.concurrent.ConcurrentHashMap;

/**
 * SMTP 邮件连接器（v1.22 连接器扩展包①）：通用 SMTP 出站——发布/变更/审批事件的邮件通知通道。
 * <p>安全：host 经 EgressGuard.checkHost（白名单+私网校验，语义与 HTTP check(url) 对等）；
 * 凭据 {@code SMTP_PASSWORD}（authType SMTP/BASIC 任意，secret 即发件认证密码）——错误消息经脱敏防凭据落日志。
 * <p>实现：JavaMailSender 按 spec 动态装配（host:port:from:username 为缓存键，不注册全局 bean——
 * 每连接器实例自己的 SMTP 配置）。
 */
@Slf4j
@Component
public class EmailConnector implements ConnectorSpi {

    private final EgressGuard egressGuard;
    private final Map<String, JavaMailSenderImpl> senders = new ConcurrentHashMap<>();

    public EmailConnector(EgressGuard egressGuard) {
        this.egressGuard = egressGuard;
    }

    @Override
    public String type() {
        return ConnectorSpecs.TYPE_SMTP_EMAIL;
    }

    @Override
    public ConnectorResult execute(ConnectorExecution execution) {
        SmtpEmailSpec spec = execution.smtpSpec();
        if (spec == null) {
            return ConnectorResult.fail(null, "spec 缺失");
        }
        String secret = execution.credential() == null ? null : execution.credential().secret();
        try {
            // 双保险：Runtime 已做 checkHost，此处保持独立防御（SPI 可被直接调用）。
            // 注：JavaMail 无 DNS 解析注入扩展点（HTTP 的自定 resolver 不可复制）——解析到连接之间
            // 存在 TOFU 窗口，属已知接受项（SMTP 非只读出站高危面，审查 P3 登记性质）
            egressGuard.checkHost(spec.host(), spec.port());
            JavaMailSenderImpl sender = senderOf(spec, secret);
            Map<String, Object> params = execution.params() == null ? Map.of() : execution.params();
            SimpleMailMessage message = new SimpleMailMessage();
            message.setFrom(spec.from());
            // to 渲染占位符后再拆分（#157 修复：原直接 split，{{email}} 原样发给 SMTP）
            message.setTo(java.util.Arrays.stream(
                    String.valueOf(TemplateRenderer.renderTemplate(spec.to(), params)).split(","))
                    .map(String::trim).toArray(String[]::new));
            // 主题强制单行：邮件头不允许换行，参数带 CR/LF 时可注入额外邮件头（2026-11-29 五域审查）
            message.setSubject(TemplateRenderer.singleLine(
                    String.valueOf(TemplateRenderer.renderTemplate(spec.subject(), params))));
            message.setText(String.valueOf(TemplateRenderer.renderTemplate(spec.bodyText(), params)));
            sender.send(message);
            log.info("SMTP 邮件已发送: host={} from={} to={}", spec.host(), spec.from(), spec.to());
            return ConnectorResult.ok(null, "sent to " + spec.to(), false);
        } catch (com.openforge.common.api.BizException e) {
            throw e; // EGRESS_BLOCKED 语义上抛（BLOCKED 落日志）
        } catch (Exception e) {
            log.warn("SMTP 发送失败: host={} — {}", spec.host(), e.getMessage());
            return ConnectorResult.fail(null, "邮件发送失败: " + sanitize(e.getMessage(), secret));
        }
    }

    /** 按 spec 动态装配 JavaMailSender（缓存键含认证用户名，避免凭据串台）。 */
    private JavaMailSenderImpl senderOf(SmtpEmailSpec spec, String secret) {
        String username = spec.from();
        String key = spec.host() + ":" + spec.port() + ":" + spec.from() + ":"
                + (secret == null ? "anon" : Integer.toHexString(java.util.Arrays.hashCode(secret.toCharArray())));
        return senders.computeIfAbsent(key, k -> {
            JavaMailSenderImpl impl = new JavaMailSenderImpl();
            impl.setHost(spec.host());
            impl.setPort(spec.port());
            impl.setDefaultEncoding("UTF-8");
            Properties props = impl.getJavaMailProperties();
            props.put("mail.smtp.connectiontimeout", String.valueOf(spec.timeoutMs()));
            props.put("mail.smtp.timeout", String.valueOf(spec.timeoutMs()));
            props.put("mail.smtp.writetimeout", String.valueOf(spec.timeoutMs()));
            if (spec.starttls()) {
                props.put("mail.smtp.starttls.enable", "true");
            }
            if (secret != null && !secret.isBlank()) {
                impl.setUsername(username);
                impl.setPassword(secret);
                props.put("mail.smtp.auth", "true");
            }
            return impl;
        });
    }

    /** 凭据脱敏（HttpRestConnector 同款语义）：secret 出现即替换 ***。 */
    private String sanitize(String text, String secret) {
        if (text == null) {
            return null;
        }
        if (secret != null && !secret.isBlank() && text.contains(secret)) {
            return text.replace(secret, "***");
        }
        return text;
    }
}
