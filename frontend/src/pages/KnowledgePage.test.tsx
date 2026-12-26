import { act, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { message } from 'antd'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createKnowledge, feedbackKnowledge, fetchKnowledge, searchKnowledge,
  type KnowledgeItem, type SearchHit,
} from '../api/knowledge'
import KnowledgePage from './KnowledgePage'

// R14 第五批（v1.28）：知识库页列表/空态
// 2026-12-22：契约层 e2e（e2e/knowledge.e2e.ts 骨架24）首跑前后翻出的四处——反馈后列表不刷新、
// 晚到的检索响应盖掉后一次的结果、连点「有帮助」重复计数、后页新建看不到
vi.mock('../api/knowledge', () => ({
  fetchKnowledge: vi.fn(),
  searchKnowledge: vi.fn(),
  createKnowledge: vi.fn(),
  feedbackKnowledge: vi.fn(),
}))

configure({ asyncUtilTimeout: 5000 })

const item = (id: number, title: string, usageCount = 0, qualityScore = 60): KnowledgeItem => ({
  id, title, content: '正文', summary: '按压力等级选型', sourceType: 'MANUAL', tags: '设计',
  qualityScore, usageCount, createdAt: '2026-11-01',
})
const ENTRY = item(1, '法兰选型指南')
const pageOf = (rows: KnowledgeItem[], total = rows.length, page = 1) => ({ list: rows, total, page, pageSize: 10 }) as never
const hitOf = (itemId: number, title: string, score = 0.8): SearchHit => ({ itemId, title, summary: '按压力等级选型', score })

/** 手动落定的 Promise：造「先发的请求晚到」的时序。 */
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
  // clearAllMocks 不还原 mockResolvedValue 留下的实现：每条用例自己声明前置状态（这里先摆回缺省）
  vi.mocked(fetchKnowledge).mockResolvedValue(pageOf([]))
  vi.mocked(searchKnowledge).mockResolvedValue([])
  vi.mocked(createKnowledge).mockReset()
  vi.mocked(feedbackKnowledge).mockReset()
  vi.mocked(feedbackKnowledge).mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  message.destroy()   // antd message 挂在 document.body 上，自动卸载清不掉，会带到下一条用例
})

// 写按钮权限门控（2026-11-28 审查批二残留）依赖 PermContext——测试注入全权限上下文保持原断言
function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

const renderPage = () => render(<PermContext.Provider value={permOf()}><KnowledgePage /></PermContext.Provider>)

/** 输入检索词回车（页面的检索由输入框的回车与「搜索」按钮触发）。
 *  rc-input 给回车上了锁：keydown 之后要到 keyup 才解锁——连按两次回车要各自带 keyup，否则第二次被当成按住不放而不触发。 */
function searchBy(page: ReturnType<typeof render>, q: string) {
  const box = page.getByPlaceholderText(/语义搜索/)
  fireEvent.change(box, { target: { value: q } })
  fireEvent.keyDown(box, { key: 'Enter', code: 'Enter', keyCode: 13 })
  fireEvent.keyUp(box, { key: 'Enter', code: 'Enter', keyCode: 13 })
}

describe('KnowledgePage', () => {
  it('列表渲染知识条目标题与摘要', async () => {
    const { fetchKnowledge } = await import('../api/knowledge')
    vi.mocked(fetchKnowledge).mockResolvedValueOnce({
      list: [
        { id: 1, title: '法兰选型指南', content: '正文', summary: '按压力等级选型', sourceType: 'MANUAL', tags: '设计', qualityScore: 80, usageCount: 3, createdAt: '2026-11-01' },
      ] as never,
      total: 1, page: 1, pageSize: 10,
    })
    render(<PermContext.Provider value={permOf()}><KnowledgePage /></PermContext.Provider>)
    expect(await screen.findByText('法兰选型指南')).toBeInTheDocument()
    expect(fetchKnowledge).toHaveBeenCalled()
  })

  it('空列表展示空态', async () => {
    render(<PermContext.Provider value={permOf()}><KnowledgePage /></PermContext.Provider>)
    expect(await screen.findAllByText(/暂无|No data/)).not.toHaveLength(0)
  })

  // ===== 2026-12-22：契约层 e2e 骨架24 首跑前后翻出 =====

  it('反馈之后重拉列表：引用数跟着变（此前停在旧值，要点刷新才变）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchKnowledge)
      .mockResolvedValueOnce(pageOf([ENTRY]))                                   // 反馈前：0 引用
      .mockResolvedValue(pageOf([item(1, '法兰选型指南', 1, 62)]))               // 反馈后：1 引用
    vi.mocked(searchKnowledge).mockResolvedValue([hitOf(1, '法兰选型指南')])
    const view = renderPage()
    expect(await screen.findByText('引用 0 次')).toBeInTheDocument()
    searchBy(view, '法兰')
    fireEvent.click(await screen.findByText('有帮助'))
    expect(await screen.findByText('引用 1 次'), '反馈之后列表里的引用数应跟着变').toBeInTheDocument()
    expect(feedbackKnowledge).toHaveBeenCalledWith(1, 'ADOPT', '法兰')
  })

  it('先发的检索响应晚到，不盖掉后一次的结果（按钮转圈时输入框里回车仍能再发一次）', { timeout: 30_000 }, async () => {
    const first = deferred<SearchHit[]>()
    const second = deferred<SearchHit[]>()
    vi.mocked(searchKnowledge).mockImplementation((q) => (q === '甲词' ? first : second).promise)
    const view = renderPage()
    searchBy(view, '甲词')
    searchBy(view, '乙词')
    expect(vi.mocked(searchKnowledge).mock.calls.map((c) => c[0]), '按钮转圈时回车仍发出第二次检索').toEqual(['甲词', '乙词'])
    await act(async () => { second.resolve([hitOf(2, '乙的结果', 0.5)]) })
    expect(await screen.findByText('乙的结果')).toBeInTheDocument()
    await act(async () => { first.resolve([hitOf(1, '甲的结果', 0.9)]) })   // 甲词的响应这时候才到
    expect(screen.getByText('乙的结果')).toBeInTheDocument()
    expect(screen.queryByText('甲的结果'), '晚到的甲词结果不能盖掉乙词的').not.toBeInTheDocument()
  })

  it('连点「有帮助」只提交一次（反馈不幂等：每次 +1 引用）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchKnowledge).mockResolvedValue(pageOf([ENTRY]))
    vi.mocked(searchKnowledge).mockResolvedValue([hitOf(1, '法兰选型指南')])
    const pending = deferred<void>()
    vi.mocked(feedbackKnowledge).mockImplementation(() => pending.promise)
    const view = renderPage()
    searchBy(view, '法兰')
    const adopt = await screen.findByText('有帮助')
    fireEvent.click(adopt)
    fireEvent.click(adopt)   // 第一次还没回来
    expect(feedbackKnowledge, '在途时再点不应再提交一次').toHaveBeenCalledTimes(1)
    await act(async () => { pending.resolve() })
  })

  it('停在后页时新建：成功后回到第 1 页（新条目按 id 倒序排在第 1 页，此前留在原页看不到它）', { timeout: 30_000 }, async () => {
    const many = Array.from({ length: 11 }, (_, i) => item(100 - i, `条目${i}`))   // 第 1 页 10 条，第 2 页 1 条
    vi.mocked(fetchKnowledge).mockImplementation(({ page = 1 } = {}) =>
      Promise.resolve(pageOf(page === 1 ? many.slice(0, 10) : many.slice(10), 11, page)))
    renderPage()
    await screen.findByText('条目9')
    fireEvent.click(screen.getByTitle('2'))   // antd 分页项的 title 是页码
    await waitFor(() => expect(fetchKnowledge).toHaveBeenLastCalledWith({ page: 2, pageSize: 10 }))
    expect(await screen.findByText('条目10')).toBeInTheDocument()
    vi.mocked(createKnowledge).mockResolvedValueOnce(item(101, '新建的条目'))
    fireEvent.click(screen.getByRole('button', { name: /新增知识/ }))
    fireEvent.change(await screen.findByPlaceholderText('如：密封件选型规范'), { target: { value: '新建的条目' } })
    fireEvent.change(screen.getByPlaceholderText(/知识正文/), { target: { value: '新建条目的正文' } })
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))   // 单测无中文 locale：Modal 默认按钮是 OK
    await waitFor(() => expect(createKnowledge).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(fetchKnowledge).toHaveBeenLastCalledWith({ page: 1, pageSize: 10 }))
  })
})
