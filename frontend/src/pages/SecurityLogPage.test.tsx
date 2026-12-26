import { act, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SecurityLogPage from './SecurityLogPage'
import { fetchAuditLogs, fetchLoginLogs } from '../api/security'
import type { AuditLog, LoginLog } from '../api/security'
import type { PageData } from '../api/material'

// R14 第四批（v1.28）：安全日志页登录日志/审计日志两 Tab
// 2026-12-25（e2e 骨架25 首跑翻出）：请求序号守卫——先发的响应晚到不盖掉后一次的结果、不盖掉另一个视图的总数；停在后页时再搜索 / 切视图回到第 1 页
vi.mock('../api/security', () => ({
  fetchLoginLogs: vi.fn(async () => ({ list: [], total: 0, page: 1, pageSize: 15 })),
  fetchAuditLogs: vi.fn(async () => ({ list: [], total: 0, page: 1, pageSize: 15 })),
}))

// 全量并发下默认的 1 秒等待不够；等待上限与用例超时成对放宽（重用例 30 秒）
configure({ asyncUtilTimeout: 10_000 })

const emptyPage: PageData<never> = { list: [], total: 0, page: 1, pageSize: 15 }
const pageOf = <T,>(list: T[], total = list.length): PageData<T> => ({ list, total, page: 1, pageSize: 15 })
const loginRow = (username: string, id = 1): LoginLog => ({ id, username, success: 1, reason: 'OK', ip: '127.0.0.1', createdAt: '2026-12-25T10:00:00' })
const auditRow = (action: string): AuditLog => ({ id: 1, operatorId: 1, action, targetType: 'MODULE', targetId: 'doc', detail: null, createdAt: '2026-12-25T10:00:00' })
const operatorRow = (id: number, operator: Pick<AuditLog, 'operatorId' | 'operatorName' | 'operatorDisplayName'>): AuditLog => ({
  id, ...operator, action: `MODULE_${id}`, targetType: 'MODULE', targetId: 'doc', detail: null, createdAt: '2026-12-25T10:00:00',
})

/** 手里握着 resolve 的 Promise：把某一次请求的响应扣住，等后面的请求先回来再放行 */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

/** rc-input 给回车上锁（keydown 置锁、keyup 解锁）：只发 keydown 时第二次不触发 onSearch */
const pressEnter = (el: HTMLElement) => {
  fireEvent.keyDown(el, { key: 'Enter', code: 'Enter' })
  fireEvent.keyUp(el, { key: 'Enter', code: 'Enter' })
}
const search = (placeholder: string, keyword: string) => {
  const box = screen.getByPlaceholderText(placeholder)
  fireEvent.change(box, { target: { value: keyword } })
  pressEnter(box)
}
/** 最近一次列表请求的入参（看 page / 关键字带得对不对） */
const lastLoginArgs = () => {
  const calls = vi.mocked(fetchLoginLogs).mock.calls
  return calls[calls.length - 1]?.[0]
}
const lastAuditArgs = () => {
  const calls = vi.mocked(fetchAuditLogs).mock.calls
  return calls[calls.length - 1]?.[0]
}
const totalText = () => screen.getByText(/^共 \d+ 条$/)

beforeEach(() => {
  // clearAllMocks 不还原 mockResolvedValueOnce 之外的持久实现：每条用例自己摆回缺省
  vi.mocked(fetchLoginLogs).mockReset().mockResolvedValue(emptyPage)
  vi.mocked(fetchAuditLogs).mockReset().mockResolvedValue(emptyPage)
})

describe('SecurityLogPage', () => {
  it('默认 Tab 渲染登录日志（用户名行）', async () => {
    vi.mocked(fetchLoginLogs).mockResolvedValueOnce(pageOf([loginRow('alice')]))
    render(<SecurityLogPage />)
    expect(await screen.findByText('alice')).toBeInTheDocument()
    expect(fetchLoginLogs).toHaveBeenCalled()
  })

  it('切审计 Tab 渲染操作审计行', async () => {
    vi.mocked(fetchAuditLogs).mockResolvedValue(pageOf([auditRow('CONN_CRED_CREATE')]))
    render(<SecurityLogPage />)
    const auditButton = await screen.findByRole('button', { name: /操\s*作\s*审\s*计/ })
    fireEvent.click(auditButton)
    expect(await screen.findByText('CONN_CRED_CREATE')).toBeInTheDocument()
  })

  it('先发的筛选响应晚到，不盖掉后一次的结果（列表与总数都只认最后一次发出的那一次）', { timeout: 30_000 }, async () => {
    const held = deferred<PageData<LoginLog>>()
    vi.mocked(fetchLoginLogs)
      .mockResolvedValueOnce(pageOf([]))                        // 进页面
      .mockImplementationOnce(() => held.promise)               // 第一次搜索：响应被扣住
      .mockResolvedValueOnce(pageOf([loginRow('乙')], 7))       // 第二次搜索：先回来
    render(<SecurityLogPage />)
    await waitFor(() => expect(fetchLoginLogs).toHaveBeenCalledTimes(1))
    search('按用户名筛选', '甲')
    search('按用户名筛选', '乙')
    expect(await screen.findByText('乙')).toBeInTheDocument()
    expect(totalText().textContent).toBe('共 7 条')
    await act(async () => { held.resolve(pageOf([loginRow('甲')], 99)) })
    // 此前：晚到的甲把列表与总数一起换成第一次搜索的结果（搜索框里显示的是「乙」）
    expect(screen.getByText('乙')).toBeInTheDocument()
    expect(screen.queryByText('甲')).not.toBeInTheDocument()
    expect(totalText().textContent).toBe('共 7 条')
  })

  it('被丢弃的那一次不提前收起转圈：当前这一次回来之前表格仍在加载', { timeout: 30_000 }, async () => {
    const held = deferred<PageData<LoginLog>>()
    const current = deferred<PageData<LoginLog>>()
    vi.mocked(fetchLoginLogs)
      .mockResolvedValueOnce(pageOf([]))
      .mockImplementationOnce(() => held.promise)
      .mockImplementationOnce(() => current.promise)
    const { container } = render(<SecurityLogPage />)
    await waitFor(() => expect(fetchLoginLogs).toHaveBeenCalledTimes(1))
    search('按用户名筛选', '甲')
    search('按用户名筛选', '乙')
    // 转圈是 Spin 里的定时器延迟出的：先等它出现，再放行先发的那一次
    await waitFor(() => expect(container.querySelector('.ant-spin-spinning')).not.toBeNull())
    await act(async () => { held.resolve(pageOf([loginRow('甲')], 99)) })
    // 转圈的收起也可能是 Spin 里的定时器做的：给它时间跑完再断言（不然「被晚到的那一次收走」还没来得及发生，断言空过）
    await act(async () => { await new Promise((r) => setTimeout(r, 80)) })
    expect(container.querySelector('.ant-spin-spinning'), '先发的那一次回来时，后一次还在途：转圈不收').not.toBeNull()
    await act(async () => { current.resolve(pageOf([loginRow('乙')], 7)) })
    expect(screen.getByText('乙')).toBeInTheDocument()
    await waitFor(() => expect(container.querySelector('.ant-spin-spinning')).toBeNull())
  })

  it('切到操作审计后，登录日志晚到的响应不盖掉审计的总数', { timeout: 30_000 }, async () => {
    const held = deferred<PageData<LoginLog>>()
    vi.mocked(fetchLoginLogs)
      .mockResolvedValueOnce(pageOf([]))
      .mockImplementationOnce(() => held.promise)               // 登录日志视图里的刷新：响应被扣住
    vi.mocked(fetchAuditLogs).mockResolvedValue(pageOf([auditRow('DRW_DELETE')], 5))
    render(<SecurityLogPage />)
    await waitFor(() => expect(fetchLoginLogs).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'reload' }))
    await waitFor(() => expect(fetchLoginLogs).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('button', { name: /操\s*作\s*审\s*计/ }))
    expect(await screen.findByText('DRW_DELETE')).toBeInTheDocument()
    expect(totalText().textContent).toBe('共 5 条')
    await act(async () => { held.resolve(pageOf([loginRow('admin')], 99)) })
    // 此前：审计表格下面的总数变成登录日志的总数
    expect(screen.getByText('DRW_DELETE')).toBeInTheDocument()
    expect(totalText().textContent).toBe('共 5 条')
  })

  it('停在第 2 页时再搜索、切换视图都回到第 1 页', { timeout: 30_000 }, async () => {
    vi.mocked(fetchLoginLogs).mockResolvedValue(pageOf(Array.from({ length: 15 }, (_, i) => loginRow(`u${i}`, i + 1)), 40))   // 行键是 id：15 行各给一个
    vi.mocked(fetchAuditLogs).mockResolvedValue(pageOf([auditRow('DRW_DELETE')], 20))
    render(<SecurityLogPage />)
    await screen.findByText('u0')
    fireEvent.click(screen.getByTitle('2'))   // antd 分页的页码项
    await waitFor(() => expect(lastLoginArgs()?.page).toBe(2))
    search('按用户名筛选', 'u')
    await waitFor(() => expect(lastLoginArgs()).toMatchObject({ page: 1, username: 'u' }))
    fireEvent.click(screen.getByTitle('2'))
    await waitFor(() => expect(lastLoginArgs()?.page).toBe(2))
    fireEvent.click(screen.getByRole('button', { name: /操\s*作\s*审\s*计/ }))
    await screen.findByText('DRW_DELETE')
    expect(lastAuditArgs()?.page, '切视图带 page=1').toBe(1)
    expect(screen.getByTitle('2').className, '审计视图停在第 1 页').not.toContain('ant-pagination-item-active')
  })

  // 2026-12-26 批（用户拍板项）：「操作人」列显示用户名称 + id
  it('操作审计的「操作人」列显示「姓名（用户名）#id」；缺姓名 / 缺用户名 / 都缺时逐级退到 id，系统动作显示 -', { timeout: 30_000 }, async () => {
    vi.mocked(fetchAuditLogs).mockResolvedValue(pageOf([
      operatorRow(1, { operatorId: 1, operatorDisplayName: '系统管理员', operatorName: 'admin' }),
      operatorRow(2, { operatorId: 2, operatorDisplayName: null, operatorName: 'zhangsan' }),
      operatorRow(3, { operatorId: 3, operatorDisplayName: '李四', operatorName: '李四' }),
      operatorRow(4, { operatorId: 4, operatorDisplayName: null, operatorName: null }),
      operatorRow(5, { operatorId: null, operatorDisplayName: null, operatorName: null }),
    ]))
    render(<SecurityLogPage />)
    fireEvent.click(await screen.findByRole('button', { name: /操\s*作\s*审\s*计/ }))
    expect(await screen.findByText('系统管理员（admin）#1')).toBeInTheDocument()
    // 此前：这一列只显示 operatorId（1 / 2 / 3 / 4）
    const cells = () => [...document.querySelectorAll('.ant-table-tbody > tr.ant-table-row')].map((tr) => tr.querySelectorAll('td')[1]?.textContent)
    expect(cells()).toEqual(['系统管理员（admin）#1', 'zhangsan#2', '李四#3', '#4', '-'])
  })

  it('筛选值切视图时原样带过去：搜索框里看得见、可清（用户口径：原样带不影响就没问题——这里钉住「不丢、看得见、可清」）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchAuditLogs).mockResolvedValue(emptyPage)
    render(<SecurityLogPage />)
    await waitFor(() => expect(fetchLoginLogs).toHaveBeenCalledTimes(1))
    search('按用户名筛选', 'USER_')
    await waitFor(() => expect(lastLoginArgs()?.username).toBe('USER_'))
    fireEvent.click(screen.getByRole('button', { name: /操\s*作\s*审\s*计/ }))
    await waitFor(() => expect(lastAuditArgs()).toMatchObject({ page: 1, action: 'USER_' }))
    expect(screen.getByPlaceholderText('按动作筛选（如 USER_）'), '带过去的筛选值在搜索框里看得见').toHaveValue('USER_')
    // 清空即回到不带筛选的列表
    fireEvent.change(screen.getByPlaceholderText('按动作筛选（如 USER_）'), { target: { value: '' } })
    pressEnter(screen.getByPlaceholderText('按动作筛选（如 USER_）'))
    await waitFor(() => expect(lastAuditArgs()).toMatchObject({ page: 1 }))
    expect(lastAuditArgs()?.action, '清空后不带筛选（封装层遇到空串不带查询参数）').not.toBeTruthy()
  })
})
