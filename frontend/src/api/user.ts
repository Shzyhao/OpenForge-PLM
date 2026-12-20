import { get, post, put, del } from './client'
import type { PageData } from './material'

// ===== 当前用户（F1 扩展） =====

export interface UserInfo {
  id: number
  username: string
  displayName: string
  email: string | null
  roles: string[]
  menus: string[]
  permissions: string[]
  userType: string
}

export function fetchCurrentUser(): Promise<UserInfo> {
  return get<UserInfo>('/api/v1/users/me')
}

/** 改密响应（与后端 TokenResponse 对应）：服务端换发的新令牌。
 *  改密后旧令牌全部失效（网关按改密时刻校验，含其他设备上的会话），需要继续会话时改用此令牌。 */
export interface ChangedPasswordToken {
  accessToken: string
  tokenType: string
  expiresInSeconds: number
  /** OK / EXPIRING_SOON */
  passwordStatus: string
  daysToExpiry: number | null
}

export function changeMyPassword(oldPassword: string, newPassword: string): Promise<ChangedPasswordToken> {
  return put<ChangedPasswordToken>('/api/v1/users/me/password', { oldPassword, newPassword })
}

/** 联系邮箱自助设置（邮箱改造 2026-11）：每个用户可自行维护自己的邮箱。 */
export function updateMyEmail(email: string): Promise<void> {
  return put('/api/v1/users/me', { email })
}

export interface UserOption {
  id: number
  username: string
  displayName: string | null
}

/** 用户轻量选项（审批委托选人）：登录即可，不走 user:manage 门槛。 */
export function fetchUserOptions(): Promise<UserOption[]> {
  return get<UserOption[]>('/api/v1/users/options')
}

// ===== 用户管理（D 组） =====

export interface AdminUser {
  id: number
  username: string
  displayName: string | null
  email: string | null
  status: string
  userType: string
  orgId: number | null
}

export function fetchUsers(params: { page?: number; pageSize?: number; username?: string; roleId?: number; status?: string }): Promise<PageData<AdminUser>> {
  const q = new URLSearchParams()
  if (params.page) q.set('page', String(params.page))
  if (params.pageSize) q.set('pageSize', String(params.pageSize))
  if (params.username) q.set('username', params.username)
  if (params.roleId) q.set('roleId', String(params.roleId))
  if (params.status) q.set('status', params.status)
  return get<PageData<AdminUser>>(`/api/v1/users?${q.toString()}`)
}

export function createUser(body: { username: string; password: string; displayName?: string; email?: string; roleIds?: number[] }): Promise<AdminUser> {
  return post<AdminUser>('/api/v1/users', body)
}

export function enableUser(id: number): Promise<AdminUser> { return post<AdminUser>(`/api/v1/users/${id}/enable`) }
/** 停用；带上交接人 = 名下的审批交给他（待办改派、在途流程之后走到他这一步时任务派给交接人）。 */
export function disableUser(id: number, handoverUserId?: number): Promise<AdminUser> {
  return post<AdminUser>(`/api/v1/users/${id}/disable`, handoverUserId === undefined ? undefined : { handoverUserId })
}

// ===== 审批交接（2026-12-20）：用户停用后，名下的审批要有交接人接手 =====

/** 名下没办完的事（停用 / 指定交接人弹窗的提示用）。 */
export interface HandoverPending {
  openTasks: number
  runningInstances: number
  handoverTo: number | null
  handoverName: string | null
}

export function fetchHandoverPending(id: number): Promise<HandoverPending> {
  return get<HandoverPending>(`/api/v1/users/${id}/handover-pending`)
}

export interface HandoverResult { transferredTasks: number; runningInstances: number }

/** 给已停用的用户指定 / 更换交接人（停用时没指定，或当时流程服务不可用没交接成）。 */
export function handoverUser(id: number, toUserId: number): Promise<HandoverResult> {
  return post<HandoverResult>(`/api/v1/users/${id}/handover`, { toUserId })
}
export function deleteUser(id: number): Promise<void> { return del(`/api/v1/users/${id}`) }
export function resetUserPassword(id: number, password: string): Promise<void> {
  return post(`/api/v1/users/${id}/reset-password`, { password })
}
/** 批量启停（D9；十轮接线）。任一被拒整体不生效（后端事务内回滚）。 */
export function batchUserStatus(ids: number[], enable: boolean): Promise<void> {
  return post('/api/v1/users/batch-status', { ids, enable })
}

/** 用户挂接组织（org:manage；orgId=null 移出）。 */
export function assignUserOrg(id: number, orgId: number | null): Promise<void> {
  return put(`/api/v1/users/${id}/org`, { orgId })
}

// ===== 角色管理（B 组） =====

export interface Role {
  id: number
  roleCode: string
  roleName: string
  builtin: number
  description: string | null
  /** 1 在用 / 0 已停用（停用后权限失效、绑定保留） */
  enabled: number
  /** 归属租户；0 = 平台共享角色，仅平台管理员可维护定义 */
  tenantId: number
}

export function fetchRoles(): Promise<Role[]> {
  return get<Role[]>('/api/v1/roles')
}

/** description 可选：后端创建接口自 v1.50 起接收（此前只收编码/名称，表单里的描述填了即丢）。 */
export function createRole(roleCode: string, roleName: string, description?: string): Promise<Role> {
  return post<Role>('/api/v1/roles', { roleCode, roleName, description })
}

export function updateRole(id: number, roleName: string, description?: string): Promise<Role> {
  return put<Role>(`/api/v1/roles/${id}`, { roleName, description })
}

export function deleteRole(id: number): Promise<void> {
  return del(`/api/v1/roles/${id}`)
}

/** 角色成员简表：后端 2026-11-29 起只下发 id/账号/显示名/组织（原返回完整用户实体，连邮箱一并下发）。 */
export interface RoleMember {
  id: number
  username: string
  displayName: string | null
  orgId: number | null
}

export function fetchRoleMembers(id: number): Promise<RoleMember[]> {
  return get<RoleMember[]>(`/api/v1/roles/${id}/members`)
}

/** 角色启停：停用后该角色的权限点与角色编码不再下发，成员绑定保留，重新启用即恢复。 */
export function disableRole(id: number): Promise<void> {
  return post(`/api/v1/roles/${id}/disable`)
}
export function enableRole(id: number): Promise<void> {
  return post(`/api/v1/roles/${id}/enable`)
}

export function addRoleMembers(id: number, userIds: number[]): Promise<void> {
  return post(`/api/v1/roles/${id}/members`, { userIds })
}

export function removeRoleMember(id: number, userId: number): Promise<void> {
  return del(`/api/v1/roles/${id}/members/${userId}`)
}

// ===== 权限树与矩阵（C 组） =====

export interface PermNode {
  id: number
  permCode: string
  permName: string
  permType: string
  description: string | null
  sortOrder: number
}

export function fetchRolePermissionIds(id: number): Promise<string[]> {
  return get<string[]>(`/api/v1/roles/${id}/permissions`)
}

export function fetchAllPermissions(): Promise<PermNode[]> {
  return get<PermNode[]>('/api/v1/permissions')
}

export function saveRolePermissions(id: number, permissionIds: number[]): Promise<void> {
  return put(`/api/v1/roles/${id}/permissions`, { permissionIds })
}
