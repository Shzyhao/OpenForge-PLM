package com.openforge.gateway.modules;

import lombok.RequiredArgsConstructor;
import org.springframework.boot.actuate.endpoint.annotation.Endpoint;
import org.springframework.boot.actuate.endpoint.annotation.ReadOperation;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.Map;

/**
 * 模块路由状态端点：GET /actuator/module-routes。纯只读——返回最近一轮轮询（30s 周期）的状态快照。
 * 2026-11-30 子代理审查实锤：原 GET 内联 refresher.refresh()——未鉴权端点每次调用都同步重写动态路由
 * 并持 synchronized 锁（auth 慢时最长 13s），状态查询不该有写副作用。刷新只由轮询器承担；
 * 手动触发刷新走 POST（须暴露写操作才有路径，默认未暴露）。
 *
 * 2026-11-30 实纱（v1.38.0 P0 回归，CI/verify 不起栈未抓到、起栈冒烟即爆）：835e358 把
 * {@code @WriteOperation} 改 {@code @ReadOperation} 时新增了 status() 却未移除原 refresh() 的注解——
 * 两个 ReadOperation 同映射端点根路径 GET，Spring "Unable to map duplicate endpoint operations"，
 * 网关启动即失败（所有形态）。合并为单方法。
 */
@Component
@Endpoint(id = "module-routes")
@RequiredArgsConstructor
public class ModuleRoutesEndpoint {

    private final ModuleRouteRefresher refresher;

    @ReadOperation
    public Map<String, Object> status() {
        return Map.of(
                "routeMissing", List.copyOf(refresher.getMissingRoutes()),
                "staleModules", List.copyOf(refresher.getStaleModules()),
                "brokenModules", List.copyOf(refresher.getBrokenModules()),
                "registryReachable", refresher.isRegistryReachable());
    }

    /** 手动立即刷新（写操作：默认未在 actuator 暴露清单语义内，需要时显式开启）。 */
    @org.springframework.boot.actuate.endpoint.annotation.WriteOperation
    public Map<String, Object> refresh() {
        refresher.refresh();
        return status();
    }
}
