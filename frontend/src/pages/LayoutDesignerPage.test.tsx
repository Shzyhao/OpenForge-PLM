import { act, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { message } from 'antd'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LayoutDesignerPage from './LayoutDesignerPage'
import { fetchLayout, fetchMetaObject, fetchMetaObjects, saveLayout } from '../api/metadata'
import type { LayoutData, MetaObjectDetail, MetaObjectSummary } from '../api/metadata'

// R14 第五批（v1.28）：布局设计器页——对象选择与布局加载
// 2026-12-26（e2e 骨架27 首跑前后翻出）：加载序号守卫（切对象 / 切页签时先发的响应晚到不盖掉后一次的）、加载态与保存禁点、
// 加载失败不留上一份可编辑内容、保存的响应回来时已切走不改当前页签、首行 / 末行的空移键禁用
vi.mock('../api/metadata', () => ({
  fetchMetaObjects: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 50 })),
  fetchMetaObject: vi.fn(),
  fetchLayout: vi.fn(),
  saveLayout: vi.fn(),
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
const saveBtn = () => screen.getByRole('button', { name: /保\s*存\s*布\s*局$/ })
const tabOf = (name: '列表布局' | '表单布局') => screen.getByRole('tab', { name: new RegExp(name) })
/** 在对象下拉里选一项（选项文字 = 显示名（对象键）） */
const pickObject = async (label: string) => {
  fireEvent.mouseDown(document.querySelector('.ant-select-selector')!)
  fireEvent.click(await screen.findByText(label))
}
const tabClick = (name: '列表布局' | '表单布局') => fireEvent.click(tabOf(name))

beforeEach(() => {
  // clearAllMocks 不还原 mockResolvedValue 之外的持久实现：每条用例自己摆回缺省
  vi.mocked(fetchMetaObjects).mockReset().mockResolvedValue({ items: [A], total: 1, page: 1, pageSize: 50 })
  vi.mocked(fetchMetaObject).mockReset().mockResolvedValue(A_DETAIL)
  vi.mocked(fetchLayout).mockReset().mockResolvedValue(A_LIST)
  vi.mocked(saveLayout).mockReset().mockResolvedValue(layoutOf(1, 'LIST', A_LIST.fields, true))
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
    await waitFor(() => expect(tagTexts()).toEqual(['默认布局']))
    await act(async () => { saved.resolve(layoutOf(1, 'LIST', A_LIST.fields, true)) })
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    // 此前：列表布局那一次保存的响应把表单页签标成了「已定制」（表单布局其实没存过）
    expect(tagTexts()).toEqual(['默认布局'])
    expect(screen.getByRole('tab', { name: /表单布局/ }).closest('.ant-tabs-tab'), '仍停在表单页签').toHaveClass('ant-tabs-tab-active')
  })
})
