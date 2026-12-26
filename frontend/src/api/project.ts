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
  dueDate: string | null
}

export function fetchProjects(page = 1): Promise<PageData<Project>> {
  return get<PageData<Project>>(`/api/v1/projects?page=${page}&pageSize=10`)
}

export function createProject(body: { name: string; description?: string }): Promise<Project> {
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
