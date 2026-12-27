import { del, get, post, put } from './client'
import type { PageData } from './material'

export interface Project {
  id: number
  projectNumber: string
  name: string
  description: string | null
  ownerId: number | null
  status: string
  /** 计划起止（YYYY-MM-DD） */
  plannedStart: string | null
  plannedEnd: string | null
}

export interface ProjectTask {
  id: number
  projectId: number
  title: string
  status: string
  assigneeId: number | null
  /** 截止日期（YYYY-MM-DD） */
  dueDate: string | null
}

export function fetchProjects(page = 1): Promise<PageData<Project>> {
  return get<PageData<Project>>(`/api/v1/projects?page=${page}&pageSize=10`)
}

/** 新建项目：名称必填；负责人、计划起止可选（没填的发 null，接口同样收这三个字段） */
export function createProject(body: {
  name: string
  description?: string | null
  ownerId?: number | null
  plannedStart?: string | null
  plannedEnd?: string | null
}): Promise<Project> {
  return post<Project>('/api/v1/projects', body)
}

/** 编辑项目（整体覆盖：表单每次发全量字段，没传的可选字段清空）。只有进行中的项目可改，已结项的接口拒绝 */
export function updateProject(
  id: number,
  body: {
    name: string
    description?: string | null
    ownerId?: number | null
    plannedStart?: string | null
    plannedEnd?: string | null
  },
): Promise<Project> {
  return put<Project>(`/api/v1/projects/${id}`, body)
}

/** 删除项目：软删进回收站（可在回收站恢复；彻底删除在回收站里做） */
export function deleteProject(id: number): Promise<void> {
  return del<void>(`/api/v1/projects/${id}`)
}

export function closeProject(id: number): Promise<Project> {
  return post<Project>(`/api/v1/projects/${id}/close`)
}

export function fetchProjectTasks(projectId: number): Promise<ProjectTask[]> {
  return get<ProjectTask[]>(`/api/v1/projects/${projectId}/tasks`)
}

export function addProjectTask(projectId: number, title: string): Promise<ProjectTask> {
  return post<ProjectTask>(`/api/v1/projects/${projectId}/tasks`, { title })
}

export function moveTask(taskId: number, status: string): Promise<ProjectTask> {
  return post<ProjectTask>(`/api/v1/projects/tasks/${taskId}/move`, { status })
}

/** 编辑任务（整体覆盖：标题 / 执行人 / 截止日期，表单每次发全量字段，没传的可选项清空）；状态不动。已结项项目的任务接口拒绝 */
export function updateProjectTask(taskId: number, body: {
  title: string
  assigneeId?: number | null
  dueDate?: string | null
}): Promise<ProjectTask> {
  return put<ProjectTask>(`/api/v1/projects/tasks/${taskId}`, body)
}

/** 删除任务：直接删除、不进回收站（回收站只在项目维度）。已结项项目的任务接口拒绝 */
export function deleteProjectTask(taskId: number): Promise<void> {
  return del<void>(`/api/v1/projects/tasks/${taskId}`)
}
