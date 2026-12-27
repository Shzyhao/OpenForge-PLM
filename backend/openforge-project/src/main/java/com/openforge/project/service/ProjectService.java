package com.openforge.project.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.project.client.NumberClient;
import com.openforge.project.dto.PageResponse;
import com.openforge.project.entity.Project;
import com.openforge.project.entity.ProjectTask;
import com.openforge.project.mapper.ProjectMapper;
import com.openforge.project.mapper.ProjectTaskMapper;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

/** 项目与任务（开发文档 3.4 M6 简化版）。 */
@Slf4j
@Service
@RequiredArgsConstructor
public class ProjectService {

    static final String NUMBER_RULE_KEY = "project";

    private final ProjectMapper projectMapper;
    private final ProjectTaskMapper taskMapper;
    private final NumberClient numberClient;
    private final com.openforge.project.mapper.ProjectRecycleMapper recycleMapper;

// ===== 回收站（v1.25 设计 §4）=====

    /** 软删项目（任务行保留，恢复后如常；purge 才 GC）。 */
    @Transactional
    public void delete(Long id) {
        Project proj = require(id);
        projectMapper.deleteById(proj.getId());
    }

    public java.util.List<Project> trashed() {
        return recycleMapper.trashedProjects();
    }

    @Transactional
    public Project restore(Long id) {
        Project proj = recycleMapper.trashedProject(id);
        if (proj == null) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该项目");
        }
        if (recycleMapper.restoreProject(id) != 1) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该项目");
        }
        return proj;
    }

    /** 彻底删除（不可逆）：project_task 行 GC。 */
    @Transactional
    public Project purge(Long id) {
        Project proj = recycleMapper.trashedProject(id);
        if (proj == null) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该项目");
        }
        recycleMapper.deleteTasksByProject(id);
        if (recycleMapper.purgeProject(id) != 1) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该项目");
        }
        return proj;
    }

    @Transactional
    public Project create(String name, String description, Long ownerId,
                          java.time.LocalDate plannedStart, java.time.LocalDate plannedEnd, Long operatorId) {
        // 先校验再取号：编号是对编号模块的远程取号，取了就回不来——被拒的请求不能白占一个号
        validatePlanRange(plannedStart, plannedEnd);
        Project project = new Project();
        project.setProjectNumber(numberClient.next(NUMBER_RULE_KEY));
        project.setName(name);
        project.setDescription(description);
        project.setOwnerId(ownerId);
        project.setStatus("ACTIVE");
        project.setPlannedStart(plannedStart);
        project.setPlannedEnd(plannedEnd);
        project.setTenantId(com.openforge.common.tenant.TenantContext.getTenantId());
        project.setCreatedBy(operatorId);
        projectMapper.insert(project);
        return project;
    }

    /**
     * 编辑：只有进行中的项目可改（已结项项目不能编辑，与加任务同一口径）；项目编号、状态、创建人不在此列。
     * 整体覆盖式提交（表单每次发全量字段）：没传的可选字段清空。
     * 更新条件带状态（先查后改之间项目可能刚被结项）：条件落空就按已结项拒绝，不给刚结项的项目改名换人。
     */
    @Transactional
    public Project update(Long id, String name, String description, Long ownerId,
                          java.time.LocalDate plannedStart, java.time.LocalDate plannedEnd) {
        Project project = require(id);
        if (!"ACTIVE".equals(project.getStatus())) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "已结项项目不能编辑");
        }
        validatePlanRange(plannedStart, plannedEnd);
        int updated = projectMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<Project>()
                .eq(Project::getId, project.getId())
                .eq(Project::getStatus, "ACTIVE")
                .set(Project::getName, name)
                .set(Project::getDescription, description)
                .set(Project::getOwnerId, ownerId)
                .set(Project::getPlannedStart, plannedStart)
                .set(Project::getPlannedEnd, plannedEnd));
        if (updated == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "已结项项目不能编辑");
        }
        return require(id);
    }

    /** 计划起止都有值时，结束不得早于开始。 */
    private void validatePlanRange(java.time.LocalDate plannedStart, java.time.LocalDate plannedEnd) {
        if (plannedStart != null && plannedEnd != null && plannedEnd.isBefore(plannedStart)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "计划结束日期不能早于开始日期");
        }
    }

    public Project require(Long id) {
        Project project = projectMapper.selectById(id);
        if (project == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "项目不存在");
        }
        return project;
    }

    public PageResponse<Project> page(long page, long pageSize) {
        Page<Project> result = projectMapper.selectPage(
                Page.of(page, Math.min(pageSize, 100)),
                new LambdaQueryWrapper<Project>().orderByDesc(Project::getId));
        return new PageResponse<>(result.getRecords(), result.getTotal(), result.getCurrent(), result.getSize());
    }

    /** 结项：仅进行中项目可结项。 */
    @Transactional
    public Project close(Long id) {
        Project project = require(id);
        if (!"ACTIVE".equals(project.getStatus())) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "项目已结项");
        }
        project.setStatus("CLOSED");
        projectMapper.updateById(project);
        return project;
    }

    public ProjectTask addTask(Long projectId, String title, Long assigneeId, java.time.LocalDate dueDate) {
        // 2026-11-28 复核②实锤：未校验状态——已结项（CLOSED）项目仍可添加任务
        Project project = require(projectId);
        if (!"ACTIVE".equals(project.getStatus())) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "已结项项目不能添加任务");
        }
        ProjectTask task = new ProjectTask();
        task.setProjectId(projectId);
        task.setTitle(title);
        task.setStatus("TODO");
        task.setAssigneeId(assigneeId);
        task.setDueDate(dueDate);
        task.setTenantId(com.openforge.common.tenant.TenantContext.getTenantId());
        taskMapper.insert(task);
        return task;
    }

    public List<ProjectTask> tasks(Long projectId) {
        require(projectId);
        return taskMapper.selectList(new LambdaQueryWrapper<ProjectTask>()
                .eq(ProjectTask::getProjectId, projectId).orderByAsc(ProjectTask::getId));
    }

    /** 进行中项目的 id（子查询）：改 / 删任务的更新条件带上它——先查后改之间项目可能刚被结项，条件落空就按已结项拒绝 */
    private static final String ACTIVE_PROJECT_IDS = "SELECT id FROM project WHERE status = 'ACTIVE'";

    private ProjectTask requireTask(Long taskId) {
        ProjectTask task = taskMapper.selectById(taskId);
        if (task == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "任务不存在");
        }
        return task;
    }

    /**
     * 编辑任务（标题 / 执行人 / 截止日期）：整体覆盖式提交（表单每次发全量字段），没传的可选字段清空；状态不动。
     * 只有进行中的项目的任务可改（与加任务同一口径）。
     */
    public ProjectTask updateTask(Long taskId, String title, Long assigneeId, java.time.LocalDate dueDate) {
        ProjectTask task = requireTask(taskId);
        Project project = require(task.getProjectId());
        if (!"ACTIVE".equals(project.getStatus())) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "已结项项目不能编辑任务");
        }
        int updated = taskMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<ProjectTask>()
                .eq(ProjectTask::getId, taskId)
                .inSql(ProjectTask::getProjectId, ACTIVE_PROJECT_IDS)
                .set(ProjectTask::getTitle, title)
                .set(ProjectTask::getAssigneeId, assigneeId)
                .set(ProjectTask::getDueDate, dueDate));
        if (updated == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "已结项项目不能编辑任务");
        }
        return requireTask(taskId);
    }

    /** 删除任务（直接删除，不进回收站）。只有进行中的项目的任务可删。 */
    public int deleteTask(Long taskId) {
        ProjectTask task = requireTask(taskId);
        Project project = require(task.getProjectId());
        if (!"ACTIVE".equals(project.getStatus())) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "已结项项目不能删除任务");
        }
        int deleted = taskMapper.delete(new LambdaQueryWrapper<ProjectTask>()
                .eq(ProjectTask::getId, taskId)
                .inSql(ProjectTask::getProjectId, ACTIVE_PROJECT_IDS));
        if (deleted == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "已结项项目不能删除任务");
        }
        return deleted;
    }

    /** 任务状态流转：TODO→DOING→DONE。 */
    public ProjectTask moveTask(Long taskId, String target) {
        ProjectTask task = taskMapper.selectById(taskId);
        if (task == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "任务不存在");
        }
        boolean valid = switch (task.getStatus()) {
            case "TODO" -> "DOING".equals(target);
            case "DOING" -> "DONE".equals(target);
            default -> false;
        };
        if (!valid) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION,
                    "任务状态只能 TODO→DOING→DONE，当前 " + task.getStatus() + " → " + target + " 不合法");
        }
        task.setStatus(target);
        taskMapper.updateById(task);
        return task;
    }

    /** 项目维度任务统计（报表）。 */
    public Map<String, Long> taskStats(Long projectId) {
        return tasks(projectId).stream()
                .collect(Collectors.groupingBy(ProjectTask::getStatus, Collectors.counting()));
    }
}
