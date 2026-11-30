import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import RoleAdminPage from './RoleAdminPage'

// R14 第四批（v1.28）：角色页列表/成员弹窗/角色表分页（v1.28 P3#20）
vi.mock('../api/user', () => ({
  fetchRoles: vi.fn(async () => []),
  fetchRoleMembers: vi.fn(async () => []),
  fetchRolePermissionIds: vi.fn(async () => []),
  fetchAllPermissions: vi.fn(async () => []),
  fetchUsers: vi.fn(async () => ({ list: [], total: 0, page: 1, pageSize: 50 })),
  addRoleMembers: vi.fn(async () => undefined),
  removeRoleMember: vi.fn(async () => undefined),
  saveRolePermissions: vi.fn(async () => undefined),
  createRole: vi.fn(async () => ({ id: 9 })),
  deleteRole: vi.fn(async () => undefined),
  updateRole: vi.fn(async () => undefined),
  disableRole: vi.fn(async () => undefined),
  enableRole: vi.fn(async () => undefined),
}))

const ROLE = { id: 1, roleCode: 'ADMINS', roleName: '管理员', description: null, builtin: 1 }

beforeEach(() => {
  vi.clearAllMocks()
})


// 写按钮权限门控（2026-11-28 审查批二残留）依赖 PermContext——测试注入全权限上下文保持原断言
function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

describe('RoleAdminPage', () => {
  it('列表渲染角色与内置 Tag；分页计数可见（v1.28 P3#20）', async () => {
    const { fetchRoles } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([ROLE] as never)
    render(<PermContext.Provider value={permOf()}><RoleAdminPage /></PermContext.Provider>)
    expect(await screen.findByText('ADMINS')).toBeInTheDocument()
    expect(screen.getAllByText('内置').length).toBeGreaterThan(0)
    expect(screen.getByText('共 1 条')).toBeInTheDocument()
  })

  it('成员弹窗：打开加载成员与候选用户（搜索式选择就绪）', async () => {
    const { fetchRoles, fetchRoleMembers, fetchUsers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([ROLE] as never)
    vi.mocked(fetchRoleMembers).mockResolvedValueOnce([
      { id: 2, username: 'alice', displayName: '爱丽丝' },
    ] as never)
    vi.mocked(fetchUsers).mockResolvedValueOnce({
      list: [{ id: 3, username: 'bob', displayName: null, userType: 'NORMAL', status: 'ACTIVE', orgName: null }] as never,
      total: 1, page: 1, pageSize: 50,
    })
    render(<PermContext.Provider value={permOf()}><RoleAdminPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('成员'))
    await waitFor(() => {
      expect(fetchRoleMembers).toHaveBeenCalledWith(1)
      expect(fetchUsers).toHaveBeenCalled()
    })
    expect(await screen.findByText(/爱丽丝/)).toBeInTheDocument()
  })

  // 2026-11-29 五域审查：角色页写入口按后端码位门控 + 角色启停（enabled 列半建成收口）
  it('无 role:assign / role:create 时成员与编辑入口置灰、不展示启停入口', { timeout: 15000 }, async () => {
    const { fetchRoles } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([{ ...ROLE, builtin: 0, enabled: 1, tenantId: 0 }] as never)
    const denied: PermContextValue = { user: null, hasPerm: () => false, hasMenu: () => true }
    render(<PermContext.Provider value={denied}><RoleAdminPage /></PermContext.Provider>)
    const members = await screen.findByText('成员')
    expect(members).toHaveStyle({ pointerEvents: 'none' })
    expect(screen.getByText('编辑')).toHaveStyle({ pointerEvents: 'none' })
    expect(screen.queryByText('停用')).toBeNull()
  })

  it('停用角色：二次确认后调用 disableRole；已停用角色显示标记与启用入口', { timeout: 15000 }, async () => {
    const { fetchRoles, disableRole } = await import('../api/user')
    // 本租户角色（tenantId=2）：平台共享角色（tenant 0）的定义仅固定 admin 可改
    const custom = { ...ROLE, id: 5, roleCode: 'QA', roleName: '质量', builtin: 0, enabled: 1, tenantId: 2 }
    vi.mocked(fetchRoles).mockResolvedValueOnce([custom] as never)
    render(<PermContext.Provider value={permOf()}><RoleAdminPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('停用'))
    fireEvent.click(await screen.findByRole('button', { name: '确认停用' }))
    await waitFor(() => expect(disableRole).toHaveBeenCalledWith(5))

    vi.mocked(fetchRoles).mockResolvedValueOnce([{ ...custom, enabled: 0 }] as never)
    render(<PermContext.Provider value={permOf()}><RoleAdminPage /></PermContext.Provider>)
    expect(await screen.findByText('已停用')).toBeInTheDocument()
    expect(screen.getByText('启用')).toBeInTheDocument()
  })
})
