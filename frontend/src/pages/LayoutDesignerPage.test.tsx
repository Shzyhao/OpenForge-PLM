import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { message } from 'antd'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LayoutDesignerPage from './LayoutDesignerPage'
import { fetchLayout, fetchMetaObject, fetchMetaObjects, resetLayout, saveLayout } from '../api/metadata'
import type { LayoutData, MetaObjectDetail, MetaObjectSummary } from '../api/metadata'

// R14 第五批（v1.28）：布局设计器页——对象选择与布局加载
// 2026-12-26（e2e 骨架27 首跑前后翻出）：加载序号守卫（切对象 / 切页签时先发的响应晚到不盖掉后一次的）、加载态与保存禁点、
// 加载失败不留上一份可编辑内容、保存的响应回来时已切走不改当前页签、首行 / 末行的空移键禁用
// 2026-12-26 批（用户拍板项）：下拉只列已发布对象、未保存修改切对象 / 切页签先确认、「恢复默认」入口
vi.mock('../api/metadata', () => ({
  fetchMetaObjects: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 50 })),
  fetchMetaObject: vi.fn(),
  fetchLayout: vi.fn(),
  saveLayout: vi.fn(),
  resetLayout: vi.fn(),
}))

// 全量并发下默认的 1 秒等待不够；等待上限与用例超时成对放宽（重用例 30 秒）
configure({ asyncUtilTimeout: 10_000 })

const summaryOf = (id: number, objectKey: string, displayName: string, fieldCount: number): MetaObjectSummary =>
  ({ id, objectKey, displayName, tableName: `dyn_${objectKey}`, status: 'PUBLISHED', version: 1, fieldCount, createdAt: '2026-12-26T08:00:00' })
const detailOf = (id: number, objectKey: string, displayName: string, fields: [string, string][]): MetaObjectDetail => ({
  id, objectKey, displayName, tableName: `dyn_${objectKey}`, status: 'PUBLISHED', version: 1, createdAt: '2026-12-26T08:00:00',
  fields: fields.map(([fieldKey, name], i) => ({ id: id * 10 + i, fieldKey, displayName: name, fieldType: 'STRING', required: false, maxLength: null, refObject: null, refField: null, sortOrder: i })),
})
const layoutOf = (objectId: number, layoutType: 'FORM' | 'LIST', fields: LayoutData['fields'], customized = false): LayoutData =>
  ({ objectId, layoutType, customized, fields })

/** 对象甲：name / price / date 三个字段 */
const A = summaryOf(1, 'a', '甲对象', 3)
const A_DETAIL = detailOf(1, 'a', '甲对象', [['name', '名称'], ['price', '价格'], ['date', '日期']])
const A_LIST = layoutOf(1, 'LIST', [{ fieldKey: 'name', visible: true }, { fieldKey: 'price', visible: true }, { fieldKey: 'date', visible: true }])
/** 对象乙：code / qty */
const B = summaryOf(2, 'b', '乙对象', 2)
const B_DETAIL = detailOf(2, 'b', '乙对象', [['code', '编码'], ['qty', '数量']])
const B_LIST = layoutOf(2, 'LIST', [{ fieldKey: 'code', visible: true }, { fieldKey: 'qty', visible: true }])
/** 甲的表单布局（已定制）：price 排前、跨 2 列、带标签；date 隐藏 */
const A_FORM = layoutOf(1, 'FORM', [
  { fieldKey: 'price', visible: true, label: '单价', colSpan: 2 },
  { fieldKey: 'name', visible: true, colSpan: 1 },
  { fieldKey: 'date', visible: false, colSpan: 1 },
], true)

/** 手里握着 resolve 的 Promise：把某一次请求的响应扣住，等后面的请求先回来再放行 */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

function renderPage() {
  return render(<PermContext.Provider value={permOf()}><LayoutDesignerPage /></PermContext.Provider>)
}

const rowsNow = () => [...document.querySelectorAll('.ant-table-tbody > tr.ant-table-row')] as HTMLElement[]
const keysNow = () => rowsNow().map((r) => r.querySelector('td:first-child code')?.textContent)
const tagTexts = () => [...document.querySelectorAll('.ant-card .ant-tag')].map((e) => e.textContent)
/** 各行的「自定义标签」输入框当前值 */
const labelValues = () => rowsNow().map((r) => (r.querySelectorAll('td')[2].querySelector('input') as HTMLInputElement).value)
/** 页头的键与页签按文字取：jsdom 里按角色名取要给页面上每个按钮算一遍可访问名（一次上百毫秒到 1 秒），
 *  放进 waitFor 的轮询里会把用例拖过超时（CI 上红过）——轮询本身占着事件循环，页面的更新也跟着慢；按文字取只做文本匹配 */
const btnByText = (re: RegExp): HTMLButtonElement => screen.getByText(re).closest('button') as HTMLButtonElement
const saveBtn = () => btnByText(/^保\s*存\s*布\s*局$/)
const resetBtn = () => btnByText(/^恢\s*复\s*默\s*认$/)
/** 页签（文字是「列表布局（列序/可见/列宽）」「表单布局（字段序/可见/标签/跨列）」）：在带 tab 角色的元素里按文字认 */
const tabOf = (name: '列表布局' | '表单布局') =>
  [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent?.includes(name)) as HTMLElement
/** 气泡（Popconfirm）里的键：只在还没隐藏的那个气泡里按角色名找——关掉的气泡 DOM 还在（带 ant-popover-hidden），全文按文字找会撞上它 */
const popBtn = async (re: RegExp): Promise<HTMLButtonElement> => {
  const pop = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('.ant-popover:not(.ant-popover-hidden)')
    if (!el) throw new Error('气泡还没出来')
    return el
  })
  return within(pop).getByRole('button', { name: re }) as HTMLButtonElement
}
/** 在对象下拉里选一项（选项文字 = 显示名（对象键）） */
const pickObject = async (label: string) => {
  fireEvent.mouseDown(document.querySelector('.ant-select-selector')!)
  fireEvent.click(await screen.findByText(label))
}
const tabClick = (name: '列表布局' | '表单布局') => fireEvent.click(tabOf(name))
/** 有未保存修改时切走的确认框：等到它出来，点「放弃并切换」 */
const discardAndSwitch = async () => {
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '放弃并切换' }))
}

beforeEach(() => {
  // clearAllMocks 不还原 mockResolvedValue 之外的持久实现：每条用例自己摆回缺省
  vi.mocked(fetchMetaObjects).mockReset().mockResolvedValue({ items: [A], total: 1, page: 1, pageSize: 50 })
  vi.mocked(fetchMetaObject).mockReset().mockResolvedValue(A_DETAIL)
  vi.mocked(fetchLayout).mockReset().mockResolvedValue(A_LIST)
  vi.mocked(saveLayout).mockReset().mockResolvedValue(layoutOf(1, 'LIST', A_LIST.fields, true))
  vi.mocked(resetLayout).mockReset().mockResolvedValue(layoutOf(1, 'LIST', A_LIST.fields, false))
})

afterEach(async () => {
  await act(async () => { message.destroy() })
})

describe('LayoutDesignerPage', () => {
  it('无对象时空态（不拉布局）', async () => {
    vi.mocked(fetchMetaObjects).mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50 })
    renderPage()
    await waitFor(() => expect(fetchMetaObjects).toHaveBeenCalled())
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(fetchLayout).not.toHaveBeenCalled()
  })

  it('有对象时自动选中并加载布局', async () => {
    renderPage()
    await waitFor(() => expect(fetchLayout).toHaveBeenCalledWith(1, 'LIST'))
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    expect(document.querySelector('.ant-select-selection-item')?.textContent, '自动选中对象列表的第一个').toBe('甲对象（a）')
    expect(document.querySelector('.ant-card-body > .ant-typography')?.textContent).toContain('甲对象 · dyn_a')
  })

  it('上移换序并标「未保存」；保存请求体按新顺序、只带填过的属性', { timeout: 30_000 }, async () => {
    renderPage()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    expect(tagTexts(), '刚加载出来是干净的').toEqual(['默认布局'])
    expect(saveBtn()).toBeDisabled()
    // 第三行（date）上移一位
    fireEvent.click(rowsNow()[2].querySelectorAll('td:first-child button')[0])
    expect(keysNow()).toEqual(['name', 'date', 'price'])
    expect(tagTexts()).toEqual(['默认布局', '未保存'])
    await waitFor(() => expect(saveBtn()).toBeEnabled())
    fireEvent.click(saveBtn())
    await waitFor(() => expect(saveLayout).toHaveBeenCalledTimes(1))
    expect(vi.mocked(saveLayout).mock.calls[0]).toEqual([1, 'LIST', [
      { fieldKey: 'name', visible: true }, { fieldKey: 'date', visible: true }, { fieldKey: 'price', visible: true },
    ]])
    await waitFor(() => expect(tagTexts(), '保存之后按响应里的定制标记显示、未保存消失').toEqual(['已定制']))
    expect(saveBtn()).toBeDisabled()
  })

  it('首行 / 末行的上移 / 下移禁用：顺序没变就不算修改', { timeout: 30_000 }, async () => {
    renderPage()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    const arrows = () => rowsNow().map((r) => [...r.querySelectorAll('td:first-child button')].map((b) => (b as HTMLButtonElement).disabled))
    expect(arrows()).toEqual([[true, false], [false, false], [false, true]])
    // 此前：首行点「上移」顺序不变，布局却被标成未保存、保存键变可点
    fireEvent.click(rowsNow()[0].querySelectorAll('td:first-child button')[0])
    fireEvent.click(rowsNow()[2].querySelectorAll('td:first-child button')[1])
    expect(keysNow()).toEqual(['name', 'price', 'date'])
    expect(tagTexts()).toEqual(['默认布局'])
    expect(saveBtn()).toBeDisabled()
  })

  it('加载期间表格在加载态、保存不可点；加载完成后恢复', { timeout: 30_000 }, async () => {
    const form = deferred<LayoutData>()
    vi.mocked(fetchLayout).mockImplementation((_id, type) => (type === 'LIST' ? Promise.resolve(A_LIST) : form.promise))
    const { container } = renderPage()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    // 先改出未保存，再切到表单页签（响应被扣住）：表里还是列表布局的字段，但罩住了、保存不可点
    fireEvent.change(rowsNow()[0].querySelectorAll('td')[2].querySelector('input')!, { target: { value: '设备名称' } })
    await waitFor(() => expect(saveBtn()).toBeEnabled())
    tabClick('表单布局')
    await discardAndSwitch()
    await waitFor(() => expect(fetchLayout).toHaveBeenCalledWith(1, 'FORM'))
    await waitFor(() => expect(container.querySelector('.ant-spin-spinning'), '加载期间表格在加载态').not.toBeNull())
    expect(saveBtn(), '加载期间保存不可点').toBeDisabled()
    await act(async () => { form.resolve(layoutOf(1, 'FORM', A_FORM.fields)) })
    await waitFor(() => expect(container.querySelector('.ant-spin-spinning')).toBeNull())
    expect(keysNow()).toEqual(['price', 'name', 'date'])
    expect(tagTexts(), '加载完成后是干净的').toEqual(['默认布局'])
    expect(saveBtn()).toBeDisabled()
  })

  it('切页签时列表布局的响应晚到，不盖掉表单布局的字段（顺序 / 显隐 / 跨列 / 标签）', { timeout: 30_000 }, async () => {
    const heldList = deferred<LayoutData>()
    let listCalls = 0
    vi.mocked(fetchLayout).mockImplementation((_id, type) => {
      if (type === 'FORM') return Promise.resolve(A_FORM)
      listCalls += 1
      return listCalls === 1 ? Promise.resolve(A_LIST) : heldList.promise
    })
    const { container } = renderPage()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    // 列表 → 表单（已定制）→ 列表（响应扣住）→ 表单
    tabClick('表单布局')
    await waitFor(() => expect(tagTexts()).toContain('已定制'))
    expect(keysNow()).toEqual(['price', 'name', 'date'])
    tabClick('列表布局')
    await waitFor(() => expect(listCalls).toBe(2))
    tabClick('表单布局')
    await waitFor(() => expect(fetchLayout).toHaveBeenCalledTimes(4))
    const form = () => ({
      keys: keysNow(),
      switches: rowsNow().map((r) => r.querySelector('.ant-switch')?.getAttribute('aria-checked')),
      colSpans: rowsNow().map((r) => (r.querySelectorAll('td')[3].querySelector('input') as HTMLInputElement).value),
      labels: rowsNow().map((r) => (r.querySelectorAll('td')[2].querySelector('input') as HTMLInputElement).value),
    })
    const before = { keys: ['price', 'name', 'date'], switches: ['true', 'true', 'false'], colSpans: ['2', '1', '1'], labels: ['单价', '', ''] }
    expect(form()).toEqual(before)
    await act(async () => { heldList.resolve(A_LIST) })
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    // 此前：表单页签里被换成列表布局的字段（date 又可见、跨列全成 1、标签丢），一保存就把表单布局冲掉
    expect(form(), '表单页签不能被列表布局的字段盖掉').toEqual(before)
    expect(tagTexts()).toEqual(['已定制'])
    expect(container.querySelector('.ant-spin-spinning')).toBeNull()
  })

  it('切对象时先选的那个对象的响应晚到，不盖掉后一次的（页头 / 定制标记 / 字段都是后一次的）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchMetaObjects).mockResolvedValue({ items: [A, B], total: 2, page: 1, pageSize: 50 })
    const bDetail = deferred<MetaObjectDetail>()
    const bList = deferred<LayoutData>()
    vi.mocked(fetchMetaObject).mockImplementation((id) => (id === 2 ? bDetail.promise : Promise.resolve(A_DETAIL)))
    vi.mocked(fetchLayout).mockImplementation((id, type) => {
      if (id === 2) return bList.promise
      return Promise.resolve(type === 'LIST' ? layoutOf(1, 'LIST', A_LIST.fields, true) : layoutOf(1, 'FORM', A_LIST.fields))
    })
    renderPage()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    // 选乙（详情与布局都扣住）→ 改选甲（快）→ 放行乙的
    await pickObject('乙对象（b）')
    await waitFor(() => expect(fetchLayout).toHaveBeenCalledWith(2, 'LIST'))
    await pickObject('甲对象（a）')
    await waitFor(() => expect(fetchLayout).toHaveBeenCalledTimes(3))
    await act(async () => { bDetail.resolve(B_DETAIL) })
    await act(async () => { bList.resolve(B_LIST) })
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    // 此前：下拉是甲、表里只剩乙的字段（code / qty），一保存就把乙的字段写进甲的布局
    expect(keysNow()).toEqual(['name', 'price', 'date'])
    expect(document.querySelector('.ant-card .ant-typography-secondary')?.textContent).toContain('甲对象')
    expect(tagTexts(), '定制标记也是后一次的').toEqual(['已定制'])
    expect(vi.mocked(fetchMetaObject).mock.calls.map((c) => c[0])).toEqual([1, 2, 1])
  })

  it('加载失败：不留上一个对象的可编辑行，保存不可点', { timeout: 30_000 }, async () => {
    vi.mocked(fetchMetaObjects).mockResolvedValue({ items: [A, B], total: 2, page: 1, pageSize: 50 })
    vi.mocked(fetchMetaObject).mockImplementation((id) => (id === 2 ? Promise.reject(new Error('boom')) : Promise.resolve(A_DETAIL)))
    const errorSpy = vi.spyOn(message, 'error')
    renderPage()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    fireEvent.change(rowsNow()[0].querySelectorAll('td')[2].querySelector('input')!, { target: { value: '没保存的' } })
    await waitFor(() => expect(saveBtn()).toBeEnabled())
    await pickObject('乙对象（b）')
    await discardAndSwitch()
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('加载布局失败'))
    await waitFor(() => expect(rowsNow(), '加载失败后不留甲的字段').toHaveLength(0))
    // 此前：选中的是乙，表里还是甲的字段、还能改能存
    expect(saveBtn()).toBeDisabled()
    expect(tagTexts()).toEqual([])
  })

  it('保存的响应回来时已经切了页签：不改当前页签的定制标记', { timeout: 30_000 }, async () => {
    const saved = deferred<LayoutData>()
    vi.mocked(saveLayout).mockImplementation(() => saved.promise)
    vi.mocked(fetchLayout).mockImplementation((_id, type) => (type === 'LIST' ? Promise.resolve(A_LIST) : Promise.resolve(layoutOf(1, 'FORM', A_FORM.fields))))
    renderPage()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    fireEvent.change(rowsNow()[0].querySelectorAll('td')[2].querySelector('input')!, { target: { value: '设备名称' } })
    await waitFor(() => expect(saveBtn()).toBeEnabled())
    fireEvent.click(saveBtn())
    await waitFor(() => expect(saveLayout).toHaveBeenCalledTimes(1))
    tabClick('表单布局')
    await discardAndSwitch()
    await waitFor(() => expect(tagTexts()).toEqual(['默认布局']))
    await act(async () => { saved.resolve(layoutOf(1, 'LIST', A_LIST.fields, true)) })
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    // 此前：列表布局那一次保存的响应把表单页签标成了「已定制」（表单布局其实没存过）
    expect(tagTexts()).toEqual(['默认布局'])
    expect(tabOf('表单布局').closest('.ant-tabs-tab'), '仍停在表单页签').toHaveClass('ant-tabs-tab-active')
  })

  // ===== 2026-12-26 批（用户拍板项）=====

  it('下拉只列已发布对象：草稿不在选项里，也不被自动选中', { timeout: 30_000 }, async () => {
    const draft = { ...summaryOf(3, 'c', '丙草稿', 1), status: 'DRAFT' as const }
    vi.mocked(fetchMetaObjects).mockResolvedValue({ items: [draft, A], total: 2, page: 1, pageSize: 50 })
    renderPage()
    await waitFor(() => expect(fetchLayout).toHaveBeenCalledWith(1, 'LIST'))
    expect(document.querySelector('.ant-select-selection-item')?.textContent, '自动选中的是第一个已发布的，不是排在它前面的草稿').toBe('甲对象（a）')
    fireEvent.mouseDown(document.querySelector('.ant-select-selector')!)
    await waitFor(() => expect(document.querySelectorAll('.ant-select-item-option')).toHaveLength(1))
    expect(screen.queryByText('丙草稿（c）'), '此前：草稿对象也在下拉里').not.toBeInTheDocument()
  })

  it('只有草稿对象时：下拉为空，不拉任何布局', { timeout: 30_000 }, async () => {
    vi.mocked(fetchMetaObjects).mockResolvedValue({
      items: [{ ...summaryOf(3, 'c', '丙草稿', 1), status: 'DRAFT' }], total: 1, page: 1, pageSize: 50,
    })
    renderPage()
    await waitFor(() => expect(fetchMetaObjects).toHaveBeenCalled())
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(fetchLayout).not.toHaveBeenCalled()
    expect(resetBtn()).toBeDisabled()
  })

  it('有未保存修改时切对象 / 切页签先确认：「留在本页」原样不动，「放弃并切换」才切；没有修改时直接切', { timeout: 30_000 }, async () => {
    vi.mocked(fetchMetaObjects).mockResolvedValue({ items: [A, B], total: 2, page: 1, pageSize: 50 })
    vi.mocked(fetchMetaObject).mockImplementation((id) => Promise.resolve(id === 2 ? B_DETAIL : A_DETAIL))
    vi.mocked(fetchLayout).mockImplementation((id, type) => Promise.resolve(
      id === 2 ? B_LIST : type === 'LIST' ? A_LIST : layoutOf(1, 'FORM', A_FORM.fields)))
    renderPage()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    const labelOf = (row: number) => rowsNow()[row].querySelectorAll('td')[2].querySelector('input') as HTMLInputElement
    const edit = () => fireEvent.change(labelOf(0), { target: { value: '设备名称' } })

    // 没有修改：直接切页签，不出确认框
    tabClick('表单布局')
    await waitFor(() => expect(keysNow()).toEqual(['price', 'name', 'date']))
    expect(screen.queryByRole('dialog')).toBeNull()

    // 有修改切页签：确认框出来，页签不动、表里还是改到一半的那份（此前：直接切走，修改说没就没）
    edit()
    await waitFor(() => expect(saveBtn()).toBeEnabled())
    tabClick('列表布局')
    await screen.findByRole('dialog')
    expect(tabOf('表单布局').closest('.ant-tabs-tab'), '确认之前仍停在表单页签').toHaveClass('ant-tabs-tab-active')
    expect(keysNow()).toEqual(['price', 'name', 'date'])
    expect(labelOf(0).value).toBe('设备名称')
    // 留在本页：确认框关掉，修改还在、仍可保存
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '留在本页' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(tagTexts()).toContain('未保存')
    expect(labelOf(0).value).toBe('设备名称')
    expect(saveBtn()).toBeEnabled()
    // 放弃并切换：才真的切
    tabClick('列表布局')
    await discardAndSwitch()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    expect(tagTexts()).toEqual(['默认布局'])

    // 有修改切对象：同样先确认，下拉也不动
    edit()
    await waitFor(() => expect(saveBtn()).toBeEnabled())
    await pickObject('乙对象（b）')
    await screen.findByRole('dialog')
    expect(document.querySelector('.ant-select-selection-item')?.textContent, '确认之前下拉仍是甲').toBe('甲对象（a）')
    expect(fetchLayout).not.toHaveBeenCalledWith(2, 'LIST')
    await discardAndSwitch()
    await waitFor(() => expect(keysNow()).toEqual(['code', 'qty']))
    expect(document.querySelector('.ant-select-selection-item')?.textContent).toBe('乙对象（b）')
  })

  it('「恢复默认」：取消不调接口；确认后调接口、按返回的默认布局回填，定制标记与未保存清掉；在途不可点、不出转圈', { timeout: 30_000 }, async () => {
    // 已定制的列表布局：price 排前、name 改了标签带列宽、date 隐藏
    vi.mocked(fetchLayout).mockResolvedValue(layoutOf(1, 'LIST', [
      { fieldKey: 'price', visible: true, width: 180 },
      { fieldKey: 'name', visible: true, label: '设备名', width: 220 },
      { fieldKey: 'date', visible: false },
    ], true))
    const held = deferred<LayoutData>()
    vi.mocked(resetLayout).mockImplementation(() => held.promise)
    renderPage()
    await waitFor(() => expect(tagTexts()).toEqual(['已定制']))
    expect(resetBtn()).toBeEnabled()

    // 取消：什么都不发生
    fireEvent.click(resetBtn())
    fireEvent.click(await popBtn(/^取\s*消$/))
    expect(resetLayout).not.toHaveBeenCalled()
    expect(tagTexts()).toEqual(['已定制'])

    // 恢复：确认后调接口；在途按钮不可点、不出转圈（转圈延迟出）
    fireEvent.click(resetBtn())
    fireEvent.click(await popBtn(/^恢\s*复$/))
    await waitFor(() => expect(resetLayout).toHaveBeenCalledWith(1, 'LIST'))
    expect(resetBtn()).toBeDisabled()
    expect(resetBtn().className).not.toMatch(/ant-btn-loading/)

    await act(async () => { held.resolve(layoutOf(1, 'LIST', A_LIST.fields, false)) })
    await waitFor(() => expect(tagTexts(), '回到默认布局').toEqual(['默认布局']))
    expect(keysNow(), '字段回到建模顺序').toEqual(['name', 'price', 'date'])
    expect(labelValues()).toEqual(['', '', ''])
    expect(screen.getByText(/已恢复默认布局，动态数据页即刻生效/)).toBeInTheDocument()
    expect(resetBtn(), '回到默认后无物可恢复').toBeDisabled()
  })

  it('「恢复默认」丢掉未保存的修改（没定制时也可用）；接口失败时提示原样、表里与标记都不动；没有管理权限不可点', { timeout: 30_000 }, async () => {
    const errorSpy = vi.spyOn(message, 'error')
    renderPage()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    const labelOf = (row: number) => rowsNow()[row].querySelectorAll('td')[2].querySelector('input') as HTMLInputElement
    expect(resetBtn(), '默认布局、没修改：无物可恢复').toBeDisabled()
    fireEvent.change(labelOf(0), { target: { value: '设备名称' } })
    await waitFor(() => expect(saveBtn()).toBeEnabled())
    expect(resetBtn(), '有未保存的修改时可用来放弃修改').toBeEnabled()

    // 接口失败：提示原样，修改还在
    vi.mocked(resetLayout).mockRejectedValueOnce(new Error('恢复接口不可用'))
    fireEvent.click(resetBtn())
    fireEvent.click(await popBtn(/^恢\s*复$/))
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('恢复接口不可用'))
    expect(labelOf(0).value).toBe('设备名称')
    expect(tagTexts()).toEqual(['默认布局', '未保存'])

    // 成功：修改一并丢弃
    fireEvent.click(resetBtn())
    fireEvent.click(await popBtn(/^恢\s*复$/))
    await waitFor(() => expect(tagTexts()).toEqual(['默认布局']))
    expect(labelOf(0).value).toBe('')

    // 没有管理权限：不可点
    vi.spyOn(message, 'error').mockRestore()
    cleanup()
    render(<PermContext.Provider value={{ ...permOf(), hasPerm: () => false }}><LayoutDesignerPage /></PermContext.Provider>)
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    expect(resetBtn()).toBeDisabled()
    expect(saveBtn()).toBeDisabled()
  })

  // ===== 2026-12-26 独立审查处置 =====

  const labelInputOf = (row: number) => rowsNow()[row].querySelectorAll('td')[2].querySelector('input') as HTMLInputElement

  it('「恢复默认」在途时：保存键不可点、表格控件锁住（此前能保存、能改表，回填的默认布局会盖掉在途时的修改）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchLayout).mockResolvedValue(layoutOf(1, 'LIST', [
      { fieldKey: 'price', visible: true, width: 180 },
      { fieldKey: 'name', visible: true, label: '设备名', width: 220 },
      { fieldKey: 'date', visible: false },
    ], true))
    const held = deferred<LayoutData>()
    vi.mocked(resetLayout).mockImplementation(() => held.promise)
    renderPage()
    await waitFor(() => expect(tagTexts()).toEqual(['已定制']))
    // 有未保存的修改时点恢复默认（键才可点、也才有保存可谈）
    fireEvent.change(labelInputOf(1), { target: { value: '改了一半' } })
    await waitFor(() => expect(saveBtn()).toBeEnabled())

    fireEvent.click(resetBtn())
    fireEvent.click(await popBtn(/^恢\s*复$/))
    await waitFor(() => expect(resetLayout).toHaveBeenCalledTimes(1))
    expect(saveBtn(), '恢复默认在途时保存不可点').toBeDisabled()
    expect(labelInputOf(1).disabled, '在途时表格里的输入框锁住').toBe(true)
    expect((rowsNow()[0].querySelector('.ant-switch') as HTMLButtonElement).disabled, '在途时开关锁住').toBe(true)
    expect([...rowsNow()[1].querySelectorAll('td:first-child button')].every((b) => (b as HTMLButtonElement).disabled), '在途时上移 / 下移锁住').toBe(true)
    expect(saveLayout).not.toHaveBeenCalled()

    await act(async () => { held.resolve(layoutOf(1, 'LIST', A_LIST.fields, false)) })
    await waitFor(() => expect(tagTexts()).toEqual(['默认布局']))
    expect(labelInputOf(0).disabled, '恢复完成之后表格恢复可改').toBe(false)
  })

  it('「放弃并切换」之后再切一次不再弹确认（此前：新布局落定之前未保存标记还在，再切又弹一遍）', { timeout: 30_000 }, async () => {
    const form = deferred<LayoutData>()
    let formCalls = 0
    vi.mocked(fetchLayout).mockImplementation((_id, type) => {
      if (type === 'LIST') return Promise.resolve(A_LIST)
      formCalls += 1
      return formCalls === 1 ? form.promise : Promise.resolve(layoutOf(1, 'FORM', A_FORM.fields))
    })
    renderPage()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    fireEvent.change(labelInputOf(0), { target: { value: '设备名称' } })
    await waitFor(() => expect(saveBtn()).toBeEnabled())

    tabClick('表单布局')
    await discardAndSwitch()
    // 确认框已关、表单布局的响应还被扣着（加载期间）
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(fetchLayout).toHaveBeenCalledWith(1, 'FORM'))
    expect(tagTexts(), '放弃之后加载期间不再标「未保存」').not.toContain('未保存')

    tabClick('列表布局')
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(screen.queryByRole('dialog'), '加载期间再切一次不该再弹确认').toBeNull()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))

    await act(async () => { form.resolve(layoutOf(1, 'FORM', A_FORM.fields)) })
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(keysNow(), '晚到的表单布局不盖掉当前页签').toEqual(['name', 'price', 'date'])
  })

  // ===== 2026-12-27 批 =====

  it('保存在途：表格罩住、控件锁住（此前保存期间还能改：在途时改的行被响应回来的「已保存」标成已保存、实际没存进去）；保存回来后解锁', { timeout: 30_000 }, async () => {
    const held = deferred<LayoutData>()
    vi.mocked(saveLayout).mockImplementation(() => held.promise)
    const { container } = renderPage()
    await waitFor(() => expect(keysNow()).toEqual(['name', 'price', 'date']))
    fireEvent.change(labelInputOf(0), { target: { value: '设备名称' } })
    await waitFor(() => expect(saveBtn()).toBeEnabled())

    fireEvent.click(saveBtn())
    await waitFor(() => expect(saveLayout).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(container.querySelector('.ant-spin-spinning'), '保存在途表格罩住').not.toBeNull())
    expect(container.querySelector('.ant-spin-container')?.className, '罩层生效：内容模糊并拦指针事件').toContain('ant-spin-blur')
    expect(labelInputOf(1).disabled, '在途时输入框锁住').toBe(true)
    expect((rowsNow()[0].querySelector('.ant-switch') as HTMLButtonElement).disabled, '在途时开关锁住').toBe(true)
    expect([...rowsNow()[1].querySelectorAll('td:first-child button')].every((b) => (b as HTMLButtonElement).disabled), '在途时上移 / 下移锁住').toBe(true)
    expect(resetBtn(), '在途时恢复默认不可点').toBeDisabled()
    // （jsdom 里 fireEvent.change 对禁用的输入框照样会改 DOM 的值，真实浏览器里敲不进去——「改不动」靠上面的 disabled 断言）

    await act(async () => { held.resolve(layoutOf(1, 'LIST', A_LIST.fields, true)) })
    await waitFor(() => expect(container.querySelector('.ant-spin-spinning')).toBeNull())
    expect(tagTexts(), '保存回来：已定制、没有未保存').toEqual(['已定制'])
    expect(labelInputOf(0).disabled, '保存完成之后恢复可改').toBe(false)
    expect(labelInputOf(0).value).toBe('设备名称')
  })
})
