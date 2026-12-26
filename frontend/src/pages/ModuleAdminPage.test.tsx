import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { message } from 'antd'
import ModuleAdminPage from './ModuleAdminPage'
import { disableModule, enableModule, fetchModules } from '../api/modules'
import type { ModuleInfo } from '../api/modules'
import { PermContext, type PermContextValue } from '../perm/PermContext'

// R14 第四批（v1.28）：模块注册表页列表/空态
// 2026-12-25（e2e 骨架26 首跑翻出）：启停的在途判断（按模块键记、等在途的列表请求都回来才解）与列表的请求序号守卫
vi.mock('../api/modules', () => ({
  fetchModules: vi.fn(async () => []),
  enableModule: vi.fn(async () => undefined),
  disableModule: vi.fn(async () => undefined),
}))

function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

// 表格 + 确认气泡在 jsdom 里偏重，全量并发下默认的 1 秒等待 / 5 秒用例超时不够：成对放宽（重用例 30 秒）
configure({ asyncUtilTimeout: 10_000 })

const moduleOf = (over: Partial<ModuleInfo> = {}): ModuleInfo => ({
  id: 5, moduleKey: 'project', moduleType: 'BUSINESS', displayName: '项目', version: '0.1.0',
  status: 'ENABLED', routes: '["/api/v1/projects"]', menu: null, dependencies: '[]',
  serviceUri: '8090', heartbeatAt: '2026-12-25T10:00:00', registeredAt: '2026-01-01T00:00:00',
  ...over,
})

/** 手里握着 resolve 的 Promise：把某一次请求的响应扣住，等后面的请求先回来再放行 */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

const rowOf = (key: string) => screen.getByText(key).closest('tr') as HTMLElement
const btnIn = (row: HTMLElement, name: RegExp) => within(row).getByRole('button', { name })
const renderPage = () =>
  render(<PermContext.Provider value={permOf()}><ModuleAdminPage /></PermContext.Provider>)

beforeEach(() => {
  // clearAllMocks 不还原 mockResolvedValue 留下的实现：每条用例自己摆回缺省
  vi.mocked(fetchModules).mockReset().mockResolvedValue([])
  vi.mocked(enableModule).mockReset().mockResolvedValue(undefined)
  vi.mocked(disableModule).mockReset().mockResolvedValue(undefined)
})
afterEach(async () => {
  await act(async () => { message.destroy() })   // 包在 act 里：antd 的提示容器是异步卸载的，不包会给下一条用例留 act 警告
})

describe('ModuleAdminPage', () => {
  it('列表渲染模块 key/显示名/类型', async () => {
    vi.mocked(fetchModules).mockResolvedValueOnce([
      moduleOf({ id: 1, moduleKey: 'auth', moduleType: 'KERNEL', displayName: '认证与用户',
        routes: '["/api/v1/auth"]' }),
    ])
    renderPage()
    expect(await screen.findByText('auth')).toBeInTheDocument()
    expect(screen.getByText('认证与用户')).toBeInTheDocument()
  })

  it('空列表展示空态', async () => {
    renderPage()
    expect(await screen.findAllByText('No data')).not.toHaveLength(0)
  })

  it('操作列按类型与状态给键：KERNEL 没有启停键，启用的只有「停用」，停用的只有「启用」', { timeout: 30_000 }, async () => {
    vi.mocked(fetchModules).mockResolvedValue([
      moduleOf({ id: 1, moduleKey: 'auth', moduleType: 'KERNEL' }),
      moduleOf({ id: 2, moduleKey: 'project' }),
      moduleOf({ id: 3, moduleKey: 'doc', status: 'DISABLED' }),
    ])
    renderPage()
    await screen.findByText('auth')
    expect(within(rowOf('auth')).queryAllByRole('button')).toHaveLength(0)
    expect(btnIn(rowOf('project'), /停\s*用$/)).toBeEnabled()
    expect(within(rowOf('project')).queryByRole('button', { name: /启\s*用$/ })).not.toBeInTheDocument()
    expect(btnIn(rowOf('doc'), /启\s*用$/)).toBeEnabled()
    expect(within(rowOf('doc')).queryByRole('button', { name: /停\s*用$/ })).not.toBeInTheDocument()
  })

  it('慢响应下连点「启用」只发一次请求；列表刷新回来之前保持不可点', { timeout: 30_000 }, async () => {
    const enabling = deferred<void>()
    const reloaded = deferred<ModuleInfo[]>()
    vi.mocked(fetchModules)
      .mockResolvedValueOnce([moduleOf({ status: 'DISABLED' })])
      .mockImplementationOnce(() => reloaded.promise)   // 启用成功后的重拉：扣住
    vi.mocked(enableModule).mockImplementationOnce(() => enabling.promise)
    renderPage()
    await screen.findByText('project')
    const enable = btnIn(rowOf('project'), /启\s*用$/)
    fireEvent.click(enable)
    fireEvent.click(enable)   // 第一下还没回来时再点一下（此前：接口对已启用的模块再启用也放行，连点发两次、多写一行审计）
    expect(enableModule).toHaveBeenCalledTimes(1)
    expect(enable).toBeDisabled()
    await act(async () => { enabling.resolve() })
    expect(await screen.findByText('项目 已启用')).toBeInTheDocument()
    expect(btnIn(rowOf('project'), /启\s*用$/), '列表回来之前仍是不可点').toBeDisabled()
    await act(async () => { reloaded.resolve([moduleOf({ status: 'ENABLED' })]) })
    await waitFor(() => expect(btnIn(rowOf('project'), /停\s*用$/)).toBeEnabled())
    expect(within(rowOf('project')).queryByRole('button', { name: /启\s*用$/ })).not.toBeInTheDocument()
    expect(enableModule).toHaveBeenCalledTimes(1)
    expect(disableModule).not.toHaveBeenCalled()
  })

  it('停用请求在途时点了刷新：刷新的响应（停用之前发出的）晚到，不盖掉停用之后的列表', { timeout: 30_000 }, async () => {
    const disabling = deferred<void>()
    const stale = deferred<ModuleInfo[]>()
    const fresh = deferred<ModuleInfo[]>()
    vi.mocked(fetchModules)
      .mockResolvedValueOnce([moduleOf()])             // 进页面
      .mockImplementationOnce(() => stale.promise)     // 停用在途时的刷新：停用之前发出的，被扣住
      .mockImplementationOnce(() => fresh.promise)     // 停用成功后的重拉：先回来
    vi.mocked(disableModule).mockImplementationOnce(() => disabling.promise)
    renderPage()
    await screen.findByText('project')
    fireEvent.click(btnIn(rowOf('project'), /停\s*用$/))
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }))   // 单测无中文 locale：确认框默认按钮是 OK
    expect(disableModule).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'reload' }))
    expect(fetchModules).toHaveBeenCalledTimes(2)
    await act(async () => { disabling.resolve() })
    expect(fetchModules, '停用成功后重拉列表').toHaveBeenCalledTimes(3)
    await act(async () => { fresh.resolve([moduleOf({ status: 'DISABLED' })]) })
    await waitFor(() => expect(btnIn(rowOf('project'), /启\s*用$/)).toBeEnabled())
    await act(async () => { stale.resolve([moduleOf()]) })
    // 此前：晚到的刷新响应把列表换回停用之前的状态，按钮也跟着换回去
    expect(btnIn(rowOf('project'), /启\s*用$/)).toBeInTheDocument()
    expect(within(rowOf('project')).queryByRole('button', { name: /停\s*用$/ })).not.toBeInTheDocument()
  })

  it('启停后的重拉被一次刷新超越时，在途标记等最新的列表回来才解', { timeout: 30_000 }, async () => {
    const enabling = deferred<void>()
    const reloaded = deferred<ModuleInfo[]>()     // 启用成功后的重拉：被下面的刷新超越
    const refreshed = deferred<ModuleInfo[]>()    // 写操作之后立刻点的刷新：最新的一次
    vi.mocked(fetchModules)
      .mockResolvedValueOnce([moduleOf({ status: 'DISABLED' })])
      .mockImplementationOnce(() => reloaded.promise)
      .mockImplementationOnce(() => refreshed.promise)
    vi.mocked(enableModule).mockImplementationOnce(() => enabling.promise)
    renderPage()
    await screen.findByText('project')
    fireEvent.click(btnIn(rowOf('project'), /启\s*用$/))
    await act(async () => { enabling.resolve() })
    expect(fetchModules, '启用成功后重拉列表').toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'reload' }))
    expect(fetchModules, '刷新超越了那次重拉').toHaveBeenCalledTimes(3)
    await act(async () => { reloaded.resolve([moduleOf({ status: 'ENABLED' })]) })
    // 此前：await load() 被超越时提前返回，在途标记当场解开——最新的列表还没回来，按钮又能点了
    expect(btnIn(rowOf('project'), /启\s*用$/), '被超越的那一次回来时，最新的那一次还在途：仍不可点').toBeDisabled()
    await act(async () => { refreshed.resolve([moduleOf({ status: 'ENABLED' })]) })
    await waitFor(() => expect(btnIn(rowOf('project'), /停\s*用$/)).toBeEnabled())
    expect(enableModule).toHaveBeenCalledTimes(1)
  })

  it('停用被拒：提示原因，状态不变，不重拉列表', { timeout: 30_000 }, async () => {
    vi.mocked(fetchModules).mockResolvedValue([moduleOf()])
    vi.mocked(disableModule).mockRejectedValueOnce(new Error('存在启用中的依赖方，先停用它们: change'))
    renderPage()
    await screen.findByText('project')
    fireEvent.click(btnIn(rowOf('project'), /停\s*用$/))
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }))
    expect(await screen.findByText('存在启用中的依赖方，先停用它们: change')).toBeInTheDocument()
    expect(fetchModules, '失败不重拉列表').toHaveBeenCalledTimes(1)
    await waitFor(() => expect(btnIn(rowOf('project'), /停\s*用$/)).toBeEnabled())
  })
})
