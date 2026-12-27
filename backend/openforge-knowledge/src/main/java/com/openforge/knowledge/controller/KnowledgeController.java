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
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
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

    /** 编辑条目（标题 / 正文 / 标签，整体覆盖）：正文变了向量重算。 */
    @PutMapping("/items/{id}")
    @RequirePermission("knowledge:manage")
    public ApiResponse<KnowledgeItem> update(@PathVariable Long id,
                                             @jakarta.validation.Valid @RequestBody UpdateItemRequest request) {
        return ApiResponse.ok(knowledgeService.updateItem(id, request.getTitle(), request.getContent(), request.getTags()));
    }

    /**
     * 上传文本文件建条目（UTF-8 文本：txt / md / csv / json / log，单文件 1 MB）：正文就是文件内容，
     * 标题默认取文件名（可用可选参数 title / tags 覆盖）。PDF / Word 等二进制文档入口拒绝。
     */
    @PostMapping("/items/upload")
    @RequirePermission("knowledge:manage")
    public ApiResponse<KnowledgeItem> upload(@RequestParam("file") org.springframework.web.multipart.MultipartFile file,
                                             @RequestParam(required = false) String title,
                                             @RequestParam(required = false) String tags,
                                             HttpServletRequest httpRequest) throws java.io.IOException {
        // 先看大小、再读内容：超限的文件不必先整个读进内存（服务里还有同一道校验）
        if (file.getSize() > KnowledgeService.MAX_UPLOAD_BYTES) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT,
                    "文件超过上限 " + (KnowledgeService.MAX_UPLOAD_BYTES / 1024) + " KB");
        }
        return ApiResponse.ok(knowledgeService.createFromUpload(file.getOriginalFilename(), file.getBytes(),
                title, tags, currentUserId(httpRequest)));
    }

    /** 服务间知识沉淀入口（变更结项/文档发布等场景调用，X-Internal-Token 防护）。 */
    @PostMapping("/internal/items")
    public ApiResponse<KnowledgeItem> internalCreate(@jakarta.validation.Valid @RequestBody CreateItemRequest request,
                                                     @RequestHeader(value = "X-Internal-Token", required = false) String token) {
        requireInternal(token);
        return ApiResponse.ok(knowledgeService.create(request.getTitle(), request.getContent(),
                request.getTags(), request.getSourceType(), request.getSourceRef(), null));
    }

    /**
     * 开始重建当前租户全部知识条目的语义索引（2026-12-27 晚批，异步）：分片之前的整段单向量条目、换过模型维度后清空的条目用。
     * 立即返回 running=true 的初始状态；进度 / 结果用 GET 同一个路径轮询（total / processed / rebuilt / degraded / truncated / failed）。
     */
    @PostMapping("/reindex")
    @RequirePermission("knowledge:manage")
    public ApiResponse<KnowledgeService.ReindexStatus> reindex() {
        return ApiResponse.ok(knowledgeService.startReindex());
    }

    /** 重建索引的状态 / 结果（页面轮询，直到 running=false）。 */
    @GetMapping("/reindex")
    @RequirePermission("knowledge:manage")
    public ApiResponse<KnowledgeService.ReindexStatus> reindexStatus() {
        return ApiResponse.ok(knowledgeService.reindexStatus());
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

    /** 反馈是写操作（反馈行 + 改条目质量分）：要知识库的查看权限——此前没有权限注解，任何登录用户都能写。 */
    @PostMapping("/feedback")
    @RequirePermission("knowledge:view")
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
    public static class UpdateItemRequest {
        @NotBlank
        @jakarta.validation.constraints.Size(max = 255)   // 按列宽校验（knowledge_item.title VARCHAR(255)）
        private String title;
        @NotBlank
        private String content;
        private String tags;
    }

    @Data
    public static class FeedbackRequest {
        private String queryText;
        private Long itemId;
        @NotBlank
        private String action;
    }
}
