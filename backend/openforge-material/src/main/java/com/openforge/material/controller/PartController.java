package com.openforge.material.controller;

import com.openforge.common.annotation.RequirePermission;
import com.openforge.common.api.ApiResponse;
import com.openforge.material.dto.CreatePartRequest;
import com.openforge.material.dto.PageResponse;
import com.openforge.material.dto.UpdatePartRequest;
import com.openforge.material.entity.Part;
import com.openforge.material.service.PartService;
import jakarta.validation.Valid;
import lombok.RequiredArgsConstructor;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/parts")
@RequiredArgsConstructor
public class PartController {

    private final PartService partService;
    private final com.openforge.material.service.RecycleService recycleService;

    @PostMapping
    @RequirePermission("part:create")
    public ApiResponse<Part> create(@Valid @RequestBody CreatePartRequest request) {
        return ApiResponse.ok(partService.create(request));
    }

    @GetMapping
    @RequirePermission("material:view")
    public ApiResponse<PageResponse<Part>> page(
            @RequestParam(defaultValue = "1") long page,
            @RequestParam(defaultValue = "20") long pageSize,
            @RequestParam(required = false) Long categoryId,
            @RequestParam(required = false) String name,
            @RequestParam(required = false) String type,
            @RequestParam(required = false) String lifecycleState) {
        return ApiResponse.ok(partService.page(page, pageSize, categoryId, name, type, lifecycleState));
    }

    /** 物料状态分布统计（报表）。 */
    @GetMapping("/stats")
    @RequirePermission("material:view")
    public ApiResponse<java.util.Map<String, Long>> stats() {
        return ApiResponse.ok(partService.stats());
    }

    @GetMapping("/{id}")
    @RequirePermission("material:view")
    public ApiResponse<Part> detail(@PathVariable Long id) {
        return ApiResponse.ok(partService.detail(id));
    }

    @PutMapping("/{id}")
    @RequirePermission("part:update")
    public ApiResponse<Part> update(@PathVariable Long id, @Valid @RequestBody UpdatePartRequest request) {
        return ApiResponse.ok(partService.updateDraft(id, request));
    }

    @DeleteMapping("/{id}")
    @RequirePermission("part:delete")
    public ApiResponse<Void> delete(@PathVariable Long id) {
        partService.deleteDraft(id);
        return ApiResponse.ok();
    }

    // ===== 回收站（v1.23）：软删行列表 + 恢复（与删除同权） =====

    @GetMapping("/recycle")
    @RequirePermission("part:delete")
    public ApiResponse<java.util.List<Part>> recycle() {
        return ApiResponse.ok(recycleService.trashedParts());
    }

    @PostMapping("/{id}/restore")
    @RequirePermission("part:delete")
    public ApiResponse<Part> restore(@PathVariable Long id) {
        return ApiResponse.ok(recycleService.restore(id));
    }

    /** 彻底删除（不可逆）：版本快照 GC；被 BOM 引用时明确拒绝。 */
    @PostMapping("/{id}/purge")
    @RequirePermission("part:delete")
    public ApiResponse<Part> purge(@PathVariable Long id) {
        return ApiResponse.ok(recycleService.purgePart(id));
    }

    // ===== 状态机（M3 由流程引擎驱动，当前为轻量流转） =====

    @PostMapping("/{id}/submit")
    @RequirePermission("part:update")
    public ApiResponse<Part> submit(@PathVariable Long id, jakarta.servlet.http.HttpServletRequest request) {
        return ApiResponse.ok(partService.submit(id, currentUserId(request)));
    }

    @PostMapping("/{id}/approve")
    @RequirePermission("part:update")
    public ApiResponse<Part> approve(@PathVariable Long id, jakarta.servlet.http.HttpServletRequest request) {
        return ApiResponse.ok(partService.approve(id, currentUserId(request)));
    }

    @PostMapping("/{id}/reject")
    @RequirePermission("part:update")
    public ApiResponse<Part> reject(@PathVariable Long id, jakarta.servlet.http.HttpServletRequest request) {
        return ApiResponse.ok(partService.reject(id, currentUserId(request)));
    }

    private Long currentUserId(jakarta.servlet.http.HttpServletRequest request) {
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
}
