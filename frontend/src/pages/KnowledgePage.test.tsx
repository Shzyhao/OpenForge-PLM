import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { message } from 'antd'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createKnowledge, deleteKnowledge, feedbackKnowledge, fetchKnowledge, fetchReindexStatus, searchKnowledge,
  startReindex, updateKnowledge, uploadKnowledge, type KnowledgeItem, type SearchHit,
} from '../api/knowledge'
import { ApiError } from '../api/client'
import KnowledgePage from './KnowledgePage'

// R14 第五批（v1.28）：知识库页列表/空态
// 2026-12-22：契约层 e2e（e2e/knowledge.e2e.ts 骨架24）首跑前后翻出的四处——反馈后列表不刷新、
// 晚到的检索响应盖掉后一次的结果、连点「有帮助」重复计数、后页新建看不到
// 2026-12-26 批（用户拍板项）：编辑 / 删除 / 上传入口；独立审查处置——删除的在途标记等重拉回来才解、
// 编辑 / 删除后结果区重跑检索、向量是降级建的给警示
vi.mock('../api/knowledge', async (importOriginal) => ({
  // 扩展名与大小上限常量取真实值（页面入口的拦截要和接口同一口径）
  ...await importOriginal<typeof import('../api/knowledge')>(),
  fetchKnowledge: vi.fn(),
  searchKnowledge: vi.fn(),
  createKnowledge: vi.fn(),
  updateKnowledge: vi.fn(),
  deleteKnowledge: vi.fn(),
  uploadKnowledge: vi.fn(),
  feedbackKnowledge: vi.fn(),
  startReindex: vi.fn(),
  fetchReindexStatus: vi.fn(),
}))

configure({ asyncUtilTimeout: 5000 })

const item = (id: number, title: string, usageCount = 0, qualityScore = 60): KnowledgeItem => ({
  id, title, content: '正文', summary: '按压力等级选型', sourceType: 'MANUAL', tags: '设计',
  qualityScore, usageCount, createdAt: '2026-11-01',
})
const ENTRY = item(1, '法兰选型指南')
const pageOf = (rows: KnowledgeItem[], total = rows.length, page = 1) => ({ list: rows, total, page, pageSize: 10 }) as never
const hitOf = (itemId: number, title: string, score = 0.8): SearchHit => ({ itemId, title, summary: '按压力等级选型', score })
const many = Array.from({ length: 10 }, (_, i) => item(50 - i, `首页条目${i}`))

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
  vi.mocked(updateKnowledge).mockReset()
  vi.mocked(deleteKnowledge).mockReset().mockResolvedValue(undefined)
  vi.mocked(uploadKnowledge).mockReset()
  vi.mocked(feedbackKnowledge).mockReset()
  vi.mocked(feedbackKnowledge).mockResolvedValue(undefined)
  vi.mocked(startReindex).mockReset()
  vi.mocked(fetchReindexStatus).mockReset()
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

  // ===== 2026-12-26 批：编辑 / 删除 / 上传入口 =====

  const rowOf = (title: string) => screen.getByText(title).closest('.ant-list-item') as HTMLElement
  const rowReady = async (title: string) => { await screen.findByText(title); return rowOf(title) }
  const saveBtn = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: /^保\s*存$/ })
  const uploadBtn = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: /^上\s*传$/ })
  /** 在上传弹窗里选文件（直接给隐藏的 file input 塞文件，等同用户在系统对话框里选中）。
   *  antd 收文件是异步的（beforeUpload 是 async）：等文件名出现在列表里再返回，否则紧接着的操作看不到它 */
  const chooseFile = async (dialog: HTMLElement, file: File) => {
    fireEvent.change(within(dialog).getByText('选择文件').closest('.ant-upload')!.querySelector('input[type="file"]')!, {
      target: { files: [file] },
    })
    await waitFor(() => expect(within(dialog).getByText(file.name)).toBeInTheDocument())
  }

  it('编辑：弹窗带出原值；保存发标题 / 正文 / 标签（标签留空发 null）；成功后重拉列表；标题 / 正文留白不发请求；接口拒绝时提示原因、弹窗不关', { timeout: 30_000 }, async () => {
    const success = vi.spyOn(message, 'success').mockImplementation((() => (() => {})) as never)
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    vi.mocked(fetchKnowledge)
      .mockResolvedValueOnce(pageOf([ENTRY]))
      .mockResolvedValue(pageOf([item(1, '法兰加工工艺')]))
    vi.mocked(updateKnowledge).mockResolvedValue(item(1, '法兰加工工艺'))
    renderPage()
    fireEvent.click(within(await rowReady('法兰选型指南')).getByText('编辑'))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('编辑知识条目 #1')).toBeInTheDocument()
    const title = within(dialog).getByLabelText('标题') as HTMLInputElement
    const content = within(dialog).getByLabelText('内容') as HTMLTextAreaElement
    const tags = within(dialog).getByLabelText('标签') as HTMLInputElement
    expect(title.value).toBe('法兰选型指南')
    expect(content.value).toBe('正文')
    expect(tags.value).toBe('设计')

    // 留白：表单标红、不发请求
    fireEvent.change(title, { target: { value: '   ' } })
    fireEvent.click(saveBtn(dialog))
    expect(await within(dialog).findByText('请输入标题')).toBeInTheDocument()
    fireEvent.change(title, { target: { value: '法兰加工工艺' } })
    fireEvent.change(content, { target: { value: '' } })
    fireEvent.click(saveBtn(dialog))
    expect(await within(dialog).findByText('请输入内容')).toBeInTheDocument()
    expect(updateKnowledge, '留白不发请求').not.toHaveBeenCalled()

    // 接口拒绝（如条目刚被别人删了）：提示原样、弹窗不关
    fireEvent.change(content, { target: { value: '法兰盘采用 45# 钢锻造' } })
    vi.mocked(updateKnowledge).mockRejectedValueOnce(new ApiError(4001, '知识条目不存在'))
    fireEvent.click(saveBtn(dialog))
    await waitFor(() => expect(error).toHaveBeenCalledWith('知识条目不存在'))
    expect(screen.getByRole('dialog'), '弹窗不关').toBeInTheDocument()
    expect(title.value, '填过的内容还在').toBe('法兰加工工艺')

    // 改标签为空：整体覆盖，标签发 null；成功后重拉列表
    fireEvent.change(tags, { target: { value: '' } })
    fireEvent.click(saveBtn(dialog))
    await waitFor(() => expect(updateKnowledge).toHaveBeenLastCalledWith(1, {
      title: '法兰加工工艺', content: '法兰盘采用 45# 钢锻造', tags: null,
    }))
    await waitFor(() => expect(success).toHaveBeenCalledWith('已更新，向量索引已重建'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(await screen.findByText('法兰加工工艺'), '列表按新标题重拉').toBeInTheDocument()
  })

  it('编辑在途时连点「保存」只提交一次；在途时确定键禁点', { timeout: 30_000 }, async () => {
    vi.mocked(fetchKnowledge).mockResolvedValue(pageOf([ENTRY]))
    renderPage()
    fireEvent.click(within(await rowReady('法兰选型指南')).getByText('编辑'))
    const dialog = await screen.findByRole('dialog')
    const pending = deferred<KnowledgeItem>()
    vi.mocked(updateKnowledge).mockImplementation(() => pending.promise)
    // 在途阶段的断言按按钮本身取：转圈是延迟 300ms 出的，等请求发出时往往已过 300ms，可访问名成了「loading 保 存」
    const save = saveBtn(dialog)
    fireEvent.click(save)
    fireEvent.click(save)
    await waitFor(() => expect(updateKnowledge, '在途时再点不应再发一次').toHaveBeenCalledTimes(1))
    expect((save as HTMLButtonElement).disabled).toBe(true)
    expect(updateKnowledge).toHaveBeenCalledTimes(1)
    await act(async () => { pending.resolve(ENTRY) })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(updateKnowledge).toHaveBeenCalledTimes(1)
  })

  it('删除：取消不调接口；确认后调接口、行消失；删的是后页最后一条时退回上一页；失败时提示原因', { timeout: 30_000 }, async () => {
    const success = vi.spyOn(message, 'success').mockImplementation((() => (() => {})) as never)
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    vi.mocked(fetchKnowledge).mockResolvedValueOnce(pageOf([ENTRY])).mockResolvedValue(pageOf([]))
    renderPage()
    fireEvent.click(within(await rowReady('法兰选型指南')).getByText('删除'))
    expect(await screen.findByText('删除该条知识？')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /取\s*消$/ }))
    expect(deleteKnowledge).not.toHaveBeenCalled()
    expect(screen.getByText('法兰选型指南')).toBeInTheDocument()

    vi.mocked(deleteKnowledge).mockRejectedValueOnce(new ApiError(5000, '删除失败'))
    fireEvent.click(within(rowOf('法兰选型指南')).getByText('删除'))
    fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }))
    await waitFor(() => expect(error).toHaveBeenCalledWith('删除失败'))
    expect(screen.getByText('法兰选型指南')).toBeInTheDocument()

    fireEvent.click(within(rowOf('法兰选型指南')).getByText('删除'))
    fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }))
    await waitFor(() => expect(deleteKnowledge).toHaveBeenCalledTimes(2))
    expect(deleteKnowledge).toHaveBeenLastCalledWith(1)
    await waitFor(() => expect(success).toHaveBeenCalledWith('已删除：法兰选型指南（可在回收站恢复）'))
    await waitFor(() => expect(screen.queryByText('法兰选型指南')).not.toBeInTheDocument())

    // 第 2 页只剩一条：删掉后回到第 1 页（否则停在一个空页上）
    cleanup()
    vi.mocked(fetchKnowledge).mockReset().mockImplementation(({ page = 1 } = {}) =>
      Promise.resolve(page === 1 ? pageOf(many, 11, 1) : pageOf([item(5, '末页条目')], 11, 2)))
    renderPage()
    await screen.findByText('首页条目0')
    fireEvent.click(screen.getByTitle('2'))   // antd 分页项的 title 是页码
    await screen.findByText('末页条目')
    fireEvent.click(within(rowOf('末页条目')).getByText('删除'))
    fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }))
    await waitFor(() => expect(deleteKnowledge).toHaveBeenLastCalledWith(5))
    await waitFor(() => expect(fetchKnowledge, '删掉后页最后一条回到第 1 页').toHaveBeenLastCalledWith({ page: 1, pageSize: 10 }))
    expect(await screen.findByText('首页条目0')).toBeInTheDocument()
  })

  it('上传：不选文件、空文件、超限、非文本扩展名都在入口拦下不发请求；合法文件经 multipart 上传（标题 / 标签带上），成功后重拉列表', { timeout: 30_000 }, async () => {
    const success = vi.spyOn(message, 'success').mockImplementation((() => (() => {})) as never)
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    vi.mocked(fetchKnowledge)
      .mockResolvedValueOnce(pageOf([ENTRY]))
      .mockResolvedValue(pageOf([item(2, '自定义标题'), ENTRY]))
    vi.mocked(uploadKnowledge).mockResolvedValue(item(2, '自定义标题'))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /上传文本/ }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('txt / md / markdown / csv / json / log')

    fireEvent.click(uploadBtn(dialog))
    await waitFor(() => expect(error).toHaveBeenCalledWith('请先选择文件'))

    await chooseFile(dialog, new File(['%PDF-1.7'], '图纸.pdf', { type: 'application/pdf' }))
    fireEvent.click(uploadBtn(dialog))
    await waitFor(() => expect(error).toHaveBeenCalledWith('只支持文本文件（txt / md / markdown / csv / json / log），收到：pdf'))

    await chooseFile(dialog, new File([], '空文件.txt'))
    fireEvent.click(uploadBtn(dialog))
    await waitFor(() => expect(error).toHaveBeenCalledWith('上传文件为空'))

    await chooseFile(dialog, new File([new Uint8Array(1024 * 1024 + 1)], '太大.txt'))
    fireEvent.click(uploadBtn(dialog))
    await waitFor(() => expect(error).toHaveBeenCalledWith('文件超过上限 1024 KB'))
    expect(uploadKnowledge, '入口拦下的都不发请求').not.toHaveBeenCalled()

    await chooseFile(dialog, new File(['叶轮装配前先去毛刺'], '装配要点.md'))
    await waitFor(() => expect(within(dialog).getByPlaceholderText('留空则用「装配要点」')).toBeInTheDocument())
    fireEvent.change(within(dialog).getByPlaceholderText('留空则用「装配要点」'), { target: { value: '自定义标题' } })
    fireEvent.change(within(dialog).getByPlaceholderText(/逗号分隔，如：装配/), { target: { value: '装配,扭矩' } })
    fireEvent.click(uploadBtn(dialog))
    await waitFor(() => expect(uploadKnowledge).toHaveBeenCalledTimes(1))
    const [file, title, tags] = vi.mocked(uploadKnowledge).mock.calls[0]
    expect(file.name).toBe('装配要点.md')
    expect(file.size).toBeGreaterThan(0)
    expect([title, tags]).toEqual(['自定义标题', '装配,扭矩'])
    await waitFor(() => expect(success).toHaveBeenCalledWith('已上传并建立向量索引：自定义标题'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(await screen.findByText('自定义标题')).toBeInTheDocument()
  })

  it('没有管理权限：编辑 / 删除 / 上传入口不可用', { timeout: 30_000 }, async () => {
    vi.mocked(fetchKnowledge).mockResolvedValue(pageOf([ENTRY]))
    render(<PermContext.Provider value={{ ...permOf(), hasPerm: () => false }}><KnowledgePage /></PermContext.Provider>)
    await screen.findByText('法兰选型指南')
    expect(screen.getByRole('button', { name: /上传文本/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /重建索引/ })).toBeDisabled()
    for (const label of ['编辑', '删除']) {
      const entry = within(rowOf('法兰选型指南')).getByText(label)
      expect(entry, `${label} 置灰`).toHaveStyle({ pointerEvents: 'none' })
      fireEvent.click(entry)
    }
    expect(updateKnowledge).not.toHaveBeenCalled()
    expect(deleteKnowledge).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // ===== 2026-12-26 独立审查处置 =====

  /** 条目列表里某一行的「编辑」入口所在行（结果区里可能出现同名标题，按「带编辑入口的那一行」认） */
  const entryRowOf = (title: string) => [...screen.getAllByText(title)]
    .map((el) => el.closest<HTMLElement>('.ant-list-item'))
    .find((row) => row && within(row).queryByText('编辑')) as HTMLElement
  const quiet = () => ({
    success: vi.spyOn(message, 'success').mockImplementation((() => (() => {})) as never),
    error: vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never),
    warning: vi.spyOn(message, 'warning').mockImplementation((() => (() => {})) as never),
  })
  const searchWords = () => vi.mocked(searchKnowledge).mock.calls.map((c) => c[0])

  it('编辑：关掉再打开另一条，带出的是这一条的值（此前表单仓库留着上一条的值——标题是乙的、字段全是甲的，一保存就写错条目）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchKnowledge).mockResolvedValue(pageOf([ENTRY, item(2, '齿轮润滑要点')]))
    renderPage()
    fireEvent.click(within(await rowReady('法兰选型指南')).getByText('编辑'))
    const dialogA = await screen.findByRole('dialog')
    expect((within(dialogA).getByLabelText('标题') as HTMLInputElement).value).toBe('法兰选型指南')
    fireEvent.click(within(dialogA).getByRole('button', { name: /^取\s*消$/ }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(within(await rowReady('齿轮润滑要点')).getByText('编辑'))
    const dialogB = await screen.findByRole('dialog')
    expect(within(dialogB).getByText('编辑知识条目 #2')).toBeInTheDocument()
    expect((within(dialogB).getByLabelText('标题') as HTMLInputElement).value).toBe('齿轮润滑要点')
    expect((within(dialogB).getByLabelText('内容') as HTMLTextAreaElement).value).toBe('正文')
    expect(updateKnowledge).not.toHaveBeenCalled()
  })

  it('编辑 / 删除后：结果区显示着的话重跑检索（此前结果里还是改之前的标题与摘要、已删的条目还列着）', { timeout: 30_000 }, async () => {
    quiet()
    vi.mocked(fetchKnowledge)
      .mockResolvedValueOnce(pageOf([ENTRY]))
      .mockResolvedValue(pageOf([item(1, '法兰加工工艺')]))
    vi.mocked(updateKnowledge).mockResolvedValue(item(1, '法兰加工工艺'))
    const view = renderPage()
    searchBy(view, '法兰')
    await screen.findByText('语义检索结果')
    expect(searchWords()).toEqual(['法兰'])

    fireEvent.click(within(entryRowOf('法兰选型指南')).getByText('编辑'))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('标题'), { target: { value: '法兰加工工艺' } })
    fireEvent.click(saveBtn(dialog))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(searchWords(), '编辑之后按当前的词重跑检索').toEqual(['法兰', '法兰']))

    fireEvent.click(within(entryRowOf('法兰加工工艺')).getByText('删除'))
    fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }))
    await waitFor(() => expect(searchWords(), '删除之后同样重跑').toEqual(['法兰', '法兰', '法兰']))
  })

  it('删除在途（列表还没重拉回来）：气泡不关、确定键转圈、再点不发第二次；重拉回来气泡才关', { timeout: 30_000 }, async () => {
    quiet()
    const reload = deferred<never>()
    vi.mocked(fetchKnowledge)
      .mockResolvedValueOnce(pageOf([ENTRY]))       // 首次加载
      .mockImplementation(() => reload.promise)     // 删除后的重拉：扣住
    renderPage()
    fireEvent.click(within(await rowReady('法兰选型指南')).getByText('删除'))
    const ok = await screen.findByRole('button', { name: /^删\s*除$/ })
    fireEvent.click(ok)
    await waitFor(() => expect(deleteKnowledge).toHaveBeenCalledTimes(1))
    // onConfirm 返回的是 Promise：antd 的 Popconfirm 自带「确定键转圈、落定才关气泡、期间再点不触发」——
    // 此前在途标记没等重拉就解了；现在与项目页同口径，等重拉回来（Promise 落定）气泡才关
    await waitFor(() => expect(ok.className, '在途时确定键在加载态').toMatch(/ant-btn-loading/))
    expect(screen.getByText('删除该条知识？'), '重拉回来之前气泡不关').toBeInTheDocument()
    fireEvent.click(ok)
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(deleteKnowledge, '在途时再点确定不发第二次').toHaveBeenCalledTimes(1)

    await act(async () => { reload.resolve(pageOf([]) as never) })
    await waitFor(() => expect(screen.queryByText('法兰选型指南')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.queryByText('删除该条知识？')).not.toBeInTheDocument())
  })

  it('向量是降级建的（响应带 embeddingDegraded）：上传 / 编辑 / 新建都给警示，不再提示「已建立向量索引」', { timeout: 30_000 }, async () => {
    const { success, warning } = quiet()
    vi.mocked(fetchKnowledge).mockResolvedValue(pageOf([ENTRY]))
    vi.mocked(uploadKnowledge).mockResolvedValue({ ...item(2, '长文本'), embeddingDegraded: true })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /上传文本/ }))
    const dialog = await screen.findByRole('dialog')
    await chooseFile(dialog, new File(['很长的正文'], '长文本.md'))
    fireEvent.click(uploadBtn(dialog))
    await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining('已上传：长文本')))
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('语义检索可能命不中这条'))

    vi.mocked(updateKnowledge).mockResolvedValue({ ...item(1, '法兰选型指南'), embeddingDegraded: true })
    fireEvent.click(within(await rowReady('法兰选型指南')).getByText('编辑'))
    const edit = await screen.findByRole('dialog')
    fireEvent.change(within(edit).getByLabelText('标题'), { target: { value: '改过的标题' } })
    fireEvent.click(saveBtn(edit))
    await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining('已更新。')))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    vi.mocked(createKnowledge).mockResolvedValue({ ...item(3, '新建的条目'), embeddingDegraded: true })
    fireEvent.click(screen.getByRole('button', { name: /新增知识/ }))
    fireEvent.change(await screen.findByPlaceholderText('如：密封件选型规范'), { target: { value: '新建的条目' } })
    fireEvent.change(screen.getByPlaceholderText(/知识正文/), { target: { value: '新建条目的正文' } })
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining('已入库。')))
    expect(success).not.toHaveBeenCalledWith('已入库并建立向量索引')
    expect(vi.mocked(success).mock.calls.some((c) => String(c[0]).includes('向量索引'))).toBe(false)
  })

  it('正文超出分片上限（响应带 embeddingTruncated 与两个片数）：上传 / 编辑 / 新建都给警示、说清只覆盖了前多少片，不提示「已建立向量索引」', { timeout: 30_000 }, async () => {
    const { success, warning } = quiet()
    const truncated = { embeddingTruncated: true, embeddingIndexedChunks: 32, embeddingTotalChunks: 430 }
    vi.mocked(fetchKnowledge).mockResolvedValue(pageOf([ENTRY]))
    vi.mocked(uploadKnowledge).mockResolvedValue({ ...item(2, '长文档'), ...truncated })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /上传文本/ }))
    const dialog = await screen.findByRole('dialog')
    await chooseFile(dialog, new File(['很长的正文'], '长文档.md'))
    fireEvent.click(uploadBtn(dialog))
    await waitFor(() => expect(warning).toHaveBeenCalledWith(
      '已上传：长文档。正文较长：语义索引只建了前 32 片（共 430 片），后面的内容语义检索可能命不中'))

    vi.mocked(updateKnowledge).mockResolvedValue({ ...item(1, '法兰选型指南'), ...truncated })
    fireEvent.click(within(await rowReady('法兰选型指南')).getByText('编辑'))
    const edit = await screen.findByRole('dialog')
    fireEvent.change(within(edit).getByLabelText('标题'), { target: { value: '改过的标题' } })
    fireEvent.click(saveBtn(edit))
    await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining('已更新。正文较长：语义索引只建了前 32 片')))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    vi.mocked(createKnowledge).mockResolvedValue({ ...item(3, '新建的条目'), ...truncated })
    fireEvent.click(screen.getByRole('button', { name: /新增知识/ }))
    fireEvent.change(await screen.findByPlaceholderText('如：密封件选型规范'), { target: { value: '新建的条目' } })
    fireEvent.change(screen.getByPlaceholderText(/知识正文/), { target: { value: '新建条目的正文' } })
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining('已入库。正文较长：语义索引只建了前 32 片')))
    expect(vi.mocked(success).mock.calls.some((c) => String(c[0]).includes('向量索引'))).toBe(false)
  })

  it('降级与截断同时出现（长正文、模型又调不通）：警示里两句都说（此前只说降级、截断那半被吞——独立审查）', { timeout: 30_000 }, async () => {
    const { warning } = quiet()
    vi.mocked(fetchKnowledge).mockResolvedValue(pageOf([ENTRY]))
    vi.mocked(createKnowledge).mockResolvedValue({
      ...item(3, '又长又降级'), embeddingDegraded: true, embeddingTruncated: true, embeddingIndexedChunks: 32, embeddingTotalChunks: 430 })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /新增知识/ }))
    fireEvent.change(await screen.findByPlaceholderText('如：密封件选型规范'), { target: { value: '又长又降级' } })
    fireEvent.change(screen.getByPlaceholderText(/知识正文/), { target: { value: '很长很长的正文' } })
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    await waitFor(() => expect(warning).toHaveBeenCalledWith(
      '已入库。向量索引是降级建的（模型调用失败），语义检索可能命不中这条；正文较长：语义索引只建了前 32 片（共 430 片），后面的内容语义检索可能命不中'))
  })

  it('重建索引：取消不调接口；确认后开始、在途禁点，轮询到完成后提示条数（2026-12-27 晚批）', { timeout: 30_000 }, async () => {
    const { success } = quiet()
    vi.mocked(fetchKnowledge).mockResolvedValue(pageOf([ENTRY]))
    vi.mocked(startReindex).mockResolvedValue({ running: true, total: 12, processed: 0, rebuilt: 0, degraded: 0, truncated: 0, failed: 0 })
    vi.mocked(fetchReindexStatus).mockResolvedValue({ running: false, total: 12, processed: 12, rebuilt: 12, degraded: 0, truncated: 0, failed: 0 })
    renderPage()
    const btn = await screen.findByRole('button', { name: /重建索引/ })
    fireEvent.click(btn)
    expect(await screen.findByText('重建全部索引？')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /取\s*消$/ }))
    expect(startReindex).not.toHaveBeenCalled()
    fireEvent.click(btn)
    fireEvent.click(await screen.findByRole('button', { name: /^重\s*建$/ }))
    await waitFor(() => expect(startReindex).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(btn).toBeDisabled())
    await waitFor(() => expect(fetchReindexStatus).toHaveBeenCalledTimes(1), { timeout: 4000 })
    await waitFor(() => expect(success).toHaveBeenCalledWith('索引已重建：共 12 条'))
    await waitFor(() => expect(btn).not.toBeDisabled())
  })

  it('重建索引：有截断 / 降级 / 失败时警示里说分明细；接口失败时提示原因（2026-12-27 晚批）', { timeout: 30_000 }, async () => {
    const { warning, error } = quiet()
    vi.mocked(fetchKnowledge).mockResolvedValue(pageOf([ENTRY]))
    vi.mocked(startReindex).mockResolvedValue({ running: true, total: 12, processed: 0, rebuilt: 0, degraded: 0, truncated: 0, failed: 0 })
    vi.mocked(fetchReindexStatus).mockResolvedValueOnce({ running: false, total: 12, processed: 11, rebuilt: 11, degraded: 2, truncated: 3, failed: 1 })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /重建索引/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^重\s*建$/ }))
    await waitFor(() => expect(warning).toHaveBeenCalledWith(
      '索引重建完成：共 12 条，重建 11 条（3 条正文截断；2 条向量降级（模型调用失败，退回词袋）；1 条失败）'), { timeout: 4000 })
    await waitFor(() => expect(screen.getByRole('button', { name: /重建索引/ })).not.toBeDisabled())

    vi.mocked(startReindex).mockRejectedValueOnce(new ApiError(5000, '重建索引失败'))
    fireEvent.click(screen.getByRole('button', { name: /重建索引/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^重\s*建$/ }))
    await waitFor(() => expect(error).toHaveBeenCalledWith('重建索引失败'))
  })

  it('新建：标题超过 255 个字符在表单拦下、不发请求、不弹错误提示（与编辑同口径；接口按列宽拒绝，此前表单没有这道拦；校验的拒绝此前也没接住）', { timeout: 30_000 }, async () => {
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    vi.mocked(fetchKnowledge).mockResolvedValue(pageOf([]))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /新增知识/ }))
    fireEvent.change(await screen.findByPlaceholderText('如：密封件选型规范'), { target: { value: '长'.repeat(256) } })
    fireEvent.change(screen.getByPlaceholderText(/知识正文/), { target: { value: '新建条目的正文' } })
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    expect(await screen.findByText('标题不超过 255 个字符')).toBeInTheDocument()
    // 校验不过时表单自己标红：拒绝在处理函数里接住，不落到「创建失败」的提示上
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(error, '校验不过不弹错误提示').not.toHaveBeenCalled()
    expect(createKnowledge).not.toHaveBeenCalled()
  })
})
