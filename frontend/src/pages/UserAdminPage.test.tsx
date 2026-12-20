import { configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import UserAdminPage from './UserAdminPage'
import { fetchHandoverPending } from '../api/user'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { ApiError } from '../api/client'

// 本文件要开确认弹窗等重组件：等待上限 30s、重用例超时统一 120s（通过时等待一满足即返回；依据见开发约定「重页面单测」）
configure({ asyncUtilTimeout: 30000 })

// v1.27 P4#24 首批：用户管理页列表/启停交互（mock API 层，无后端）
vi.mock('../api/user', () => ({
  fetchUsers: vi.fn(async () => ({
    list: [
      { id: 1, username: 'admin', displayName: '管理员', userType: 'NORMAL', status: 'ACTIVE', orgName: null },
      { id: 2, username: 'alice', displayName: '爱丽丝', userType: 'NORMAL', status: 'ACTIVE', orgName: '研发部' },
      { id: 3, username: 'bob', displayName: '鲍勃', userType: 'NORMAL', status: 'DISABLED', orgName: null },
    ],
    total: 3, page: 1, pageSize: 10,
  })),
  fetchRoles: vi.fn(async () => [{ id: 1, roleCode: 'ADMINS', roleName: '管理员' }]),
  enableUser: vi.fn(async () => undefined),
  disableUser: vi.fn(async () => undefined),
  batchUserStatus: vi.fn(async () => undefined),
  createUser: vi.fn(async () => ({ id: 3 })),
  deleteUser: vi.fn(async () => undefined),
  resetUserPassword: vi.fn(async () => 'Of@tmp123'),
  assignUserOrg: vi.fn(async () => undefined),
  // 审批交接（2026-12-20）：缺省「名下没事、没人接手」
  fetchHandoverPending: vi.fn(async () => ({ openTasks: 0, runningInstances: 0, handoverTo: null, handoverName: null })),
  fetchUserOptions: vi.fn(async () => [
    { id: 1, username: 'admin', displayName: '管理员' },
    { id: 2, username: 'alice', displayName: '爱丽丝' },
  ]),
  handoverUser: vi.fn(async () => ({ transferredTasks: 2, runningInstances: 1 })),
}))
vi.mock('../api/org', () => ({ fetchOrgTree: vi.fn(async () => []) }))

function permOf(userId = 1): PermContextValue {
  return {
    user: { id: userId, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

function renderPage(userId = 1) {
  return render(<PermContext.Provider value={permOf(userId)}><UserAdminPage /></PermContext.Provider>)
}

/** 交接弹窗里的下拉：等候选加载完，展开后按显示名选人（列表的组织列也有下拉，只在弹窗里找）。 */
async function pickHandover(dialog: HTMLElement, label: string) {
  const { fetchUserOptions } = await import('../api/user')
  await waitFor(() => expect(vi.mocked(fetchUserOptions).mock.results.length).toBeGreaterThan(0))
  await vi.mocked(fetchUserOptions).mock.results[0].value
  fireEvent.mouseDown(dialog.querySelector('.ant-select-selector')!)
  fireEvent.click(await screen.findByText(label))
}

beforeEach(() => {
  vi.clearAllMocks()
  // clearAllMocks 不清 mockResolvedValue 留下的实现：每条用例前把缺省（名下没事、没人接手）摆回去
  vi.mocked(fetchHandoverPending).mockResolvedValue({ openTasks: 0, runningInstances: 0, handoverTo: null, handoverName: null })
})

describe('UserAdminPage', () => {
  it('渲染用户列表与状态 Tag（启用/停用）', async () => {
    renderPage()
    expect(await screen.findByText('alice')).toBeInTheDocument()
    expect(screen.getAllByText('启用').length).toBeGreaterThan(0)   // 状态 Tag + bob 行启用按钮
    expect(screen.getAllByText('停用').length).toBeGreaterThan(0)
  })

  // 审批交接（2026-12-20）：停用走弹窗——一点即停会把名下在办的审批挂死在节点上
  it('点停用须在弹窗里确认：点「停用」不发请求，弹窗确认后才调 disableUser（不指定交接人时不带请求体）', async () => {
    const { disableUser, fetchHandoverPending } = await import('../api/user')
    renderPage(1)
    // alice（id=2，非当前用户）行有可点的停用按钮；admin 行禁用；正则兼容 antd 两字按钮自动空格
    const buttons = await screen.findAllByRole('button', { name: /^停\s*用$/ }, { timeout: 4000 })
    const clickable = buttons.find((b) => !b.hasAttribute('disabled'))
    expect(clickable).toBeTruthy()
    fireEvent.click(clickable!)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('停用用户 alice？')).toBeInTheDocument()
    expect(disableUser, '停用后该用户无法登录办理，须二次确认').not.toHaveBeenCalled()
    expect(fetchHandoverPending).toHaveBeenCalledWith(2)   // 弹窗先查他名下在办的审批
    expect(await within(dialog).findByText('他名下没有未办理的审批，也没有在途流程会走到他这一步。')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: /^停\s*用$/ }))
    await waitFor(() => {
      expect(disableUser).toHaveBeenCalledWith(2)
    })
  }, 15000)

  it('停用时指定交接人：弹窗报出名下没办完的事，确认后带交接人调 disableUser', async () => {
    const { disableUser, fetchHandoverPending } = await import('../api/user')
    vi.mocked(fetchHandoverPending).mockResolvedValue({ openTasks: 3, runningInstances: 1, handoverTo: null, handoverName: null })
    renderPage(1)
    const row = (await screen.findByText('alice')).closest('tr')!
    fireEvent.click(within(row).getByRole('button', { name: /^停\s*用$/ }))

    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('3', { selector: 'strong' })).toBeInTheDocument()   // 未办理的待办数
    expect(within(dialog).getByText('1', { selector: 'strong' })).toBeInTheDocument()         // 在途流程数
    expect(disableUser).not.toHaveBeenCalled()
    await pickHandover(dialog, '管理员（admin）')

    fireEvent.click(within(dialog).getByRole('button', { name: /^停\s*用$/ }))
    await waitFor(() => {
      expect(disableUser).toHaveBeenCalledWith(2, 1)
    })
  }, 120000)

  it('已停用的行有「指定交接人」：必须选人才能确认；确认后调 handoverUser，失败时提示并留着弹窗', async () => {
    const { handoverUser } = await import('../api/user')
    renderPage(1)
    const row = (await screen.findByText('bob')).closest('tr')!   // bob = DISABLED
    fireEvent.click(within(row).getByRole('button', { name: '指定交接人' }))

    const dialog = await screen.findByRole('dialog')
    const ok = within(dialog).getByRole('button', { name: '指定交接人' })
    expect(ok).toBeDisabled()   // 没选人不给确认
    await pickHandover(dialog, '爱丽丝（alice）')
    await waitFor(() => expect(ok).not.toBeDisabled())

    vi.mocked(handoverUser).mockRejectedValueOnce(new ApiError(5000, '流程服务不可用: 连接被拒'))
    fireEvent.click(ok)
    expect(await screen.findByText('流程服务不可用: 连接被拒')).toBeInTheDocument()
    expect(screen.getByRole('dialog'), '交接没做成，弹窗留着让操作者重试').toBeInTheDocument()

    fireEvent.click(ok)
    await waitFor(() => expect(handoverUser).toHaveBeenCalledWith(3, 2))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  }, 120000)

  it('停用并交接没做成（3014）：如实提示、列表刷新、弹窗留着；再点确认只补交接，不再停用一次', async () => {
    const { disableUser, handoverUser } = await import('../api/user')
    vi.mocked(disableUser).mockRejectedValueOnce(new ApiError(3014,
      '用户已停用，但交接没有完成：流程服务不可用: 连接被拒；可在用户列表里对该用户「指定交接人」重试'))
    renderPage(1)
    const row = (await screen.findByText('alice')).closest('tr')!
    fireEvent.click(within(row).getByRole('button', { name: /^停\s*用$/ }))
    const dialog = await screen.findByRole('dialog')
    await pickHandover(dialog, '管理员（admin）')
    fireEvent.click(within(dialog).getByRole('button', { name: /^停\s*用$/ }))

    expect((await screen.findAllByText(/用户已停用，但交接没有完成/)).length).toBeGreaterThan(0)
    expect(screen.getByRole('dialog'), '人已停用、交接没做成，弹窗留着让操作者重试').toBeInTheDocument()
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '指定交接人' })).not.toBeDisabled())

    fireEvent.click(within(dialog).getByRole('button', { name: '指定交接人' }))
    await waitFor(() => expect(handoverUser).toHaveBeenCalledWith(2, 1))
    expect(disableUser, '重试只补交接，不再停用一次').toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  }, 120000)

  it('查不到他名下在办的流程：弹窗说明原因、选不了交接人，仍可点停用（成不成由后端定）', async () => {
    const { disableUser, fetchHandoverPending } = await import('../api/user')
    vi.mocked(fetchHandoverPending).mockRejectedValueOnce(new ApiError(5000, '流程服务不可用: 连接被拒'))
    renderPage(1)
    const row = (await screen.findByText('alice')).closest('tr')!
    fireEvent.click(within(row).getByRole('button', { name: /^停\s*用$/ }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/没查到他名下在办的流程（流程服务不可用: 连接被拒）/)).toBeInTheDocument()
    // 停用现在要求先让委托规则失效：流程服务不通时停用同样会被拒，提示不能再说「可以先停用」
    expect(within(dialog).getByText(/流程服务不通时停用同样会被拒绝/)).toBeInTheDocument()
    expect(within(dialog).getByRole('combobox')).toBeDisabled()

    fireEvent.click(within(dialog).getByRole('button', { name: /^停\s*用$/ }))
    await waitFor(() => expect(disableUser).toHaveBeenCalledWith(2))
  }, 120000)

  it('点启用调 enableUser', async () => {
    const { enableUser } = await import('../api/user')
    renderPage()
    const enableButtons = await screen.findAllByRole('button', { name: /^启\s*用$/ }, { timeout: 4000 })
    fireEvent.click(enableButtons[0])
    await waitFor(() => {
      expect(enableUser).toHaveBeenCalledWith(3)   // bob（DISABLED 行的启用按钮）
    })
  }, 120000)

  // v1.50：契约层 e2e（e2e/admin.e2e.ts 骨架15）首跑翻出——删除不可恢复却一点即发
  // 2026-12-20（用户定）：名下有未办结的审批时删除要提醒，确认要删照删
  it('删除用户须二次确认：先查他名下在办的审批；没有就直接确认删除', async () => {
    const { deleteUser, fetchHandoverPending } = await import('../api/user')
    renderPage()
    const row = (await screen.findByText('alice')).closest('tr')!
    fireEvent.click(within(row).getByRole('button', { name: /^删\s*除$/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('删除用户 alice？')).toBeInTheDocument()
    expect(deleteUser, '删除后无法登录且界面没有恢复入口，不得一点即发').not.toHaveBeenCalled()
    expect(fetchHandoverPending).toHaveBeenCalledWith(2)   // 弹窗先查他名下在办的审批
    expect(await within(dialog).findByText('他名下没有未办理的审批，也没有在途流程会走到他这一步。')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(deleteUser).toHaveBeenCalledWith(2))
  }, 120000)

  it('名下有未办结的审批时删除弹窗点名提醒，确认后照删（不拦）', async () => {
    const { deleteUser, fetchHandoverPending } = await import('../api/user')
    vi.mocked(fetchHandoverPending).mockResolvedValue({ openTasks: 3, runningInstances: 1, handoverTo: null, handoverName: null })
    renderPage()
    const row = (await screen.findByText('alice')).closest('tr')!
    fireEvent.click(within(row).getByRole('button', { name: /^删\s*除$/ }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('3', { selector: 'strong' })).toBeInTheDocument()   // 未办理的待办数
    expect(within(dialog).getByText('1', { selector: 'strong' })).toBeInTheDocument()         // 在途流程数
    expect(within(dialog).getByText(/个未办理的审批待办，删除后没有人能办，界面没有恢复入口。/)).toBeInTheDocument()
    expect(within(dialog).getByText(/个在途流程会走到他这一步，删除后没有人能办。/)).toBeInTheDocument()
    expect(within(dialog).getByText('建议先停用并指定交接人，再删除。')).toBeInTheDocument()
    expect(deleteUser, '提醒归提醒，没确认之前不动手').not.toHaveBeenCalled()

    const ok = within(dialog).getByRole('button', { name: '确认删除' })
    expect(ok).not.toBeDisabled()   // 不拦
    fireEvent.click(ok)
    await waitFor(() => expect(deleteUser).toHaveBeenCalledWith(2))
  }, 120000)

  it('查清他名下在办的审批之前不给确认；查不到时说明原因，仍可确认删除', async () => {
    const { deleteUser, fetchHandoverPending } = await import('../api/user')
    let resolve!: (v: Awaited<ReturnType<typeof fetchHandoverPending>>) => void
    vi.mocked(fetchHandoverPending).mockReturnValueOnce(new Promise((r) => { resolve = r }))
    renderPage()
    const row = (await screen.findByText('alice')).closest('tr')!
    fireEvent.click(within(row).getByRole('button', { name: /^删\s*除$/ }))
    const dialog = await screen.findByRole('dialog')
    const ok = within(dialog).getByRole('button', { name: '确认删除' })
    expect(within(dialog).getByText('正在查他名下在办的流程…')).toBeInTheDocument()
    expect(ok).toBeDisabled()   // 提醒还没出来就能点，等于没提醒
    fireEvent.click(ok)
    expect(deleteUser).not.toHaveBeenCalled()

    resolve({ openTasks: 0, runningInstances: 0, handoverTo: null, handoverName: null })
    await waitFor(() => expect(ok).not.toBeDisabled())

    vi.mocked(fetchHandoverPending).mockRejectedValueOnce(new ApiError(5000, '流程服务不可用: 连接被拒'))
    fireEvent.click(within(dialog).getByRole('button', { name: /取\s*消/ }))
    fireEvent.click(within(row).getByRole('button', { name: /^删\s*除$/ }))
    const reopened = await screen.findByRole('dialog')
    expect(await within(reopened).findByText(/没查到他名下在办的流程（流程服务不可用: 连接被拒）/)).toBeInTheDocument()
    const retry = within(reopened).getByRole('button', { name: '确认删除' })
    await waitFor(() => expect(retry).not.toBeDisabled())
    fireEvent.click(retry)
    await waitFor(() => expect(deleteUser).toHaveBeenCalledWith(2))
  }, 120000)

  it('已有交接人的用户：在途流程由交接人接手，删除弹窗不说「没有人能办」、不给建议', async () => {
    const { deleteUser, fetchHandoverPending } = await import('../api/user')
    vi.mocked(fetchHandoverPending).mockResolvedValue({ openTasks: 0, runningInstances: 2, handoverTo: 1, handoverName: '管理员' })
    renderPage()
    const row = (await screen.findByText('bob')).closest('tr')!   // bob = DISABLED，名下在途流程已交给管理员
    fireEvent.click(within(row).getByRole('button', { name: /^删\s*除$/ }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/个在途流程会走到他这一步，现任交接人 管理员 会接手，删除后照旧。/)).toBeInTheDocument()
    expect(within(dialog).queryByText(/没有人能办/)).toBeNull()
    expect(within(dialog).queryByText(/建议先/)).toBeNull()
    expect(dialog.querySelector('.ant-typography-danger')).toBeNull()

    fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(deleteUser).toHaveBeenCalledWith(3))
  }, 120000)

  it('删除失败：如实提示原因，弹窗留着可以重试', async () => {
    const { deleteUser } = await import('../api/user')
    vi.mocked(deleteUser).mockRejectedValueOnce(new ApiError(5000, '流程服务不可用: 连接被拒'))
    renderPage()
    const row = (await screen.findByText('alice')).closest('tr')!
    fireEvent.click(within(row).getByRole('button', { name: /^删\s*除$/ }))
    const dialog = await screen.findByRole('dialog')
    const ok = within(dialog).getByRole('button', { name: '确认删除' })
    await within(dialog).findByText('他名下没有未办理的审批，也没有在途流程会走到他这一步。')
    fireEvent.click(ok)

    expect(await screen.findByText('流程服务不可用: 连接被拒')).toBeInTheDocument()
    expect(screen.getByRole('dialog'), '删除没成，弹窗留着').toBeInTheDocument()
    await waitFor(() => expect(ok).not.toHaveClass('ant-btn-loading'))
    fireEvent.click(ok)
    await waitFor(() => expect(deleteUser).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  }, 120000)

  it('批量停用须二次确认：点按钮不发请求，确认后才调 batchUserStatus；批量启用不拦', async () => {
    const { batchUserStatus } = await import('../api/user')
    const { container } = renderPage()
    await screen.findByText('alice')
    fireEvent.click(container.querySelector('thead input[type="checkbox"]')!)   // 全选：三行都勾上
    const disable = screen.getByRole('button', { name: '批量停用' })
    await waitFor(() => expect(disable).not.toBeDisabled())
    fireEvent.click(disable)
    const dialog = await screen.findByRole('dialog')
    // 静态确认框的标题渲染两份（外层 div 与内层 span）
    expect(within(dialog).getAllByText('停用选中的 3 个用户？').length).toBeGreaterThan(0)
    expect(batchUserStatus, '批量停用连带让委托规则失效，不得一点即发').not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: '确认停用' }))
    await waitFor(() => expect(batchUserStatus).toHaveBeenCalledWith([1, 2, 3], false))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // 批量停用之后列表刷新、勾选清空：重新全选再点批量启用
    await waitFor(() => expect(container.querySelector('thead input[type="checkbox"]')).not.toBeChecked())
    fireEvent.click(container.querySelector('thead input[type="checkbox"]')!)
    const enable = screen.getByRole('button', { name: '批量启用' })
    await waitFor(() => expect(enable).not.toBeDisabled())
    fireEvent.click(enable)
    await waitFor(() => expect(batchUserStatus).toHaveBeenCalledWith([1, 2, 3], true))
    expect(screen.queryByRole('dialog')).toBeNull()
  }, 120000)
})
