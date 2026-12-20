package com.openforge.auth.client;

import com.openforge.common.api.BizException;
import com.openforge.common.tenant.TenantContext;
import com.openforge.common.web.InternalRestClientFactory;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.content;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.header;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.method;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withStatus;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

/** 审批交接的内部客户端：请求形状（令牌 / 租户透传 / 请求体）、拒绝时的提示、连不上时的口径。 */
class WorkflowHandoverClientTest {

    private static final String BASE = "http://workflow.test";

    private MockRestServiceServer server;

    private WorkflowHandoverClient client;

    @BeforeEach
    void setUp() {
        RestClient.Builder builder = InternalRestClientFactory.builder();
        server = MockRestServiceServer.bindTo(builder).build();
        builder.baseUrl(BASE);
        client = new WorkflowHandoverClient(builder, "unit-token");
    }

    @Test
    @DisplayName("指定交接人：POST 带上双方 / 操作人 / 事由，带内部令牌并透传租户；带回改派结果")
    void handoverPostsThePartiesAndReturnsTheResult() {
        server.expect(requestTo(BASE + "/api/v1/workflow/internal/handovers"))
                .andExpect(method(HttpMethod.POST))
                .andExpect(header("X-Internal-Token", "unit-token"))
                .andExpect(header("X-User-Tenant", "7"))
                .andExpect(content().json("""
                        {"fromUserId": 8, "toUserId": 1, "operatorId": 9, "reason": "停用时指定交接人"}
                        """, true))
                .andRespond(withSuccess("""
                        {"code": 0, "message": "OK", "data": {"fromUserId": 8, "toUserId": 1, "transferredTasks": 2, "runningInstances": 1}}
                        """, MediaType.APPLICATION_JSON));

        // 租户按被交接的用户走（7），不是操作者的上下文——流程侧的交接关系按租户过滤
        WorkflowHandoverClient.Result result = client.handover(8L, 1L, 9L, "停用时指定交接人", 7L);

        assertThat(result.toUserId()).isEqualTo(1L);
        assertThat(result.transferredTasks()).isEqualTo(2);
        assertThat(result.runningInstances()).isEqualTo(1L);
        server.verify();
    }

    @Test
    @DisplayName("查名下没办完的事 / 撤销交接关系：GET 与 DELETE，撤销带回「此前有没有交接关系」")
    void pendingAndRevokeRoundTrips() {
        TenantContext.setTenantId(9L); // 没给租户就按当前上下文透传
        server.expect(requestTo(BASE + "/api/v1/workflow/internal/handovers/8/pending"))
                .andExpect(method(HttpMethod.GET))
                .andExpect(header("X-Internal-Token", "unit-token"))
                .andExpect(header("X-User-Tenant", "9"))
                .andRespond(withSuccess(
                        "{\"code\": 0, \"data\": {\"openTasks\": 3, \"runningInstances\": 2, \"handoverTo\": null}}",
                        MediaType.APPLICATION_JSON));
        server.expect(requestTo(BASE + "/api/v1/workflow/internal/handovers/8"))
                .andExpect(method(HttpMethod.DELETE))
                .andRespond(withSuccess("{\"code\": 0, \"data\": true}", MediaType.APPLICATION_JSON));

        WorkflowHandoverClient.Pending pending = client.pending(8L, null);
        TenantContext.clear();

        assertThat(pending.openTasks()).isEqualTo(3L);
        assertThat(pending.runningInstances()).isEqualTo(2L);
        assertThat(pending.handoverTo()).isNull();
        assertThat(client.revoke(8L, 0L)).isTrue();
        server.verify();
    }

    @Test
    @DisplayName("让委托规则失效：POST 带用户 id，租户按被停用的人走，带回失效条数")
    void expireDelegationsRoundTrips() {
        server.expect(requestTo(BASE + "/api/v1/workflow/internal/delegations/expire"))
                .andExpect(method(HttpMethod.POST))
                .andExpect(header("X-Internal-Token", "unit-token"))
                .andExpect(header("X-User-Tenant", "5"))
                .andExpect(content().json("{\"userId\": 8}", true))
                .andRespond(withSuccess("{\"code\": 0, \"data\": 2}", MediaType.APPLICATION_JSON));

        assertThat(client.expireDelegations(8L, 5L)).isEqualTo(2);
        server.verify();
    }

    @Test
    @DisplayName("流程服务拒绝：带回它的原话（业务校验按 HTTP 200 + 业务码，令牌不对按 401），不吞成一句「系统错误」")
    void rejectionsCarryTheWorkflowMessage() {
        server.expect(requestTo(BASE + "/api/v1/workflow/internal/handovers"))
                .andRespond(withSuccess(
                        "{\"code\": 1000, \"message\": \"交接人账号已停用: 7\"}", MediaType.APPLICATION_JSON));
        server.expect(requestTo(BASE + "/api/v1/workflow/internal/handovers/8"))
                .andRespond(withStatus(HttpStatus.UNAUTHORIZED).contentType(MediaType.APPLICATION_JSON)
                        .body("{\"code\": 2001, \"message\": \"内部接口令牌无效\"}"));

        assertThatThrownBy(() -> client.handover(8L, 7L, 9L, null, 0L))
                .isInstanceOf(BizException.class)
                .hasMessage("流程服务没有完成交接: 交接人账号已停用: 7");
        assertThatThrownBy(() -> client.revoke(8L, 0L))
                .isInstanceOf(BizException.class)
                .hasMessage("撤销交接关系失败: 内部接口令牌无效");
        server.verify();
    }

    @Test
    @DisplayName("连不上流程服务：按「流程服务不可用」上抛，不带裸的连接异常")
    void unreachableWorkflowIsReportedAsUnavailable() {
        WorkflowHandoverClient down = new WorkflowHandoverClient(
                InternalRestClientFactory.builder().baseUrl("http://localhost:0"), "unit-token");

        assertThatThrownBy(() -> down.revoke(8L, 0L))
                .isInstanceOf(BizException.class)
                .hasMessageStartingWith("流程服务不可用");
    }
}
