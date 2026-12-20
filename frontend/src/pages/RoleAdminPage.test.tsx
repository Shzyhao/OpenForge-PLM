import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { message } from 'antd'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RoleAdminPage from './RoleAdminPage'

// 本文件要开新建/成员/权限矩阵等弹窗：偏重的 antd 组合在 jsdom 里交互一次整页重渲染约 1s，CI 争用下更慢——
// 等待上限 30s，重用例超时统一 120s（通过时等待一满足即返回，不多等；预算依据见开发约定「重页面单测」）
configure({ asyncUtilTimeout: 30000 })

// R14 第四批（v1.28）：角色页列表/成员弹窗/角色表分页（v1.28 P3#20）；v1.50：契约层 e2e 首跑翻出的四处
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
// 本租户自定义角色（tenantId=2）：平台共享角色（tenant 0）的定义仅固定 admin 可改；删除入口只对非内置角色渲染
const CUSTOM = { ...ROLE, id: 5, roleCode: 'QA', roleName: '质量', description: null, builtin: 0, enabled: 1, tenantId: 2 }
const PERMS = [
  { id: 1, permCode: 'material:view', permName: '查看物料', permType: 'OPERATION' },
  { id: 2, permCode: 'part:create', permName: '新建物料', permType: 'OPERATION' },
]

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  // antd message 挂在 document.body 上，不在 RTL 的卸载范围里：错误提示会自己存活约 3 秒，带到下一条用例里——
  // 断言「不弹错误」的那条被上一条的错误提示命中过（隔离跑绿、全量才翻）
  message.destroy()
})


// 写按钮权限门控（2026-11-28 审查批二残留）依赖 PermContext——测试注入全权限上下文保持原断言
function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

function renderPage() {
  return render(<PermContext.Provider value={permOf()}><RoleAdminPage /></PermContext.Provider>)
}

/** 成员弹窗里的用户下拉（搜索式多选）：选中一个候选用户，不点「添加」。 */
async function pickCandidate(username: string) {
  const selector = document.querySelector('.ant-select-selector')!
  fireEvent.mouseDown(selector)
  fireEvent.click(await screen.findByText(username))
  expect(document.querySelector('.ant-select-selection-item'), '候选用户应已选中（待添加）').not.toBeNull()
}

describe('RoleAdminPage', () => {
  it('列表渲染角色与内置 Tag；分页计数可见（v1.28 P3#20）', async () => {
    const { fetchRoles } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([ROLE] as never)
    renderPage()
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
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    await waitFor(() => {
      expect(fetchRoleMembers).toHaveBeenCalledWith(1)
      expect(fetchUsers).toHaveBeenCalled()
    })
    expect(await screen.findByText(/爱丽丝/)).toBeInTheDocument()
  })

  // 2026-11-29 五域审查：角色页写入口按后端码位门控 + 角色启停（enabled 列半建成收口）
  it('无 role:assign / role:create 时成员与编辑入口置灰、不展示启停入口', { timeout: 120000 }, async () => {
    const { fetchRoles } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([{ ...ROLE, builtin: 0, enabled: 1, tenantId: 0 }] as never)
    const denied: PermContextValue = { user: null, hasPerm: () => false, hasMenu: () => true }
    render(<PermContext.Provider value={denied}><RoleAdminPage /></PermContext.Provider>)
    const members = await screen.findByText('成员')
    expect(members).toHaveStyle({ pointerEvents: 'none' })
    expect(screen.getByText('编辑')).toHaveStyle({ pointerEvents: 'none' })
    expect(screen.queryByText('停用')).toBeNull()
  })

  it('停用角色：二次确认后调用 disableRole；已停用角色显示标记与启用入口', { timeout: 120000 }, async () => {
    const { fetchRoles, disableRole } = await import('../api/user')
    // 本租户角色（tenantId=2）：平台共享角色（tenant 0）的定义仅固定 admin 可改
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    renderPage()
    fireEvent.click(await screen.findByText('停用'))
    fireEvent.click(await screen.findByRole('button', { name: '确认停用' }))
    await waitFor(() => expect(disableRole).toHaveBeenCalledWith(5))

    vi.mocked(fetchRoles).mockResolvedValueOnce([{ ...CUSTOM, enabled: 0 }] as never)
    renderPage()
    expect(await screen.findByText('已停用')).toBeInTheDocument()
    expect(screen.getByText('启用')).toBeInTheDocument()
  })

  // ===== v1.50：契约层 e2e（e2e/admin.e2e.ts 骨架15）首跑翻出 =====

  it('新建角色：表单里的描述随创建请求发出（此前前端不发、后端不收，填了即丢）', { timeout: 120000 }, async () => {
    const { createRole } = await import('../api/user')
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /新建角色/ }))
    fireEvent.change(await screen.findByLabelText('角色编码'), { target: { value: 'QA_LEAD' } })
    fireEvent.change(screen.getByLabelText('角色名称'), { target: { value: '质量主管' } })
    fireEvent.change(screen.getByLabelText('描述'), { target: { value: '研发质量第一负责人' } })
    // 单测无中文 locale：Modal 默认按钮是 OK / Cancel（真实界面经 ConfigProvider 是「确 定 / 取 消」）
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    await waitFor(() => expect(createRole).toHaveBeenCalledWith('QA_LEAD', '质量主管', '研发质量第一负责人'))
  })

  it('成员弹窗：成员行只有「移除」（列表里都是已加入的成员）；提示里的按钮名与实际一致', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchRoleMembers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    vi.mocked(fetchRoleMembers).mockResolvedValueOnce([
      { id: 2, username: 'alice', displayName: '爱丽丝' },
    ] as never)
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    const item = (await screen.findByText(/爱丽丝/)).closest('.ant-list-item') as HTMLElement
    expect(within(item).getByText('移除')).toBeInTheDocument()
    // 「＋」调的仍是「添加成员」，对已是成员的行是空操作
    expect(within(item).queryByText('＋')).toBeNull()
    // 此前提示写「点『批量』」，按钮实际叫「添加」
    expect(screen.getByText(/点「添加」加入角色/)).toBeInTheDocument()
  })

  it('成员弹窗：上次选中但没点「添加」的用户，重开时不残留', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchUsers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    vi.mocked(fetchUsers).mockResolvedValueOnce({
      list: [{ id: 3, username: 'bob', displayName: null }] as never, total: 1, page: 1, pageSize: 50,
    })
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    await pickCandidate('bob')
    fireEvent.click(document.querySelector('.ant-modal-close')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(await screen.findByText('成员'))
    await screen.findByRole('dialog')
    expect(document.querySelector('.ant-select-selection-item'), '未提交的选择不应带到下一次').toBeNull()
  })

  it('添加成员被拒：给出错误提示，已选用户保留', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchUsers, addRoleMembers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    vi.mocked(fetchUsers).mockResolvedValueOnce({
      list: [{ id: 3, username: 'bob', displayName: null }] as never, total: 1, page: 1, pageSize: 50,
    })
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    await pickCandidate('bob')
    vi.mocked(addRoleMembers).mockRejectedValueOnce(new Error('管理员组（ADMINS）成员仅固定 admin 可维护'))
    fireEvent.click(screen.getByRole('button', { name: /^添\s*加$/ }))   // 显式 okText「添加」：两字按钮 antd 插空格
    // 此前没有兜底：请求被拒时没有任何提示，选中项与「添加」按钮的状态停在原处
    expect(await screen.findByText('管理员组（ADMINS）成员仅固定 admin 可维护')).toBeInTheDocument()
    expect(document.querySelector('.ant-select-selection-item')).not.toBeNull()
  })

  it('添加已提交但成员列表回读失败：如实提示「已提交」而不是「失败」，待添加照常清掉', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchRoleMembers, fetchUsers, addRoleMembers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    vi.mocked(fetchRoleMembers)
      .mockResolvedValueOnce([] as never)                               // 打开弹窗
      .mockRejectedValueOnce(new Error('网络异常'))                     // 添加成功后的回读
    vi.mocked(fetchUsers).mockResolvedValue({
      list: [{ id: 3, username: 'bob', displayName: null }] as never, total: 1, page: 1, pageSize: 50,
    })
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    await pickCandidate('bob')
    fireEvent.click(screen.getByRole('button', { name: /^添\s*加$/ }))
    expect(await screen.findByText('已提交，但成员列表刷新失败：网络异常')).toBeInTheDocument()
    expect(addRoleMembers).toHaveBeenCalledWith(5, [3])
    expect(document.querySelector('.ant-select-selection-item')).toBeNull()
  })

  it('移除成员被拒：给出错误提示，成员仍在列表里', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchRoleMembers, removeRoleMember } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    vi.mocked(fetchRoleMembers).mockResolvedValueOnce([
      { id: 2, username: 'alice', displayName: '爱丽丝' },
    ] as never)
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    const item = (await screen.findByText(/爱丽丝/)).closest('.ant-list-item') as HTMLElement
    vi.mocked(removeRoleMember).mockRejectedValueOnce(new Error('管理员组（ADMINS）成员仅固定 admin 可维护'))
    fireEvent.click(within(item).getByText('移除'))
    expect(await screen.findByText('管理员组（ADMINS）成员仅固定 admin 可维护')).toBeInTheDocument()
    expect(screen.getByText(/爱丽丝/)).toBeInTheDocument()
  })

  it('成员加载被拒：给出错误提示并关掉弹窗（不留一个成员表空着的弹窗）', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchRoleMembers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    vi.mocked(fetchRoleMembers).mockRejectedValueOnce(new Error('角色不存在'))
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    // 此前没有兜底：请求被拒时是一个未处理的 Promise 拒绝，弹窗开着、成员表是空的
    expect(await screen.findByText('角色不存在')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('成员请求在途时关掉弹窗、改看另一个角色：后到的响应不写进新弹窗', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchRoleMembers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce(
      [CUSTOM, { ...CUSTOM, id: 6, roleCode: 'OPS', roleName: '运维' }] as never)
    let resolveFirst!: (v: unknown) => void
    vi.mocked(fetchRoleMembers)
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve }) as never)   // 第一个角色：悬着
      .mockResolvedValueOnce([{ id: 3, username: 'bob', displayName: null }] as never)      // 第二个角色：先回
    renderPage()
    fireEvent.click((await screen.findAllByText('成员'))[0])
    await waitFor(() => expect(fetchRoleMembers).toHaveBeenCalledTimes(1))
    fireEvent.click(document.querySelector('.ant-modal-close')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getAllByText('成员')[1])
    expect(await screen.findByText(/bob/)).toBeInTheDocument()
    // 第一个角色的成员这时才到：弹窗看的是第二个角色，不该被它覆盖
    await act(async () => {
      resolveFirst([{ id: 2, username: 'alice', displayName: '爱丽丝' }])
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(screen.queryByText(/爱丽丝/)).toBeNull()
    expect(screen.getByText(/bob/)).toBeInTheDocument()
  })

  it('成员加载在途时切到另一个角色：旧角色的加载失败不关新弹窗、不弹错误', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchRoleMembers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce(
      [CUSTOM, { ...CUSTOM, id: 6, roleCode: 'OPS', roleName: '运维' }] as never)
    let rejectFirst!: (e: Error) => void
    vi.mocked(fetchRoleMembers)
      .mockReturnValueOnce(new Promise((_, reject) => { rejectFirst = reject }) as never)   // 第一个角色：悬着
      .mockResolvedValueOnce([{ id: 3, username: 'bob', displayName: null }] as never)      // 第二个角色：先回
    renderPage()
    fireEvent.click((await screen.findAllByText('成员'))[0])
    await waitFor(() => expect(fetchRoleMembers).toHaveBeenCalledTimes(1))
    fireEvent.click(document.querySelector('.ant-modal-close')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getAllByText('成员')[1])
    expect(await screen.findByText(/bob/)).toBeInTheDocument()
    // 第一个角色的加载这时才失败：弹窗看的是第二个角色，不该被它关掉
    await act(async () => {
      rejectFirst(new Error('角色不存在'))
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    // 只数仍在排版的提示：上一条用例的提示 destroy() 之后还有一段离场动画
    expect(document.querySelector('.ant-message-notice:not([class*="-leave"])')).toBeNull()
  })

  it('添加成员请求在途时切到另一个角色：后到的完成不清掉新弹窗里刚选的待添加用户，也不把旧角色的成员写进来', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchRoleMembers, fetchUsers, addRoleMembers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce(
      [CUSTOM, { ...CUSTOM, id: 6, roleCode: 'OPS', roleName: '运维' }] as never)
    vi.mocked(fetchRoleMembers)
      .mockResolvedValueOnce([{ id: 2, username: 'alice', displayName: '爱丽丝' }] as never)   // 打开第一个角色
      .mockResolvedValueOnce([] as never)                                                      // 打开第二个角色
      .mockResolvedValueOnce([{ id: 2, username: 'alice', displayName: '爱丽丝' }] as never)   // 添加成功后回读第一个角色
    vi.mocked(fetchUsers).mockResolvedValue({
      list: [{ id: 3, username: 'bob', displayName: null }] as never, total: 1, page: 1, pageSize: 50,
    })
    let finishAdd!: () => void
    vi.mocked(addRoleMembers).mockReturnValueOnce(new Promise<void>((resolve) => { finishAdd = resolve }) as never)
    renderPage()
    fireEvent.click((await screen.findAllByText('成员'))[0])
    await screen.findByText(/爱丽丝/)
    await pickCandidate('bob')
    fireEvent.click(screen.getByRole('button', { name: /^添\s*加$/ }))      // 请求悬着
    await waitFor(() => expect(addRoleMembers).toHaveBeenCalledWith(5, [3]))
    fireEvent.click(document.querySelector('.ant-modal-close')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getAllByText('成员')[1])
    await screen.findByRole('dialog')
    await pickCandidate('bob')                            // 第二个角色里刚选的待添加用户
    await act(async () => {
      finishAdd()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(document.querySelector('.ant-select-selection-item'), '别的角色的请求完成，不该清掉这里的选择').not.toBeNull()
    expect(screen.queryByText(/爱丽丝/)).toBeNull()
  })

  it('删除自定义角色须二次确认：点「删除」不发请求，确认后才调 deleteRole', { timeout: 120000 }, async () => {
    const { fetchRoles, deleteRole } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    renderPage()
    fireEvent.click(await screen.findByText('删除'))
    expect(deleteRole, '删除不可恢复（权限配置一并清除），不得一点即发').not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(deleteRole).toHaveBeenCalledWith(5))
  })

  // ===== 二轮审查（增量）与自查 =====

  it('关掉后立刻重开同一个角色：上一回的添加完成不清掉这一回刚选的用户', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchRoleMembers, fetchUsers, addRoleMembers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    const alice = { id: 2, username: 'alice', displayName: '爱丽丝' }
    vi.mocked(fetchRoleMembers)
      .mockResolvedValueOnce([alice] as never)               // 第一次打开
      .mockResolvedValueOnce([alice] as never)               // 重开同一个角色
      .mockResolvedValueOnce([alice, { id: 3, username: 'bob', displayName: null }] as never)   // 添加成功后回读
    vi.mocked(fetchUsers).mockResolvedValue({
      list: [{ id: 3, username: 'bob', displayName: null }] as never, total: 1, page: 1, pageSize: 50,
    })
    let finishAdd!: () => void
    vi.mocked(addRoleMembers).mockReturnValueOnce(new Promise<void>((resolve) => { finishAdd = resolve }) as never)
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    await screen.findByText(/爱丽丝/)
    await pickCandidate('bob')
    fireEvent.click(screen.getByRole('button', { name: /^添\s*加$/ }))      // 请求悬着
    await waitFor(() => expect(addRoleMembers).toHaveBeenCalledWith(5, [3]))
    fireEvent.click(document.querySelector('.ant-modal-close')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(await screen.findByText('成员'))                        // 同一个角色、新的一回
    await screen.findByText(/爱丽丝/)
    await pickCandidate('bob')
    await act(async () => {
      finishAdd()
      await new Promise((r) => setTimeout(r, 0))
    })
    // 以角色 id 作守卫时，重开同一个角色等于「还是我」——上一回的完成就把这一回刚选的清掉了
    expect(document.querySelector('.ant-select-selection-item'), '上一回的添加完成，不该清掉这一回的选择').not.toBeNull()
  })

  it('上一回的添加已提交但回读失败：不清掉新弹窗里刚选的待添加用户', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchRoleMembers, fetchUsers, addRoleMembers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce(
      [CUSTOM, { ...CUSTOM, id: 6, roleCode: 'OPS', roleName: '运维' }] as never)
    vi.mocked(fetchRoleMembers)
      .mockResolvedValueOnce([{ id: 2, username: 'alice', displayName: '爱丽丝' }] as never)   // 打开第一个角色
      .mockResolvedValueOnce([] as never)                                                      // 打开第二个角色
      .mockRejectedValueOnce(new Error('网络异常'))                                            // 添加成功后的回读
    vi.mocked(fetchUsers).mockResolvedValue({
      list: [{ id: 3, username: 'bob', displayName: null }] as never, total: 1, page: 1, pageSize: 50,
    })
    let finishAdd!: () => void
    vi.mocked(addRoleMembers).mockReturnValueOnce(new Promise<void>((resolve) => { finishAdd = resolve }) as never)
    renderPage()
    fireEvent.click((await screen.findAllByText('成员'))[0])
    await screen.findByText(/爱丽丝/)
    await pickCandidate('bob')
    fireEvent.click(screen.getByRole('button', { name: /^添\s*加$/ }))      // 请求悬着
    await waitFor(() => expect(addRoleMembers).toHaveBeenCalledWith(5, [3]))
    fireEvent.click(document.querySelector('.ant-modal-close')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getAllByText('成员')[1])
    await screen.findByRole('dialog')
    await pickCandidate('bob')
    await act(async () => {
      finishAdd()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(await screen.findByText('已提交，但成员列表刷新失败：网络异常')).toBeInTheDocument()
    expect(document.querySelector('.ant-select-selection-item'), '别的角色那一回的完成，不该清掉这里的选择').not.toBeNull()
  })

  it('权限矩阵：加载完成前不能保存，也不带上一个角色的勾选', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchAllPermissions, fetchRolePermissionIds } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    vi.mocked(fetchAllPermissions).mockResolvedValue(PERMS as never)
    let finishLoad!: (v: string[]) => void
    vi.mocked(fetchRolePermissionIds)
      .mockResolvedValueOnce(['material:view', 'part:create'] as never)
      .mockReturnValueOnce(new Promise((resolve) => { finishLoad = resolve }) as never)
    renderPage()
    fireEvent.click(await screen.findByText(/权限配置/))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: '新建物料' })).toBeChecked())
    fireEvent.click(document.querySelector('.ant-modal-close')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // 再开一次，这次加载悬着（上一回的弹窗标题也含「权限配置」且关闭后仍在 DOM 里：取表格里第一个链接）
    fireEvent.click(screen.getAllByText(/权限配置/)[0])
    await waitFor(() => expect(fetchRolePermissionIds).toHaveBeenCalledTimes(2))
    // 矩阵是覆盖式保存：加载在途时勾选必须是空的、「保存配置」必须不可点——否则一点就把角色权限改掉
    expect(screen.queryByRole('checkbox', { checked: true })).toBeNull()
    expect(screen.getByRole('button', { name: /保存配置$/ })).toBeDisabled()
    await act(async () => {
      finishLoad(['material:view'])
      await new Promise((r) => setTimeout(r, 0))
    })
    await waitFor(() => expect(screen.getByRole('button', { name: /保存配置$/ })).toBeEnabled())
    expect(screen.getByRole('checkbox', { name: '查看物料' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '新建物料' })).not.toBeChecked()
  })

  it('权限矩阵请求在途时切到另一个角色：后到的勾选不写进新弹窗（保存是覆盖式的，串台即写错权限）', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchAllPermissions, fetchRolePermissionIds } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce(
      [CUSTOM, { ...CUSTOM, id: 6, roleCode: 'OPS', roleName: '运维' }] as never)
    vi.mocked(fetchAllPermissions).mockResolvedValue(PERMS as never)
    let resolveFirst!: (v: string[]) => void
    vi.mocked(fetchRolePermissionIds)
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve }) as never)   // 第一个角色：悬着
      .mockResolvedValueOnce([] as never)                                                    // 第二个角色：本来没有权限点
    renderPage()
    fireEvent.click((await screen.findAllByText(/权限配置/))[0])
    await waitFor(() => expect(fetchRolePermissionIds).toHaveBeenCalledTimes(1))
    fireEvent.click(document.querySelector('.ant-modal-close')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getAllByText(/权限配置/)[1])
    await waitFor(() => expect(screen.getByRole('button', { name: /保存配置$/ })).toBeEnabled())
    // 第一个角色的勾选这时才到：弹窗看的是第二个角色，不该被它覆盖
    await act(async () => {
      resolveFirst(['material:view', 'part:create'])
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(screen.queryByRole('checkbox', { checked: true })).toBeNull()
  })

  it('权限矩阵加载被拒：给出错误提示并关掉弹窗（加载不出来就不能保存）', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchAllPermissions, fetchRolePermissionIds, saveRolePermissions } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    vi.mocked(fetchAllPermissions).mockResolvedValue(PERMS as never)
    vi.mocked(fetchRolePermissionIds).mockRejectedValueOnce(new Error('角色不存在'))
    renderPage()
    fireEvent.click(await screen.findByText(/权限配置/))
    expect(await screen.findByText('角色不存在')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(saveRolePermissions).not.toHaveBeenCalled()
  })

  it('候选用户加载失败：给出提示（此前是未处理的 Promise 拒绝）', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchUsers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    vi.mocked(fetchUsers).mockRejectedValueOnce(new Error('网络异常'))
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    expect(await screen.findByText('候选用户加载失败，可在下拉框里输入用户名搜索')).toBeInTheDocument()
  })

  it('用户搜过之后初始候选才到：不覆盖搜索结果', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchUsers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    let resolveInitial!: (v: unknown) => void
    vi.mocked(fetchUsers)
      .mockReturnValueOnce(new Promise((resolve) => { resolveInitial = resolve }) as never)   // 初始候选：悬着
      .mockResolvedValueOnce({                                              // 用户的搜索
        list: [{ id: 3, username: 'bob', displayName: null }], total: 1, page: 1, pageSize: 50,
      } as never)
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    await waitFor(() => expect(fetchUsers).toHaveBeenCalledTimes(1))
    // 输入即触发搜索并展开下拉（此时再 mouseDown 反而会把它收起）
    fireEvent.change(document.querySelector('.ant-select-selection-search-input')!, { target: { value: 'bo' } })
    expect(await screen.findByText('bob')).toBeInTheDocument()
    await act(async () => {
      resolveInitial({
        list: [{ id: 4, username: 'carol', displayName: null }], total: 1, page: 1, pageSize: 50,
      })
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(screen.queryByText('carol'), '初始候选晚到，不该覆盖搜索结果').toBeNull()
    expect(screen.getByText('bob')).toBeInTheDocument()
  })

  it('连着搜索：先发出的那次结果晚到，不覆盖后一次的结果', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchUsers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    let resolveSlow!: (v: unknown) => void
    vi.mocked(fetchUsers)
      .mockResolvedValueOnce({ list: [], total: 0, page: 1, pageSize: 50 } as never)          // 初始候选
      .mockReturnValueOnce(new Promise((resolve) => { resolveSlow = resolve }) as never)     // 搜 "a"：悬着
      .mockResolvedValueOnce({                                                               // 搜 "bo"
        list: [{ id: 3, username: 'bob', displayName: null }], total: 1, page: 1, pageSize: 50,
      } as never)
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    await waitFor(() => expect(fetchUsers).toHaveBeenCalledTimes(1))
    const input = document.querySelector('.ant-select-selection-search-input')!
    fireEvent.change(input, { target: { value: 'a' } })
    await waitFor(() => expect(fetchUsers).toHaveBeenCalledTimes(2))
    fireEvent.change(input, { target: { value: 'bo' } })
    expect(await screen.findByText('bob')).toBeInTheDocument()
    await act(async () => {
      resolveSlow({
        list: [{ id: 2, username: 'alice', displayName: '爱丽丝' }], total: 1, page: 1, pageSize: 50,
      })
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(screen.queryByText('alice'), '先发出的搜索晚到，不该覆盖后一次的结果').toBeNull()
  })

  // ===== 三轮审查（二轮增量）与顺带发现 =====

  it('打开另一个角色的成员弹窗：加载在途时不显示上一个角色的成员', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchRoleMembers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce(
      [CUSTOM, { ...CUSTOM, id: 6, roleCode: 'OPS', roleName: '运维' }] as never)
    let finishSecond!: (v: unknown) => void
    vi.mocked(fetchRoleMembers)
      .mockResolvedValueOnce([{ id: 2, username: 'alice', displayName: '爱丽丝' }] as never)   // 第一个角色
      .mockReturnValueOnce(new Promise((resolve) => { finishSecond = resolve }) as never)     // 第二个角色：悬着
    renderPage()
    fireEvent.click((await screen.findAllByText('成员'))[0])
    await screen.findByText(/爱丽丝/)
    fireEvent.click(document.querySelector('.ant-modal-close')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getAllByText('成员')[1])
    // 新标题下不能还是上一个角色的成员表
    expect(screen.queryByText(/爱丽丝/)).toBeNull()
    await act(async () => {
      finishSecond([])
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(await screen.findByText('暂无成员')).toBeInTheDocument()
  })

  it('保存在途时再点「保存配置」：不重复提交（矩阵是覆盖式保存）', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchAllPermissions, fetchRolePermissionIds, saveRolePermissions } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    vi.mocked(fetchAllPermissions).mockResolvedValue(PERMS as never)
    vi.mocked(fetchRolePermissionIds).mockResolvedValue([] as never)
    let finishSave!: () => void
    vi.mocked(saveRolePermissions).mockReturnValueOnce(new Promise<void>((resolve) => { finishSave = resolve }) as never)
    renderPage()
    fireEvent.click(await screen.findByText(/权限配置/))
    const save = await screen.findByRole('button', { name: /保存配置$/ })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(save)
    fireEvent.click(save)
    await waitFor(() => expect(saveRolePermissions).toHaveBeenCalledTimes(1))
    expect(save, '保存在途：按钮禁用并转圈').toBeDisabled()
    await act(async () => {
      finishSave()
      await new Promise((r) => setTimeout(r, 0))
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('搜索失败：给出提示，之后晚到的初始候选照常填上', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchUsers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    let resolveInitial!: (v: unknown) => void
    vi.mocked(fetchUsers)
      .mockReturnValueOnce(new Promise((resolve) => { resolveInitial = resolve }) as never)   // 初始候选：悬着
      .mockRejectedValueOnce(new Error('网络异常'))                                           // 用户的搜索：失败
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    await waitFor(() => expect(fetchUsers).toHaveBeenCalledTimes(1))
    fireEvent.change(document.querySelector('.ant-select-selection-search-input')!, { target: { value: 'bo' } })
    expect(await screen.findByText('网络异常')).toBeInTheDocument()
    // 搜索没成功过：初始候选不算「覆盖搜索结果」
    await act(async () => {
      resolveInitial({
        list: [{ id: 4, username: 'carol', displayName: null }], total: 1, page: 1, pageSize: 50,
      })
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(await screen.findByText('carol')).toBeInTheDocument()
  })

  it('弹窗关掉之后候选用户才加载失败：不弹提示', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchUsers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    let rejectCandidates!: (e: Error) => void
    vi.mocked(fetchUsers).mockReturnValueOnce(new Promise((_, reject) => { rejectCandidates = reject }) as never)
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    await waitFor(() => expect(fetchUsers).toHaveBeenCalledTimes(1))
    fireEvent.click(document.querySelector('.ant-modal-close')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await act(async () => {
      rejectCandidates(new Error('网络异常'))
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(document.querySelector('.ant-message-notice:not([class*="-leave"])')).toBeNull()
  })

  it('同一回里连续两次变更：先发出的回读晚到，不盖掉后一次的成员表', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchRoleMembers, fetchUsers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    let resolveFirst!: (v: unknown) => void
    vi.mocked(fetchRoleMembers)
      .mockResolvedValueOnce([{ id: 2, username: 'alice', displayName: '爱丽丝' }] as never)   // 打开：成员 alice
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve }) as never)     // 移除 alice 后的回读：悬着
      .mockResolvedValueOnce([{ id: 3, username: 'bob', displayName: null }] as never)        // 添加 bob 后的回读
    vi.mocked(fetchUsers).mockResolvedValue({
      list: [{ id: 3, username: 'bob', displayName: null }] as never, total: 1, page: 1, pageSize: 50,
    })
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    const item = (await screen.findByText(/爱丽丝/)).closest('.ant-list-item') as HTMLElement
    fireEvent.click(within(item).getByText('移除'))                 // 移除 alice：变更成功，回读悬着
    await waitFor(() => expect(fetchRoleMembers).toHaveBeenCalledTimes(2))
    await pickCandidate('bob')
    fireEvent.click(screen.getByRole('button', { name: /^添\s*加$/ }))
    expect(await screen.findByText('bob（-）'), '后一次变更的回读应显示新的成员表').toBeInTheDocument()
    expect(screen.queryByText(/爱丽丝/)).toBeNull()
    await act(async () => {
      resolveFirst([{ id: 2, username: 'alice', displayName: '爱丽丝' }] as never)   // 先发出的回读晚到：旧的成员表
      await new Promise((r) => setTimeout(r, 0))
    })
    // 此前回读只认打开令牌：后到的旧列表把刚变更的结果盖回去，已移除的成员又出现在列表里
    expect(screen.queryByText(/爱丽丝/), '后到的旧回读不该盖掉新的成员表').toBeNull()
    expect(screen.getByText('bob（-）')).toBeInTheDocument()
  })
  it('搜索在途时又选了一个候选：结果到达后已选的仍在选项里', { timeout: 120000 }, async () => {
    const { fetchRoles, fetchUsers } = await import('../api/user')
    vi.mocked(fetchRoles).mockResolvedValueOnce([CUSTOM] as never)
    let resolveSearch!: (v: unknown) => void
    vi.mocked(fetchUsers)
      .mockResolvedValueOnce({                                              // 初始候选
        list: [{ id: 2, username: 'alice', displayName: null }], total: 1, page: 1, pageSize: 50,
      } as never)
      .mockReturnValueOnce(new Promise((resolve) => { resolveSearch = resolve }) as never)   // 搜 "bo"：悬着
    renderPage()
    fireEvent.click(await screen.findByText('成员'))
    // 候选渲染在展开区里：先展开下拉，再在搜索框里输入（搜索在途，下拉里还是初始候选）
    fireEvent.mouseDown(document.querySelector('.ant-select-selector')!)
    await screen.findByText('alice')
    fireEvent.change(document.querySelector('.ant-select-selection-search-input')!, { target: { value: 'bo' } })
    await waitFor(() => expect(fetchUsers).toHaveBeenCalledTimes(2))
    // 搜索在途：此时选中 alice（待添加 = [2]）
    fireEvent.click(screen.getByText('alice'))
    await waitFor(() => expect(document.querySelector('.ant-select-selection-item')).not.toBeNull())
    await act(async () => {
      resolveSearch({ list: [{ id: 3, username: 'bob', displayName: null }], total: 1, page: 1, pageSize: 50 })
      await new Promise((r) => setTimeout(r, 0))
    })
    // 此前：合并搜索结果时用的是发起搜索那一刻的待添加列表（空），在途期间选的 alice 被挤出选项
    // （rc-select 沿用缓存的标签，裸 id 未必露出来；但下拉里再也找不到这一项）
    const optionTexts = [...document.querySelectorAll('.ant-select-item-option-content')].map((e) => e.textContent)
    expect(optionTexts).toEqual(expect.arrayContaining(['alice', 'bob']))
    expect(document.querySelector('.ant-select-selection-item')?.textContent).toContain('alice')
  })

})
