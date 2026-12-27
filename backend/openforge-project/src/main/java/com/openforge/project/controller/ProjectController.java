package com.openforge.project.controller;

import com.openforge.common.annotation.RequirePermission;
import com.openforge.common.api.ApiResponse;
import com.openforge.project.dto.PageResponse;
import com.openforge.project.entity.Project;
import com.openforge.project.entity.ProjectTask;
import com.openforge.project.service.ProjectService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.constraints.NotBlank;
import lombok.Data;
import lombok.RequiredArgsConstructor;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.time.LocalDate;
import java.util.List;
import java.util.Map;

@RestController
@RequestMapping("/api/v1/projects")
@RequiredArgsConstructor
public class ProjectController {

    private final ProjectService projectService;

    // ===== 回收站（v1.25 设计 §4）=====

    @org.springframework.web.bind.annotation.DeleteMapping("/{id}")
    @com.openforge.common.annotation.RequirePermission("project:manage")
    public ApiResponse<Void> delete(@org.springframework.web.bind.annotation.PathVariable Long id) {
        projectService.delete(id);
        return ApiResponse.ok();
    }

    @org.springframework.web.bind.annotation.GetMapping("/recycle")
    @RequirePermission("project:manage")
    public ApiResponse<java.util.List<Project>> recycle() {
        return ApiResponse.ok(projectService.trashed());
    }

    @org.springframework.web.bind.annotation.PostMapping("/{id}/restore")
    @com.openforge.common.annotation.RequirePermission("project:manage")
    public ApiResponse<Project> restore(@org.springframework.web.bind.annotation.PathVariable Long id) {
        return ApiResponse.ok(projectService.restore(id));
    }

    /** 彻底删除（不可逆）：任务行 GC。 */
    @org.springframework.web.bind.annotation.PostMapping("/{id}/purge")
    @com.openforge.common.annotation.RequirePermission("project:manage")
    public ApiResponse<Project> purge(@org.springframework.web.bind.annotation.PathVariable Long id) {
        return ApiResponse.ok(projectService.purge(id));
    }

    @PostMapping
    @RequirePermission("project:manage")
    public ApiResponse<Project> create(@jakarta.validation.Valid @RequestBody CreateProjectRequest request,
                                       HttpServletRequest httpRequest) {
        return ApiResponse.ok(projectService.create(request.getName(), request.getDescription(),
                request.getOwnerId(), request.getPlannedStart(), request.getPlannedEnd(),
                currentUserId(httpRequest)));
    }

    /** 编辑项目（名称 / 描述 / 负责人 / 计划起止）：整体覆盖，没传的可选字段清空；已结项项目拒绝。 */
    @PutMapping("/{id}")
    @RequirePermission("project:manage")
    public ApiResponse<Project> update(@PathVariable Long id,
                                       @jakarta.validation.Valid @RequestBody UpdateProjectRequest request) {
        return ApiResponse.ok(projectService.update(id, request.getName(), request.getDescription(),
                request.getOwnerId(), request.getPlannedStart(), request.getPlannedEnd()));
    }

    @GetMapping
    @RequirePermission("project:view")
    public ApiResponse<PageResponse<Project>> page(@RequestParam(defaultValue = "1") long page,
                                                   @RequestParam(defaultValue = "20") long pageSize) {
        return ApiResponse.ok(projectService.page(page, pageSize));
    }

    @GetMapping("/{id}")
    @RequirePermission("project:view")
    public ApiResponse<Project> detail(@PathVariable Long id) {
        return ApiResponse.ok(projectService.require(id));
    }

    @PostMapping("/{id}/close")
    @RequirePermission("project:manage")
    public ApiResponse<Project> close(@PathVariable Long id) {
        return ApiResponse.ok(projectService.close(id));
    }

    @PostMapping("/{id}/tasks")
    @RequirePermission("project:manage")
    public ApiResponse<ProjectTask> addTask(@PathVariable Long id,
                                            @jakarta.validation.Valid @RequestBody CreateTaskRequest request) {
        return ApiResponse.ok(projectService.addTask(id, request.getTitle(),
                request.getAssigneeId(), request.getDueDate()));
    }

    @GetMapping("/{id}/tasks")
    @RequirePermission("project:view")
    public ApiResponse<List<ProjectTask>> tasks(@PathVariable Long id) {
        return ApiResponse.ok(projectService.tasks(id));
    }

    @PostMapping("/tasks/{taskId}/move")
    @RequirePermission("project:manage")
    public ApiResponse<ProjectTask> moveTask(@PathVariable Long taskId,
                                             @RequestBody Map<String, String> body) {
        return ApiResponse.ok(projectService.moveTask(taskId, body.get("status")));
    }

    /** 编辑任务（标题 / 执行人 / 截止日期）：整体覆盖，没传的可选字段清空；状态不动；已结项项目的任务拒绝。 */
    @PutMapping("/tasks/{taskId}")
    @RequirePermission("project:manage")
    public ApiResponse<ProjectTask> updateTask(@PathVariable Long taskId,
                                               @jakarta.validation.Valid @RequestBody UpdateTaskRequest request) {
        return ApiResponse.ok(projectService.updateTask(taskId, request.getTitle(),
                request.getAssigneeId(), request.getDueDate()));
    }

    /** 删除任务：直接删除，不进回收站（回收站只在项目维度，任务随项目软删 / 恢复）；已结项项目的任务拒绝。 */
    @org.springframework.web.bind.annotation.DeleteMapping("/tasks/{taskId}")
    @RequirePermission("project:manage")
    public ApiResponse<Void> deleteTask(@PathVariable Long taskId) {
        projectService.deleteTask(taskId);
        return ApiResponse.ok();
    }

    @GetMapping("/{id}/task-stats")
    @RequirePermission("project:view")
    public ApiResponse<Map<String, Long>> taskStats(@PathVariable Long id) {
        return ApiResponse.ok(projectService.taskStats(id));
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
    public static class CreateProjectRequest {
        @NotBlank
        @jakarta.validation.constraints.Size(max = 255)   // 按列宽校验（project.name VARCHAR(255)）
        private String name;
        private String description;
        private Long ownerId;
        private LocalDate plannedStart;
        private LocalDate plannedEnd;
    }

    @Data
    public static class UpdateProjectRequest {
        @NotBlank
        @jakarta.validation.constraints.Size(max = 255)
        private String name;
        private String description;
        private Long ownerId;
        private LocalDate plannedStart;
        private LocalDate plannedEnd;
    }

    @Data
    public static class CreateTaskRequest {
        @NotBlank
        @jakarta.validation.constraints.Size(max = 255)   // 按列宽校验（project_task.title VARCHAR(255)），与编辑任务同口径
        private String title;
        private Long assigneeId;
        private LocalDate dueDate;
    }

    @Data
    public static class UpdateTaskRequest {
        @NotBlank
        @jakarta.validation.constraints.Size(max = 255)   // 按列宽校验（project_task.title VARCHAR(255)）
        private String title;
        private Long assigneeId;
        private LocalDate dueDate;
    }
}
