package com.openforge.workflow.controller;

import com.openforge.common.annotation.RequirePermission;
import com.openforge.common.api.ApiResponse;
import com.openforge.workflow.entity.WorkflowDef;
import com.openforge.workflow.entity.WorkflowInstance;
import com.openforge.workflow.entity.WorkflowTask;
import com.openforge.workflow.service.WorkflowEngine;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.constraints.NotBlank;
import lombok.Data;
import lombok.RequiredArgsConstructor;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.Map;

@RestController
@RequestMapping("/api/v1/workflow")
@RequiredArgsConstructor
public class WorkflowController {

    private final WorkflowEngine engine;

    private final com.openforge.workflow.service.HandoverService handoverService;
    private final com.openforge.workflow.service.DelegateService delegateService;
    /** 内部接口的请求体解析：令牌校验过了才用（见 parseBody）。 */
    private final com.fasterxml.jackson.databind.ObjectMapper objectMapper;

    @PostMapping("/defs")
    @RequirePermission("workflow:manage")
    public ApiResponse<WorkflowDef> deploy(@jakarta.validation.Valid @RequestBody DeployRequest request,
                                           HttpServletRequest httpRequest) {
        return ApiResponse.ok(engine.deploy(request.getDefKey(), request.getName(),
                request.getDefinition(), currentUserId(httpRequest)));
    }

    @GetMapping("/defs")
    @RequirePermission("workflow:view")
    public ApiResponse<List<WorkflowDef>> defs() {
        return ApiResponse.ok(engine.listDefs());
    }

    /** 定义体检（只读）：每个流程键最新一版里审批人现在已不可达的审批节点——部署前校验只拦新部署，这里把存量的提前列出来。 */
    @GetMapping("/defs/health")
    @RequirePermission("workflow:view")
    public ApiResponse<List<WorkflowEngine.DefHealth>> defHealth() {
        return ApiResponse.ok(engine.defHealth());
    }

    @PostMapping("/instances")
    @RequirePermission("workflow:manage")
    public ApiResponse<WorkflowInstance> start(@jakarta.validation.Valid @RequestBody StartRequest request,
                                               HttpServletRequest httpRequest) {
        return ApiResponse.ok(engine.start(request.getDefKey(), request.getBizType(),
                request.getBizId(), request.getVariables(), currentUserId(httpRequest)));
    }

    @GetMapping("/instances/{id}")
    @RequirePermission("workflow:view")
    public ApiResponse<WorkflowInstance> instance(@PathVariable Long id) {
        return ApiResponse.ok(engine.instance(id));
    }

    /** 流程实例状态分布统计（报表）。 */
    @GetMapping("/stats")
    @RequirePermission("workflow:view")
    public ApiResponse<java.util.Map<String, Long>> stats() {
        return ApiResponse.ok(engine.instanceStats());
    }

    @GetMapping("/tasks/my")
    // 本人数据语义端点，不加权限注解（与通知/委托/act/feedback 同族先例）：返回引擎按
    // currentUserId 过滤的待办（assignee/candidate/委托三通道），无越权读取面。
    // v1.38 批量读门控曾误加 workflow:view——无角色代理人被 2004 挡在委托收件箱外，
    // 委托闭环自 v1.38 起断链（v123-probe 实锤，#153）；本注解移除即修复（方案 a）。
    public ApiResponse<List<WorkflowTask>> myTasks(HttpServletRequest request) {
        return ApiResponse.ok(engine.myTasks(currentUserId(request)));
    }

    @PostMapping("/tasks/{taskId}/act")
    public ApiResponse<WorkflowInstance> act(@PathVariable Long taskId,
                                             @jakarta.validation.Valid @RequestBody ActRequest body,
                                             HttpServletRequest request) {
        return ApiResponse.ok(engine.act(taskId, currentUserId(request), body.getAction(), body.getComment()));
    }

    private Long currentUserId(HttpServletRequest request) {
        String header = request.getHeader("X-User-Id");
        if (header == null) {
            return null;
        }
        try {
            return Long.valueOf(header);
        } catch (NumberFormatException e) {
            return null;
        }
    }

    // ===== 服务间内部接口（X-Internal-Token，直连不经网关） =====

    @org.springframework.web.bind.annotation.PostMapping("/internal/instances")
    public ApiResponse<WorkflowInstance> internalStart(
            @jakarta.validation.Valid @RequestBody StartRequest request,
            @org.springframework.web.bind.annotation.RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternalToken(token);
        return ApiResponse.ok(engine.start(request.getDefKey(), request.getBizType(),
                request.getBizId(), request.getVariables(),
                request.getInitiatorId() != null ? request.getInitiatorId() : null));
    }

    @org.springframework.web.bind.annotation.GetMapping("/internal/instances/by-biz")
    public ApiResponse<WorkflowInstance> internalByBiz(
            @org.springframework.web.bind.annotation.RequestParam String bizType,
            @org.springframework.web.bind.annotation.RequestParam Long bizId,
            @org.springframework.web.bind.annotation.RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternalToken(token);
        WorkflowInstance instance = engine.findByBiz(bizType, bizId);
        return ApiResponse.ok(instance);
    }

    // ===== 审批交接（2026-12-20）：auth 在停用 / 启用用户时调用 =====

    /** 指定 / 更换交接人：名下未办理的待办改派、之后在途流程走到他这一步时任务派给交接人、委托规则失效。 */
    // 请求体先收原文，令牌校验过了才解析（parseBody）；必填项在服务层判
    @org.springframework.web.bind.annotation.PostMapping("/internal/handovers")
    public ApiResponse<com.openforge.workflow.service.HandoverService.Result> internalHandover(
            @RequestBody(required = false) String body,
            @org.springframework.web.bind.annotation.RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternalToken(token);
        HandoverRequest request = parseBody(body, HandoverRequest.class);
        return ApiResponse.ok(handoverService.handover(request.getFromUserId(), request.getToUserId(),
                request.getOperatorId(), request.getReason()));
    }

    /** 撤销交接关系（用户重新启用时）；已转出去的待办不收回。 */
    @org.springframework.web.bind.annotation.DeleteMapping("/internal/handovers/{fromUserId}")
    public ApiResponse<Boolean> internalRevoke(
            @PathVariable Long fromUserId,
            @org.springframework.web.bind.annotation.RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternalToken(token);
        return ApiResponse.ok(handoverService.revoke(fromUserId));
    }

    /**
     * 让某人发出的委托规则全部失效（auth 在停用 / 删除用户时调，停用时不指定交接人的也调）。
     * 请求体先收原文：令牌校验先于请求体校验；用户 id 必须是整数（字符串 / 小数不认）。
     */
    @org.springframework.web.bind.annotation.PostMapping("/internal/delegations/expire")
    public ApiResponse<Integer> internalExpireDelegations(
            @RequestBody(required = false) String body,
            @org.springframework.web.bind.annotation.RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternalToken(token);
        com.fasterxml.jackson.databind.JsonNode userId =
                parseBody(body, com.fasterxml.jackson.databind.JsonNode.class).get("userId");
        if (userId == null || !userId.isIntegralNumber() || !userId.canConvertToLong()) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.INVALID_ARGUMENT,
                    userId == null ? "缺少用户 id" : "用户 id 须为整数");
        }
        return ApiResponse.ok(delegateService.disableAllFrom(userId.asLong()));
    }

    /** 名下没办完的事（停用弹窗的提示用）：未办理的待办数、在途流程里之后还要走到他这一步的实例数、现任交接人。 */
    @org.springframework.web.bind.annotation.GetMapping("/internal/handovers/{fromUserId}/pending")
    public ApiResponse<com.openforge.workflow.service.HandoverService.Pending> internalPending(
            @PathVariable Long fromUserId,
            @org.springframework.web.bind.annotation.RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternalToken(token);
        return ApiResponse.ok(handoverService.pending(fromUserId));
    }

    /** 与本模块 yml 及 mono yml 定义的键位一致（2026-11-29 五域审查实锤：原读 openforge.internal.token，
     *  该键仅 auth/mono 的 yml 有定义——独立部署形态下自定义 INTERNAL_TOKEN 后，ECR/图纸提交发起流程恒 401）。 */
    @Value("${openforge.security.internal-token:openforge-internal-dev-token}")
    private String internalToken;

    /**
     * 内部接口的请求体：先收原文，令牌校验过了再解析。@RequestBody 的对象 / Map 在参数解析阶段就反序列化，
     * 畸形请求体会赶在令牌校验之前报「请求体 JSON 不合法」——约定是令牌校验先于请求体校验。
     */
    private <T> T parseBody(String body, Class<T> type) {
        if (body == null || body.isBlank()) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.INVALID_ARGUMENT, "缺少请求体");
        }
        try {
            return objectMapper.readValue(body, type);
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.INVALID_ARGUMENT, "请求体 JSON 不合法");
        }
    }

    private void requireInternalToken(String token) {
        if (internalToken == null || internalToken.isBlank() || !internalToken.equals(token)) {
            throw new com.openforge.common.api.BizException(
                    com.openforge.common.api.ErrorCode.UNAUTHORIZED, "内部接口令牌无效");
        }
    }

    @Data
    public static class DeployRequest {
        @NotBlank
        private String defKey;
        @NotBlank
        private String name;
        @NotBlank
        private String definition;
    }

    @Data
    public static class StartRequest {
        @NotBlank
        private String defKey;
        @NotBlank
        private String bizType;
        private Long bizId;
        private Map<String, Object> variables;
        /** 发起人（内部启动时由调用方透传，回避开关依据；网关路径从信任头取 uid） */
        private Long initiatorId;
    }

    @Data
    public static class ActRequest {
        @NotBlank
        private String action;  // APPROVE / REJECT
        private String comment;
    }

    @Data
    public static class HandoverRequest {
        private Long fromUserId;
        private Long toUserId;
        /** 操作人（内部调用不带 X-User-Id，由调用方透传，留痕用） */
        private Long operatorId;
        private String reason;
    }
}
