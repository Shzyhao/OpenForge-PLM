package com.openforge.connector.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.sql.LikeEscape;
import com.openforge.common.tenant.TenantContext;
import com.openforge.connector.crypto.AesGcmCipher;
import com.openforge.connector.dto.AiProviderResponse;
import com.openforge.connector.dto.PageResponse;
import com.openforge.connector.dto.ProviderTestResponse;
import com.openforge.connector.dto.SaveAiProviderRequest;
import com.openforge.connector.entity.AiProvider;
import com.openforge.connector.mapper.AiProviderMapper;
import com.openforge.connector.security.EgressGuard;
import lombok.extern.slf4j.Slf4j;
import org.apache.hc.client5.http.config.RequestConfig;
import org.apache.hc.client5.http.impl.classic.CloseableHttpClient;
import org.apache.hc.client5.http.classic.methods.HttpUriRequestBase;
import org.apache.hc.core5.util.Timeout;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.net.URI;
import java.util.List;

/**
 * AI 供应商服务（集成编排器 MVP 设计 §12.1 P2-1）：LLM 供应商即"AI 连接器"——
 * base_url + api_key（AES-GCM 复用凭据加密体系）+ 模型 + 降级链优先级。
 * 连通性测试由 Java 侧代理执行（key 不出服务）；出站一律过 EgressGuard，
 * 连接级走共享出站客户端的固定解析校验（R6 SSRF 根治，v1.19.0）。
 */
@Slf4j
@Service
public class AiProviderService {

    private final AiProviderMapper providerMapper;
    private final AesGcmCipher cipher;
    private final EgressGuard egressGuard;
    private final CloseableHttpClient httpClient;
    private final com.openforge.connector.client.AuthAuditClient auditClient;

    public AiProviderService(AiProviderMapper providerMapper, AesGcmCipher cipher, EgressGuard egressGuard,
                             CloseableHttpClient outboundHttpClient,
                             com.openforge.connector.client.AuthAuditClient auditClient) {
        this.providerMapper = providerMapper;
        this.cipher = cipher;
        this.egressGuard = egressGuard;
        this.httpClient = outboundHttpClient;
        this.auditClient = auditClient;
    }

    @Transactional
    public AiProviderResponse create(SaveAiProviderRequest request, Long userId) {
        checkCode(request.getProviderCode());
        requireUrl(request.getBaseUrl());
        requireModel(request.getModel());
        requireKey(request.getApiKey());
        Long existed = providerMapper.selectCount(new LambdaQueryWrapper<AiProvider>()
                .eq(AiProvider::getProviderCode, request.getProviderCode()));
        if (existed > 0) {
            throw new BizException(ErrorCode.CONN_CODE_EXISTS, "供应商编码已存在: " + request.getProviderCode());
        }
        providerMapper.purgeDeletedByCode(TenantContext.getTenantId(), request.getProviderCode());
        if (!cipher.available()) {
            throw new BizException(ErrorCode.CONN_MASTER_KEY_MISSING);
        }
        AiProvider provider = new AiProvider();
        applyRequest(provider, request, true);
        provider.setApiKeyEnc(cipher.encrypt(request.getApiKey()));
        provider.setTenantId(TenantContext.getTenantId());
        provider.setCreatedBy(userId);
        providerMapper.insert(provider);
        auditClient.record(userId, "AI_PROVIDER_CREATE", "AI_PROVIDER", provider.getProviderCode(),
                "新建 AI 供应商 " + provider.getProviderName() + "（" + provider.getModel()
                        + (provider.getEnabled() != null && provider.getEnabled() == 1 ? "，启用" : "，停用") + "）");
        return AiProviderResponse.from(provider);
    }

    /** apiKey 留空 = 仅更新其余字段（key 不回显、无法原样读回）。
     *  例外（2026-11-29 五域审查）：修改 baseUrl 必须同时重新输入 apiKey——否则持有 ai:manage 者可把
     *  已存密钥导向白名单内的另一台主机（密钥随请求外发）。providerCode 创建后不可变。 */
    @Transactional
    public AiProviderResponse update(Long id, SaveAiProviderRequest request, Long userId) {
        AiProvider provider = requireProvider(id);
        Integer oldEnabled = provider.getEnabled();
        boolean keyProvided = request.getApiKey() != null && !request.getApiKey().isBlank();
        boolean urlChanged = request.getBaseUrl() != null && !request.getBaseUrl().isBlank()
                && !request.getBaseUrl().trim().equals(provider.getBaseUrl());
        if (urlChanged && !keyProvided) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT,
                    "修改 baseUrl 须同时重新输入 API Key（已存密钥不得导向新的主机）");
        }
        applyRequest(provider, request, false);
        if (keyProvided) {
            provider.setApiKeyEnc(cipher.encrypt(request.getApiKey()));
        }
        provider.setUpdatedBy(userId);
        providerMapper.updateById(provider);
        String transition = oldEnabled != null && provider.getEnabled() != null && !oldEnabled.equals(provider.getEnabled())
                ? (provider.getEnabled() == 1 ? "，启用" : "，停用") : "";
        auditClient.record(userId, "AI_PROVIDER_UPDATE", "AI_PROVIDER", provider.getProviderCode(),
                "更新 AI 供应商 " + provider.getProviderName() + "（" + provider.getModel() + "）"
                        + transition
                        + (request.getApiKey() != null && !request.getApiKey().isBlank() ? "，含 key 轮换" : ""));
        return AiProviderResponse.from(provider);
    }

    /** 列表（降级链顺序）。keyword 非空时按编码 / 名称模糊匹配，通配符按字面匹配；两个 LIKE 成组（理由同凭据列表）。 */
    public PageResponse<AiProviderResponse> page(long page, long pageSize, String keyword) {
        LambdaQueryWrapper<AiProvider> wrapper = new LambdaQueryWrapper<AiProvider>()
                .orderByAsc(AiProvider::getPriority)
                .orderByAsc(AiProvider::getId);
        if (keyword != null && !keyword.isBlank()) {
            String kw = LikeEscape.escape(keyword.trim());
            wrapper.and(w -> w.like(AiProvider::getProviderCode, kw).or().like(AiProvider::getProviderName, kw));
        }
        Page<AiProvider> result = providerMapper.selectPage(
                new Page<>(page, Math.min(Math.max(pageSize, 1), 200)), wrapper);
        return PageResponse.from(result, AiProviderResponse::from);
    }

    @Transactional
    public void delete(Long id, Long userId) {
        AiProvider provider = requireProvider(id);
        providerMapper.deleteById(id);
        auditClient.record(userId, "AI_PROVIDER_DELETE", "AI_PROVIDER", provider.getProviderCode(),
                "删除 AI 供应商 " + provider.getProviderName() + "（" + provider.getModel() + "）");
    }

    /**
     * 连通性测试：GET {baseUrl}/models（OpenAI 兼容），Bearer 认证，2xx = 可用。
     * 出站过 EgressGuard；apiKey 仅内存态。
     */
    public ProviderTestResponse test(Long id) {
        AiProvider provider = requireProvider(id);
        String url = trimTrailingSlash(provider.getBaseUrl()) + "/models";
        egressGuard.check(url);
        long start = System.currentTimeMillis();
        ProviderTestResponse response = new ProviderTestResponse();
        try {
            HttpUriRequestBase request = new HttpUriRequestBase("GET", URI.create(url));
            request.setConfig(RequestConfig.custom()
                    .setConnectionRequestTimeout(Timeout.ofSeconds(10))
                    .setResponseTimeout(Timeout.ofMilliseconds(
                            Math.min(provider.getTimeoutMs(), 30_000)))
                    .build());
            request.setHeader("Authorization", "Bearer " + cipher.decrypt(provider.getApiKeyEnc()));
            try (var httpResponse = httpClient.execute(request)) {
                response.setHttpStatus(httpResponse.getCode());
                response.setStatus(httpResponse.getCode() >= 200 && httpResponse.getCode() < 300
                        ? "SUCCESS" : "FAILED");
                if (response.getStatus().equals("FAILED")) {
                    response.setError("上游返回 " + httpResponse.getCode());
                }
            }
        } catch (BizException e) {
            throw e;
        } catch (Exception e) {
            response.setStatus("FAILED");
            response.setError("连接失败: " + e.getClass().getSimpleName());
        }
        response.setDurationMs(System.currentTimeMillis() - start);
        return response;
    }

    /** ai-gateway 内部拉取（X-Internal-Token 保护，controller 校验）：enabled 供应商按降级链排序，含解密 key。 */
    public List<DecryptedProvider> enabledChain() {
        return providerMapper.selectList(new LambdaQueryWrapper<AiProvider>()
                        .eq(AiProvider::getEnabled, 1)
                        .orderByAsc(AiProvider::getPriority)
                        .orderByAsc(AiProvider::getId))
                .stream()
                .map(p -> {
                    try {
                        return new DecryptedProvider(p.getBaseUrl(), cipher.decrypt(p.getApiKeyEnc()),
                                p.getModel(), p.getTimeoutMs());
                    } catch (Exception e) {
                        // 单 provider 密文损坏跳过（子代理实锤：任一行失败曾整链抛错致降级全失）
                        org.slf4j.LoggerFactory.getLogger(AiProviderService.class)
                                .warn("AI provider key decrypt failed, skip: {}", p.getProviderCode(), e);
                        return null;
                    }
                })
                .filter(java.util.Objects::nonNull)
                .toList();
    }

    /** create=true：缺省字段落默认值（timeoutMs=60s/enabled=1/priority=100）；
     *  create=false（更新）：缺省=保持原值——2026-11-28 审查 #10 实锤：前端启停只发 {enabled}，
     *  原实现把 timeoutMs/priority 重置回默认值。 */
    private void applyRequest(AiProvider provider, SaveAiProviderRequest request, boolean create) {
        if (create && request.getProviderCode() != null) {
            provider.setProviderCode(request.getProviderCode());
        }
        if (request.getProviderName() != null) {
            provider.setProviderName(request.getProviderName());
        }
        if (request.getBaseUrl() != null) {
            provider.setBaseUrl(request.getBaseUrl().trim());
        }
        if (request.getModel() != null) {
            provider.setModel(request.getModel().trim());
        }
        if (create) {
            provider.setTimeoutMs(request.getTimeoutMs() == null ? 60_000
                    : Math.max(1_000, Math.min(request.getTimeoutMs(), 120_000)));
            provider.setEnabled(request.getEnabled() == null || request.getEnabled() == 1 ? 1 : 0);
            provider.setPriority(request.getPriority() == null ? 100 : request.getPriority());
        } else {
            if (request.getTimeoutMs() != null) {
                provider.setTimeoutMs(Math.max(1_000, Math.min(request.getTimeoutMs(), 120_000)));
            }
            if (request.getEnabled() != null) {
                provider.setEnabled(request.getEnabled() == 1 ? 1 : 0);
            }
            if (request.getPriority() != null) {
                provider.setPriority(request.getPriority());
            }
        }
    }

    private AiProvider requireProvider(Long id) {
        AiProvider provider = providerMapper.selectById(id);
        if (provider == null) {
            throw new BizException(ErrorCode.CONN_NOT_FOUND, "AI 供应商不存在");
        }
        return provider;
    }

    private void checkCode(String code) {
        if (code == null || !code.matches("^[a-z][a-z0-9_]{2,63}$")) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT,
                    "providerCode 须匹配 ^[a-z][a-z0-9_]{2,63}$: " + code);
        }
    }

    private void requireUrl(String baseUrl) {
        if (baseUrl == null || baseUrl.isBlank()) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "baseUrl 不能为空");
        }
        String scheme = URI.create(baseUrl.trim()).getScheme();
        if (!"http".equals(scheme) && !"https".equals(scheme)) {
            throw new BizException(ErrorCode.CONN_SPEC_INVALID, "baseUrl 仅支持 http/https");
        }
    }

    private void requireModel(String model) {
        if (model == null || model.isBlank()) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "model 不能为空");
        }
    }

    private void requireKey(String apiKey) {
        if (apiKey == null || apiKey.isBlank()) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "apiKey 不能为空");
        }
    }

    private String trimTrailingSlash(String baseUrl) {
        return baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    /** 内部配置视图（解密后；仅经 /internal 端点 + 内部令牌提供给 ai-gateway）。 */
    public record DecryptedProvider(String baseUrl, String apiKey, String model, Integer timeoutMs) {
    }
}
