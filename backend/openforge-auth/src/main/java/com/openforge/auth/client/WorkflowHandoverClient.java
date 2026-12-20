package com.openforge.auth.client;

import com.openforge.common.api.ApiResponse;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.tenant.TenantContext;
import com.openforge.common.tenant.TenantHeaderFilter;
import com.openforge.common.web.InternalRestClientFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.ParameterizedTypeReference;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatusCode;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import java.util.HashMap;
import java.util.Map;

/**
 * 流程引擎的审批交接接口（auth 在停用 / 启用用户时调用；直连流程服务，不经网关）。
 * 用户停用之后名下的审批要有交接人接手——待办改派、在途流程改派、委托规则失效都落在流程服务那边，
 * 本类只负责四件事的往返：查名下没办完的事、指定交接人、撤销交接关系、让委托规则失效。
 * 租户透传的是**被交接的用户**所属的租户（不是操作者的）：交接关系存在流程侧、按租户过滤，
 * 落在操作者的租户下，对方租户的实例推进时就查不到这条交接。
 */
@Component
public class WorkflowHandoverClient {

    /** 名下没办完的事：未办理的待办数、在途流程里之后还要走到他这一步的实例数；handoverTo = 现任交接人（没有为 null）。 */
    public record Pending(long openTasks, long runningInstances, Long handoverTo) {
    }

    public record Result(long fromUserId, long toUserId, int transferredTasks, long runningInstances) {
    }

    private static final ParameterizedTypeReference<ApiResponse<Pending>> PENDING =
            new ParameterizedTypeReference<>() {
            };
    private static final ParameterizedTypeReference<ApiResponse<Result>> RESULT =
            new ParameterizedTypeReference<>() {
            };
    private static final ParameterizedTypeReference<ApiResponse<Boolean>> BOOLEAN =
            new ParameterizedTypeReference<>() {
            };
    private static final ParameterizedTypeReference<ApiResponse<Integer>> EXPIRED =
            new ParameterizedTypeReference<>() {
            };

    private final RestClient restClient;

    // 两个构造器并存时 Spring 不会自己挑：这个才是容器用的（另一个只给测试绑 MockRestServiceServer）
    @org.springframework.beans.factory.annotation.Autowired
    public WorkflowHandoverClient(
            @Value("${openforge.workflow.base-url:http://localhost:8084}") String workflowBaseUrl,
            @Value("${openforge.internal.token:openforge-internal-dev-token}") String internalToken) {
        this(InternalRestClientFactory.builder().baseUrl(workflowBaseUrl), internalToken);
    }

    /** 测试用：直接给 RestClient 的 builder（MockRestServiceServer 要绑在它上面）。 */
    WorkflowHandoverClient(RestClient.Builder builder, String internalToken) {
        this.restClient = builder.defaultHeader("X-Internal-Token", internalToken).build();
    }

    /** @param tenantId 被交接的用户所属的租户，流程侧按它落交接关系；null 按当前上下文 */
    public Pending pending(Long userId, Long tenantId) {
        return call(HttpMethod.GET, "/api/v1/workflow/internal/handovers/{id}/pending", userId, null, tenantId,
                PENDING, "查询待交接事项失败: ");
    }

    public Result handover(Long fromUserId, Long toUserId, Long operatorId, String reason, Long tenantId) {
        Map<String, Object> body = new HashMap<>();
        body.put("fromUserId", fromUserId);
        body.put("toUserId", toUserId);
        body.put("operatorId", operatorId);
        body.put("reason", reason);
        return call(HttpMethod.POST, "/api/v1/workflow/internal/handovers", null, body, tenantId, RESULT,
                "流程服务没有完成交接: ");
    }

    /** 让某人发出的委托规则全部失效（停用 / 删除用户时调，停用时不指定交接人的也调）；返回失效的条数。 */
    public int expireDelegations(Long userId, Long tenantId) {
        Map<String, Object> body = new HashMap<>();
        body.put("userId", userId);
        Integer expired = call(HttpMethod.POST, "/api/v1/workflow/internal/delegations/expire", null, body, tenantId,
                EXPIRED, "委托规则没有失效: ");
        return expired == null ? 0 : expired;
    }

    /** 撤销交接关系；返回此前有没有交接关系。 */
    public boolean revoke(Long fromUserId, Long tenantId) {
        return Boolean.TRUE.equals(call(HttpMethod.DELETE, "/api/v1/workflow/internal/handovers/{id}", fromUserId,
                null, tenantId, BOOLEAN, "撤销交接关系失败: "));
    }

    /**
     * 统一往返：连不上 / 超时 →「流程服务不可用」；对方拒绝（含业务校验）→ 带回它的原话，
     * 两种都按内部错误上抛，由调用方决定语义（停用途中交接失败要如实说明人已停用）。
     */
    private <T> T call(HttpMethod method, String path, Long pathId, Map<String, Object> body, Long tenantId,
                       ParameterizedTypeReference<ApiResponse<T>> type, String rejectionPrefix) {
        ApiResponse<T> response;
        try {
            RestClient.RequestBodySpec spec = restClient.method(method)
                    .uri(path, pathId)
                    .headers(headers -> forwardTenant(headers, tenantId));
            response = (body == null ? spec : spec.body(body))
                    .retrieve()
                    // 错误状态不停下抛异常：拒绝的理由在响应体里，交给下面统一拼进提示
                    .onStatus(HttpStatusCode::isError, (request, res) -> {
                    })
                    .body(type);
        } catch (Exception e) {
            throw new BizException(ErrorCode.INTERNAL_ERROR, "流程服务不可用: " + e.getMessage());
        }
        if (response == null || response.getCode() != 0) {
            throw new BizException(ErrorCode.INTERNAL_ERROR, rejectionPrefix
                    + (response == null ? "流程服务无响应" : response.getMessage()));
        }
        return response.getData();
    }

    /** 服务间调用透传租户；这里按被交接的用户走（流程侧的交接关系与委托规则都按租户过滤）。 */
    private void forwardTenant(HttpHeaders headers, Long tenantId) {
        headers.set(TenantHeaderFilter.HEADER_USER_TENANT,
                String.valueOf(tenantId == null ? TenantContext.getTenantId() : tenantId));
    }
}
