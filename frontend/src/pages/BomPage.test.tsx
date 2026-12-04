import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import BomPage from './BomPage'
import { PermContext, type PermContextValue } from '../perm/PermContext'

// R14 第二批（v1.28）：BOM 页初始态；v1.47：行展开/替代组/升版的回归钉子（契约层 e2e 首跑翻红的三处缺陷）
// 页面单独渲染、无 ConfigProvider——antd 默认英文文案（Expand row / OK）
vi.mock('../api/material', () => ({
  BOM_STATE_LABELS: { DRAFT: { label: '草稿', color: 'default' }, RELEASED: { label: '已发布', color: 'green' } },
  BOM_USAGE_TYPE_LABELS: { NORMAL: '常规', ALTERNATE: '替代', OPTIONAL: '选用' },
  VALIDITY_LABELS: {},
  fetchBom: vi.fn(async () => ({ id: 1, bomNumber: 'BOM-001', parentPartId: 1, bomType: 'EBOM', version: 'A/1', lifecycleState: 'DRAFT' })),
  fetchBomLines: vi.fn(async () => []),
  fetchParts: vi.fn(async () => ({ list: [], total: 0, page: 1, pageSize: 50 })),
  addBomLine: vi.fn(),
  addBomSubstitute: vi.fn(),
  removeBomLine: vi.fn(async () => undefined),
  removeBomSubstitute: vi.fn(async () => undefined),
  reviseBom: vi.fn(),
  updateBomSubstitute: vi.fn(),
}))
vi.mock('../api/client', () => ({
  get: vi.fn(async () => ({ id: 0, partNumber: 'P-ROOT', name: '根件', quantity: 1, usageType: 'NORMAL', validity: null, children: [], substitutes: [] })),
}))

function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

function renderPage() {
  return render(
    <MemoryRouter>
      <PermContext.Provider value={permOf()}><BomPage /></PermContext.Provider>
    </MemoryRouter>,
  )
}

const ROOT = { id: 0, partNumber: 'P-ROOT', name: '根件', quantity: 1, usageType: 'NORMAL', validity: null, children: [], substitutes: [] }
const lineOf = (id: number, position: number, partNumber: string) => ({
  id, position, childPartId: id + 100, childPartNumber: partNumber, childPartName: `子件${position}`,
  quantity: position, refDes: null, usageType: 'NORMAL', validityStatus: 'VALID', substitutes: [] as never[],
})
const LINE_A = lineOf(11, 1, 'P-A')
const LINE_B = lineOf(12, 2, 'P-B')
const treeText = () => document.querySelector('.ant-tree')?.textContent ?? ''

/** 输入 BOM ID 并查询，等行清单渲染 */
async function queryBom(lines = [LINE_A, LINE_B]) {
  const { fetchBomLines } = await import('../api/material')
  const { get } = await import('../api/client')
  vi.mocked(fetchBomLines).mockResolvedValue(lines as never[])   // 夹具只含用到的字段
  vi.mocked(get).mockResolvedValue(ROOT)
  renderPage()
  fireEvent.change(screen.getByPlaceholderText('BOM ID'), { target: { value: '1' } })
  fireEvent.click(screen.getByRole('button', { name: /查\s*询/ }))
  await screen.findAllByText('P-A')
}

/** 展开指定子件所在行，返回其展开区（替代组面板，紧跟在该行之后；fireEvent 已同步完成渲染） */
function expandRow(partNumber: string) {
  const row = screen.getByText(partNumber).closest('tr') as HTMLElement
  fireEvent.click(row.querySelector('.ant-table-row-expand-icon') as HTMLElement)
  return row.nextElementSibling as HTMLElement
}

/** 容器内按文案找按钮（getByRole 要给整棵 DOM 算可访问名称，大表格下每次近半秒） */
function buttonOf(root: HTMLElement, text: RegExp) {
  return [...root.querySelectorAll('button')].find((b) => text.test(b.textContent ?? '')) as HTMLButtonElement
}

/** 在容器内的远程搜索下拉里选中替代件 */
async function pickSubstitute(container: HTMLElement) {
  const { fetchParts } = await import('../api/material')
  vi.mocked(fetchParts).mockResolvedValue({ list: [{ id: 7, partNumber: 'P-SUB', name: '替代件甲' }], total: 1, page: 1, pageSize: 20 } as never)
  const combobox = container.querySelector('input.ant-select-selection-search-input') as HTMLElement
  fireEvent.focus(combobox)
  fireEvent.change(combobox, { target: { value: '替代件甲' } })
  fireEvent.click(await screen.findByText('P-SUB 替代件甲'))
}

const priorityInput = (panel: HTMLElement) => panel.querySelector('input[placeholder="优先级（空=组尾）"]') as HTMLInputElement

describe('BomPage', () => {
  it('初始渲染：BOM ID 查询输入与查询按钮就绪（未查询前不发请求）', async () => {
    const { get } = await import('../api/client')
    renderPage()
    expect(screen.getByPlaceholderText('BOM ID')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /查\s*询/ })).toBeInTheDocument()
    expect(get).not.toHaveBeenCalled()
  })

  it('两行同时展开：在 A 行面板加的替代件提交到 A 行，且不串到 B 面板', { timeout: 30000 }, async () => {   // antd 表格/展开面板/下拉在 jsdom 里首次挂载各约 1.4s（单独 5~7s，全量并行再放大 2~4 倍）
    const { addBomSubstitute } = await import('../api/material')
    vi.mocked(addBomSubstitute).mockReturnValue(new Promise(() => {}))   // 只断言提交参数：不让它走完成功后的刷新重渲染
    await queryBom()
    const panelA = expandRow('P-A')
    const panelB = expandRow('P-B')
    expect(within(panelA).getByText('替代组（0）')).toBeInTheDocument()

    await pickSubstitute(panelA)
    fireEvent.change(priorityInput(panelA), { target: { value: '1' } })
    // A 面板填过的值不得出现在 B 面板（此前各面板共用页面级同一个表单实例）
    expect(priorityInput(panelB).value).toBe('')
    expect(panelB.querySelector('.ant-select-selection-item')).toBeNull()

    fireEvent.click(buttonOf(panelA, /添加替代件/))
    // 此前提交回调落在最后挂载的那一行上——替代件被写进 B 行
    await waitFor(() => expect(addBomSubstitute).toHaveBeenCalledTimes(1))
    expect(addBomSubstitute).toHaveBeenCalledWith(1, 11, { substitutePartId: 7, priority: 1, qtyCoefficient: undefined })
  })

  it('行变更后行清单与展开树一并刷新（此前展开树停在变更前的结构）', { timeout: 30000 }, async () => {   // antd 表格/展开面板/下拉在 jsdom 里首次挂载各约 1.4s（单独 5~7s，全量并行再放大 2~4 倍）
    const { fetchBomLines, addBomLine } = await import('../api/material')
    const { get } = await import('../api/client')
    vi.mocked(addBomLine).mockResolvedValue({} as never)
    await queryBom()
    vi.mocked(get).mockClear()

    fireEvent.click(screen.getByRole('button', { name: /添加行/ }))
    const modal = document.querySelector('.ant-modal') as HTMLElement
    await pickSubstitute(modal)
    fireEvent.change(within(modal).getByLabelText('数量'), { target: { value: '3' } })
    fireEvent.click(buttonOf(modal, /添\s*加/))

    await waitFor(() => expect(addBomLine).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(get).toHaveBeenCalledWith('/api/v1/boms/expand?bomId=1&level=10'))
    expect(fetchBomLines).toHaveBeenLastCalledWith(1)
  })

  it('展开树随数据自动展开：再次查询带来的多层结构直接可见（defaultExpandAll 只在首次挂载生效）', { timeout: 30000 }, async () => {   // antd 表格/展开面板/下拉在 jsdom 里首次挂载各约 1.4s（单独 5~7s，全量并行再放大 2~4 倍）
    const { get } = await import('../api/client')
    await queryBom()
    expect(treeText()).not.toContain('P-A')   // 首次查询：根节点无子节点

    vi.mocked(get).mockResolvedValue({
      ...ROOT,
      children: [{ ...ROOT, id: 101, partNumber: 'P-A', name: '子件1', quantity: 2, children: [], substitutes: [] }],
    })
    fireEvent.click(screen.getByRole('button', { name: /查\s*询/ }))
    // 受控展开：新数据到达即展开全部含子节点的节点
    await waitFor(() => expect(treeText()).toContain('P-A — 子件1 ×2'))
  })

  it('升版后页面整体切到新 BOM：输入框显示新 id，行清单与展开树按新 id 拉取', { timeout: 30000 }, async () => {   // antd 表格/展开面板/下拉在 jsdom 里首次挂载各约 1.4s（单独 5~7s，全量并行再放大 2~4 倍）
    const { fetchBom, fetchBomLines, reviseBom } = await import('../api/material')
    const { get } = await import('../api/client')
    vi.mocked(fetchBom).mockResolvedValue({ id: 1, bomNumber: 'B1', parentPartId: 1, bomType: 'EBOM', version: 'A/1', lifecycleState: 'RELEASED' })
    vi.mocked(reviseBom).mockResolvedValue({ id: 2, bomNumber: 'B2', parentPartId: 1, bomType: 'EBOM', version: 'A/2', lifecycleState: 'DRAFT' })
    await queryBom()
    vi.mocked(fetchBomLines).mockClear()
    vi.mocked(get).mockClear()

    fireEvent.click(screen.getByRole('button', { name: /升\s*版/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^(OK|确\s*定)$/ }))
    await waitFor(() => expect(reviseBom).toHaveBeenCalledTimes(1))

    await waitFor(() => expect(screen.getByPlaceholderText('BOM ID')).toHaveValue('2'))   // 此前非受控，仍显示旧 id
    expect(screen.getByText('A/2')).toBeInTheDocument()
    await waitFor(() => expect(fetchBomLines).toHaveBeenCalledWith(2))
    expect(get).toHaveBeenCalledWith('/api/v1/boms/expand?bomId=2&level=10')
  })
})
