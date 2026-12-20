package com.openforge.knowledge.controller;

import com.openforge.common.annotation.RequirePermission;
import com.openforge.common.api.ApiResponse;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.knowledge.dto.PageResponse;
import com.openforge.knowledge.dto.SearchHit;
import com.openforge.knowledge.entity.KnowledgeItem;
import com.openforge.knowledge.service.KnowledgeService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.constraints.NotBlank;
import lombok.Data;
import lombok.RequiredArgsConstructor;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
@RequestMapping("/api/v1/knowledge")
@RequiredArgsConstructor
public class KnowledgeController {

    private final KnowledgeService knowledgeService;

    /** 与本模块 yml 及 mono yml 定义的键位一致。2026-11-29 五域审查实锤：原读 openforge.internal.token，
     *  该键仅 auth/mono 的 yml 有定义——独立部署形态下自定义 INTERNAL_TOKEN 后本端点仍认默认令牌，
     *  metadata 发布流水线的知识同步恒 401。 */
    @Value("${openforge.security.internal-token:openforge-internal-dev-token}")
    private String internalToken;

    // ===== 回收站（v1.25 设计 §4）=====

    @org.springframework.web.bind.annotation.DeleteMapping("/{id}")
    @com.openforge.common.annotation.RequirePermission("knowledge:manage")
    public ApiResponse<Void> delete(@org.springframework.web.bind.annotation.PathVariable Long id) {
        knowledgeService.deleteItem(id);
        return ApiResponse.ok();
    }

    /** 回收站列表（读门控漏网：2026-11-29 复查发现 2b457a8 记录的「recycle→manage」从未落到本方法，
     *  任何登录用户此前可读到软删条目的标题与内容）。 */
    @org.springframework.web.bind.annotation.GetMapping("/recycle")
    @com.openforge.common.annotation.RequirePermission("knowledge:manage")
    public ApiResponse<java.util.List<KnowledgeItem>> recycle() {
        return ApiResponse.ok(knowledgeService.trashed());
    }

    @org.springframework.web.bind.annotation.PostMapping("/{id}/restore")
    @com.openforge.common.annotation.RequirePermission("knowledge:manage")
    public ApiResponse<KnowledgeItem> restore(@org.springframework.web.bind.annotation.PathVariable Long id) {
        return ApiResponse.ok(knowledgeService.restoreItem(id));
    }

    /** 彻底删除（不可逆）。 */
    @org.springframework.web.bind.annotation.PostMapping("/{id}/purge")
    @com.openforge.common.annotation.RequirePermission("knowledge:manage")
    public ApiResponse<KnowledgeItem> purge(@org.springframework.web.bind.annotation.PathVariable Long id) {
        return ApiResponse.ok(knowledgeService.purgeItem(id));
    }

    @PostMapping("/items")
    @RequirePermission("knowledge:manage")
    public ApiResponse<KnowledgeItem> create(@jakarta.validation.Valid @RequestBody CreateItemRequest request,
                                             HttpServletRequest httpRequest) {
        return ApiResponse.ok(knowledgeService.create(request.getTitle(), request.getContent(),
                request.getTags(), request.getSourceType(), request.getSourceRef(),
                currentUserId(httpRequest)));
    }

    /** 服务间知识沉淀入口（变更结项/文档发布等场景调用，X-Internal-Token 防护）。 */
    @PostMapping("/internal/items")
    public ApiResponse<KnowledgeItem> internalCreate(@jakarta.validation.Valid @RequestBody CreateItemRequest request,
                                                     @RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternal(token);
        return ApiResponse.ok(knowledgeService.create(request.getTitle(), request.getContent(),
                request.getTags(), request.getSourceType(), request.getSourceRef(), null));
    }

    @GetMapping("/items")
    @RequirePermission("knowledge:view")
    public ApiResponse<PageResponse<KnowledgeItem>> page(
            @RequestParam(defaultValue = "1") long page,
            @RequestParam(defaultValue = "20") long pageSize,
            @RequestParam(required = false) String keyword) {
        return ApiResponse.ok(knowledgeService.page(page, pageSize, keyword));
    }

    @GetMapping("/search")
    @RequirePermission("knowledge:view")
    public ApiResponse<List<SearchHit>> search(@RequestParam String q,
                                               @RequestParam(defaultValue = "5") int topK) {
        return ApiResponse.ok(knowledgeService.search(q, topK));
    }

    @PostMapping("/feedback")
    public ApiResponse<Void> feedback(@jakarta.validation.Valid @RequestBody FeedbackRequest request,
                                      HttpServletRequest httpRequest) {
        knowledgeService.feedback(request.getQueryText(), request.getItemId(),
                request.getAction(), currentUserId(httpRequest));
        return ApiResponse.ok();
    }

    private void requireInternal(String token) {
        if (internalToken == null || internalToken.isBlank() || !internalToken.equals(token)) {
            throw new BizException(ErrorCode.UNAUTHORIZED, "内部接口令牌无效");
        }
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

    @Data
    public static class CreateItemRequest {
        @NotBlank
        @jakarta.validation.constraints.Size(max = 255)   // 按列宽校验（knowledge_item.title VARCHAR(255)）：此前超长标题要到落库才被拒
        private String title;
        @NotBlank
        private String content;
        private String tags;
        private String sourceType;
        private String sourceRef;
    }

    @Data
    public static class FeedbackRequest {
        private String queryText;
        private Long itemId;
        @NotBlank
        private String action;
    }
}
