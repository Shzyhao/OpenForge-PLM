package com.openforge.auth.controller;

import com.openforge.auth.entity.SysModule;
import com.openforge.auth.service.ModuleRegistryService;
import com.openforge.common.annotation.RequirePermission;
import com.openforge.common.api.ApiResponse;
import jakarta.servlet.http.HttpServletRequest;
import lombok.RequiredArgsConstructor;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 模块查询 API（A4 设计 3.5）：/modules 面向前端（启用模块 + 菜单贡献），
 * /modules/admin 面向管理端（module:manage，全量含状态/版本/心跳/迁移表）。
 */
@RestController
@RequestMapping("/api/v1/modules")
@RequiredArgsConstructor
public class ModuleController {

    private final ModuleRegistryService moduleRegistryService;

    /** 启用模块的菜单贡献（登录即可见；菜单渲染与动态路由随 A4-2/A4-3 接入）。 */
    @GetMapping
    public ApiResponse<List<Map<String, Object>>> enabledModules() {
        List<Map<String, Object>> result = moduleRegistryService.listEnabled().stream()
                .map(m -> {
                    Map<String, Object> item = new LinkedHashMap<String, Object>();
                    item.put("moduleKey", m.getModuleKey());
                    item.put("moduleType", m.getModuleType());
                    item.put("displayName", m.getDisplayName());
                    item.put("version", m.getVersion());
                    item.put("menu", m.getMenu());
                    return item;
                })
                .toList();
        return ApiResponse.ok(result);
    }

    @GetMapping("/admin")
    @RequirePermission("module:manage")
    public ApiResponse<List<SysModule>> adminList() {
        return ApiResponse.ok(moduleRegistryService.listAll());
    }

    /** 停用即摘除（A4 设计 3.3）：KERNEL 拒绝（4021）；网关 30s 内摘除路由。 */
    @PostMapping("/{moduleKey}/disable")
    @RequirePermission("module:manage")
    public ApiResponse<Void> disable(@PathVariable String moduleKey, HttpServletRequest http) {
        moduleRegistryService.disable(moduleKey, currentUserId(http));
        return ApiResponse.ok();
    }

    @PostMapping("/{moduleKey}/enable")
    @RequirePermission("module:manage")
    public ApiResponse<Void> enable(@PathVariable String moduleKey, HttpServletRequest http) {
        moduleRegistryService.enable(moduleKey, currentUserId(http));
        return ApiResponse.ok();
    }

    /** 网关注入的信任头（AuthGlobalFilter 剥除外部同名头后才写入）：审计行里记的操作人。 */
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
}
