package com.openforge.security;

import com.openforge.common.api.ApiResponse;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.web.InternalRestClientFactory;
import com.openforge.common.tenant.TenantContext;
import com.openforge.common.tenant.TenantHeaderFilter;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.ParameterizedTypeReference;
import org.springframework.http.MediaType;
import org.springframework.web.client.RestClient;

import java.util.Collection;
import java.util.Map;

/**
 * 审批人目录查询客户端（流程定义部署前校验、发起 / 办理前的运行期预检共用）：批量解析角色编码与用户 id
 * 是否存在、是否在用。不缓存——校验必须读到 auth 的当下状态（刚建的角色要立刻可用，刚停用的要立刻拦下）。
 */
public class PrincipalQueryClient {

    private static final Logger log = LoggerFactory.getLogger(PrincipalQueryClient.class);

    private static final ParameterizedTypeReference<ApiResponse<PrincipalResolution>> TYPE =
            new ParameterizedTypeReference<>() {
            };

    private final RestClient restClient;
    private final String internalToken;

    public PrincipalQueryClient(OpenForgeSecurityProperties properties) {
        this.restClient = InternalRestClientFactory.builder()
                .baseUrl(properties.getAuthBaseUrl())
                .build();
        this.internalToken = properties.getInternalToken();
    }

    public PrincipalResolution resolve(Collection<String> roleCodes, Collection<Long> userIds) {
        ApiResponse<PrincipalResolution> response;
        try {
            response = restClient.post()
                    .uri("/api/v1/internal/principals/resolve")
                    .header("X-Internal-Token", internalToken)
                    // 透传调用者的租户（内部端点不经网关，由调用方显式注入）：auth 按它的可见范围解析，
                    // 别租户的账号 / 角色一律按不存在应答——不然报错就成了跨租户的账号存在性探针
                    //（部署时是部署者的租户，运行期是办理人 / 发起人的租户）
                    .header(TenantHeaderFilter.HEADER_USER_TENANT, String.valueOf(TenantContext.getTenantId()))
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(Map.of("roleCodes", roleCodes, "userIds", userIds))
                    .retrieve()
                    .body(TYPE);
        } catch (Exception e) {
            // fail-closed：auth 不可达（或令牌不对被 401）时业务动作必须失败，不能把没校验过的审批人放过去
            log.warn("审批人目录查询失败: {}", e.toString());
            throw new BizException(ErrorCode.FORBIDDEN, "权限服务暂不可用，请稍后重试");
        }
        if (response == null || response.getCode() != 0 || response.getData() == null) {
            log.warn("审批人目录查询应答异常: code={} message={}", response == null ? "null" : response.getCode(),
                    response == null ? null : response.getMessage());
            if (response != null && response.getCode() == ErrorCode.INVALID_ARGUMENT.getCode()) {
                // auth 按清单上限（角色 200 / 用户 1000）拒了这类请求：原因带回去，别让用户对着一句「查询失败」猜
                throw new BizException(ErrorCode.INVALID_ARGUMENT, "审批人目录查询被拒：" + response.getMessage());
            }
            throw new BizException(ErrorCode.FORBIDDEN, "审批人目录查询失败");
        }
        return response.getData();
    }
}
