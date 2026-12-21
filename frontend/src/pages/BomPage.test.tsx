import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import BomPage from './BomPage'
import { PermContext, type PermContextValue } from '../perm/PermContext'

// 本文件是全量里偏重的 antd 页面：findBy/waitFor 默认只等 1s，CI 慢机在负载下会超时。本机压载实测（CPU 过载约 12 倍）：一次 waitFor 的阶段要 13.5s、整条 51s——预算放宽到 30s，重用例超时统一 120s（通过时不多等）。
// 注意：「展开树随数据自动展开」这条用例早先在 CI 红过两次（v1.47.0 收口后、v1.48.0 收口后），当时都按预算不足处理——上限先放宽到 15s，v1.48.0 收口后又红一次（等满 15s 树仍是旧数据），再放宽到 30s；后来查明这条用例的红不在预算，见下一条注释。
// 「展开树随数据自动展开」这条用例的红不在预算：第二次点击落在「查询」按钮仍是加载态的时候被 antd 吞掉——测试环境里该按钮的加载态靠被动副作用复位，晚于数据落库；已改为先等按钮退出加载态再点，见用例内注释
configure({ asyncUtilTimeout: 30000 })

// R14 第二批（v1.28）：BOM 页初始态；v1.47：行展开/替代组/升版的回归钉子（契约层 e2e 首跑翻红的三处缺陷）；
// 独立审查顺带发现：远程搜索请求竞态（已修）；「升版连点出两份草稿」核实不成立——防重在 antd Popconfirm 里，补用例钉住其前提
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

  it('两行同时展开：在 A 行面板加的替代件提交到 A 行，且不串到 B 面板', { timeout: 120000 }, async () => {   // antd 表格/展开面板/下拉在 jsdom 里首次挂载各约 1.4s（单独 5~7s，全量并行再放大 2~4 倍）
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

  it('行变更后行清单与展开树一并刷新（此前展开树停在变更前的结构）', { timeout: 120000 }, async () => {   // antd 表格/展开面板/下拉在 jsdom 里首次挂载各约 1.4s（单独 5~7s，全量并行再放大 2~4 倍）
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

  it('展开树随数据自动展开：再次查询带来的多层结构直接可见（defaultExpandAll 只在首次挂载生效）', { timeout: 120000 }, async () => {   // antd 表格/展开面板/下拉在 jsdom 里首次挂载各约 1.4s（单独 5~7s，全量并行再放大 2~4 倍）
    const { get } = await import('../api/client')
    await queryBom()
    expect(treeText()).not.toContain('P-A')   // 首次查询：根节点无子节点

    vi.mocked(get).mockResolvedValue({
      ...ROOT,
      children: [{ ...ROOT, id: 101, partNumber: 'P-A', name: '子件1', quantity: 2, children: [], substitutes: [] }],
    })
    // 受控展开：新数据到达即展开全部含子节点的节点。
    // 第二次点击之前先等「查询」按钮退出加载态——行清单出现不等于按钮可点。antd Button 的加载态是它自己的一份 state，
    // 测试环境下（NODE_ENV=test，rc-util 的 useLayoutEffect 退化为 useEffect）靠被动副作用跟着页面的 loading 复位：
    // 调度器在数据提交之后让出时，要再等一两轮调度器任务；慢机上测试续体会抢在它前面，此时点击被处于加载态的按钮吞掉——
    // 第二次查询根本没发出去，断言读到的是上一次的树（此前多次抖动表现与此一致、推断同因，含「包进 act 同步冲完」的绕法：点击没生效，
    // act 里没有工作可冲）。
    // 真实浏览器里是 useLayoutEffect、与数据同一拍复位，页面本身没有问题。确定性复现与压载数字见交接文档。
    const queryButton = screen.getByRole('button', { name: /查\s*询/ })
    await waitFor(() => expect(queryButton).not.toHaveClass('ant-btn-loading'))
    fireEvent.click(queryButton)
    await waitFor(() => expect(treeText()).toContain('P-A — 子件1 ×2'))
  })

  it('升版后页面整体切到新 BOM：输入框显示新 id，行清单与展开树按新 id 拉取', { timeout: 120000 }, async () => {   // antd 表格/展开面板/下拉在 jsdom 里首次挂载各约 1.4s（单独 5~7s，全量并行再放大 2~4 倍）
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

  it('替代件搜索：先发的聚焦请求慢于关键字请求返回时，不覆盖关键字的选项', { timeout: 120000 }, async () => {   // antd 表格/展开面板/下拉在 jsdom 里首次挂载各约 1.4s（单独 5~7s，全量并行再放大 2~4 倍）
    const { fetchBom, fetchParts } = await import('../api/material')
    // 显式给草稿态：vi.clearAllMocks 不还原实现，上一条用例持久改成的 RELEASED 会泄漏到本条（已发布态不渲染替代件表单）
    vi.mocked(fetchBom).mockResolvedValue({ id: 1, bomNumber: 'BOM-001', parentPartId: 1, bomType: 'EBOM', version: 'A/1', lifecycleState: 'DRAFT' })
    let releaseFocus!: (page: unknown) => void
    vi.mocked(fetchParts)
      .mockReturnValueOnce(new Promise((resolve) => { releaseFocus = resolve }) as never)   // 聚焦：不带关键字，慢
      .mockResolvedValueOnce({ list: [{ id: 7, partNumber: 'P-SUB', name: '替代件甲' }], total: 1, page: 1, pageSize: 20 } as never)
    await queryBom()
    const panel = expandRow('P-A')
    // 展开区的表单在展开后才挂载：等搜索框出现
    const combobox = await waitFor(() => {
      const input = panel.querySelector('input.ant-select-selection-search-input')
      expect(input).not.toBeNull()
      return input as HTMLElement
    })
    fireEvent.focus(combobox)
    fireEvent.change(combobox, { target: { value: '替代件甲' } })
    await screen.findByText('P-SUB 替代件甲')

    await act(async () => {
      releaseFocus({ list: [{ id: 8, partNumber: 'P-OLD', name: '首屏旧件' }], total: 1, page: 1, pageSize: 20 })
    })
    // 此前：先发的聚焦响应最后到达，把关键字的匹配结果整组覆盖成未过滤的首屏
    expect(screen.queryByText('P-OLD 首屏旧件')).toBeNull()
    expect(screen.getByText('P-SUB 替代件甲')).toBeInTheDocument()
  })

  it('升版请求在途时重复点「确定」只发一次请求，确认框等请求结束才关（钉住 Popconfirm 防重入的前提）', { timeout: 120000 }, async () => {   // antd 表格/展开面板/下拉在 jsdom 里首次挂载各约 1.4s（单独 5~7s，全量并行再放大 2~4 倍）
    const { fetchBom, reviseBom } = await import('../api/material')
    vi.mocked(fetchBom).mockResolvedValue({ id: 1, bomNumber: 'B1', parentPartId: 1, bomType: 'EBOM', version: 'A/1', lifecycleState: 'RELEASED' })
    let finishRevise!: (v: unknown) => void
    vi.mocked(reviseBom).mockReturnValue(new Promise((resolve) => { finishRevise = resolve }) as never)
    await queryBom()

    fireEvent.click(screen.getByRole('button', { name: /升\s*版/ }))
    const okBtn = await screen.findByRole('button', { name: /^(OK|确\s*定)$/ })
    fireEvent.click(okBtn)
    fireEvent.click(okBtn)   // 请求在途时再点一次
    await waitFor(() => expect(reviseBom).toHaveBeenCalledTimes(1))
    expect(reviseBom).toHaveBeenCalledTimes(1)
    // 这层防重入不在本页代码里：onConfirm 必须直接接 async 的 submitRevise——antd ActionButton 拿到返回的 Promise 后
    // 在它结束前忽略后续点击、确定按钮转 loading、确认框不关。后端对重复升版按链尾重算版本号，两份新草稿都留档且无法删除
    await screen.findByRole('button', { name: /^loading\s*(OK|确\s*定)$/ })

    await act(async () => {
      finishRevise({ id: 2, bomNumber: 'B2', parentPartId: 1, bomType: 'EBOM', version: 'A/2', lifecycleState: 'DRAFT' })
    })
    await waitFor(() => expect(screen.getByPlaceholderText('BOM ID')).toHaveValue('2'))
  })
})
