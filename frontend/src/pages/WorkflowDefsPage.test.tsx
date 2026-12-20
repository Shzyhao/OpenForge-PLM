import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { configure } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import WorkflowDefsPage from './WorkflowDefsPage'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { nodeSize, type FlowNode } from '../flow/flowModel'

// 本文件要开部署弹窗（Modal + Tabs）：偏重的 antd 组合在 jsdom 里交互一次整页重渲染约 1s，CI 争用下更慢——
// 等待上限 30s，重用例超时统一 120s（通过时等待一满足即返回，不多等；预算依据见开发约定「重页面单测」）
configure({ asyncUtilTimeout: 30000 })

// R14 第三批（v1.28）：流程定义页列表/空态；v1.50：进画布的四条路径统一「缺坐标自动布局」+ 示例审批人角色
vi.mock('../api/workflow', () => ({
  fetchDefs: vi.fn(async () => []),
  deployDef: vi.fn(),
}))

// 画布组件换成回显桩：这里只验「页面交给画布的定义」——SVG 指针交互由契约层 e2e（e2e/workflow.e2e.ts）驱动
vi.mock('../components/FlowDesigner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/FlowDesigner')>()
  return {
    ...actual,
    default: ({ value }: { value: unknown }) => (
      <pre data-testid="flow-value">{JSON.stringify(value)}</pre>
    ),
  }
})

/** 全权限上下文：部署入口按 workflow:manage 门控（默认上下文无权限，按钮禁用）。 */
const perm: PermContextValue = {
  user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'SUPER' },
  hasPerm: () => true,
  hasMenu: () => true,
}

type NodeView = { id: string; type?: string; x?: number; y?: number; assignee?: { type: string; value: string } }

/** 画布当前收到的定义（页面 → 画布的契约面）。 */
function canvasFlow(): { nodes: NodeView[]; edges: unknown[] } {
  return JSON.parse(screen.getByTestId('flow-value').textContent ?? '{}')
}

/** 每个节点都带布局坐标且互不相同——全叠在原点时只有最后渲染的节点可见（#94）。 */
function expectLaidOut(def: { nodes: NodeView[] }) {
  expect(def.nodes.length).toBeGreaterThan(0)
  for (const n of def.nodes) {
    expect(Number.isFinite(n.x), `节点 ${n.id} 应有 x 坐标`).toBe(true)
    expect(Number.isFinite(n.y), `节点 ${n.id} 应有 y 坐标`).toBe(true)
  }
  const spots = def.nodes.map((n) => `${n.x},${n.y}`)
  expect(new Set(spots).size, '节点坐标应互不相同').toBe(def.nodes.length)
}

/** 按设计器的节点尺寸量包围盒：两两不重叠（x / y 是节点中心）。 */
function expectNoOverlap(def: { nodes: NodeView[] }) {
  const boxes = def.nodes.map((n) => {
    const { w, h } = nodeSize({ id: n.id, type: (n.type ?? 'APPROVAL') as FlowNode['type'] })
    return { id: n.id, l: n.x! - w / 2, r: n.x! + w / 2, t: n.y! - h / 2, b: n.y! + h / 2 }
  })
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j]
      expect(a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b, `节点 ${a.id} 与 ${b.id} 不应重叠`).toBe(false)
    }
  }
}

async function openCreate() {
  render(<PermContext.Provider value={perm}><WorkflowDefsPage /></PermContext.Provider>)
  fireEvent.click(await screen.findByRole('button', { name: /部署新流程/ }))
  await screen.findByTestId('flow-value')
}

/** 页面说明写「x/y 为设计器布局坐标」（即可省略）的手写定义：两级审批。 */
const NO_COORDS = {
  nodes: [
    { id: 'start', type: 'START' },
    { id: 'a1', type: 'APPROVAL', name: '初审', assignee: { type: 'ROLE', value: 'ADMINS' } },
    { id: 'a2', type: 'APPROVAL', name: '复审', assignee: { type: 'ROLE', value: 'ADMINS' } },
    { id: 'end', type: 'END' },
  ],
  edges: [{ from: 'start', to: 'a1' }, { from: 'a1', to: 'a2' }, { from: 'a2', to: 'end' }],
}

/**
 * 手工布局（刻意偏离自动布局会给出的任何位置）：a1 只给 x（它那一列的 (900,300) 已被 b1 占着）、c1 两个坐标
 * 都没有、d1 的 x 是 null、e1 的 y 是数字字符串、f1 只给 y（与 d1 同一行）。parseDefinition 原样透传，
 * 手写 JSON 里确实可能出现 null / 数字字符串。
 */
const HANDWRITTEN = {
  nodes: [
    { id: 'start', type: 'START', x: 40, y: 300 },
    { id: 'a1', type: 'APPROVAL', name: '初审', assignee: { type: 'ROLE', value: 'ADMINS' }, x: 900 },
    { id: 'end', type: 'END', x: 1650, y: 300 },
    { id: 'c1', type: 'CONDITION', name: '手写加的', rules: [{ to: 'end' }] },
    { id: 'd1', type: 'CONDITION', name: 'x 是 null', rules: [{ to: 'end' }], x: null, y: 500 },
    { id: 'e1', type: 'CONDITION', name: 'y 是数字字符串', rules: [{ to: 'end' }], x: 700, y: '200' },
    { id: 'b1', type: 'CONDITION', name: '已有节点', rules: [{ to: 'end' }], x: 900, y: 300 },
    { id: 'f1', type: 'CONDITION', name: '只给 y', rules: [{ to: 'end' }], y: 500 },
  ],
  edges: [
    { from: 'start', to: 'a1' }, { from: 'a1', to: 'end' }, { from: 'a1', to: 'c1' },
    { from: 'a1', to: 'd1' }, { from: 'a1', to: 'e1' }, { from: 'a1', to: 'b1' }, { from: 'a1', to: 'f1' },
  ],
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('WorkflowDefsPage', () => {
  it('列表渲染流程定义 key/名称/版本', async () => {
    const { fetchDefs } = await import('../api/workflow')
    vi.mocked(fetchDefs).mockResolvedValueOnce([
      { id: 1, defKey: 'ecr-review', name: '变更评审', version: 3, status: 'DEPLOYED', definition: '{}' },
    ] as never)
    render(<WorkflowDefsPage />)
    expect(await screen.findByText('ecr-review')).toBeInTheDocument()
    expect(screen.getByText('变更评审')).toBeInTheDocument()
  })

  it('空列表展示空态', async () => {
    render(<WorkflowDefsPage />)
    expect(await screen.findAllByText('No data')).not.toHaveLength(0)
  })

  it('部署新流程：示例流程进画布即自动布局；审批人角色是现存的 ADMINS', { timeout: 120000 }, async () => {
    await openCreate()
    const def = canvasFlow()
    expect(def.nodes.map((n) => n.id)).toEqual(['start', 'a1', 'end'])
    expectLaidOut(def)
    // 按示例原样部署后，任务的候选组就是这个角色编码——示例里的编码须与角色种子一致（auth V14 起 ADMIN → ADMINS）
    expect(def.nodes[1].assignee).toEqual({ type: 'ROLE', value: 'ADMINS' })
  })

  it('部署：在途时确定键禁点挡重复提交；服务端拒绝后弹窗不关、提示原样、确定键恢复可点', { timeout: 120000 }, async () => {
    const { deployDef } = await import('../api/workflow')
    await openCreate()
    fireEvent.change(within(document.body).getByPlaceholderText('流程键（如 part-release）'), { target: { value: 'probe-deploy' } })
    fireEvent.change(within(document.body).getByPlaceholderText('流程名称'), { target: { value: '部署探针' } })
    const ok = () => screen.getByRole('button', { name: /^部\s*署$/ })

    // 不在途时确定键就是普通的：转圈是「在途才出、且延迟 300ms」，别写成常驻的 { delay }——那会让按钮 300ms 后永久 loading
    await new Promise((resolve) => setTimeout(resolve, 450))
    expect(ok()).toBeEnabled()
    expect(ok().className).not.toMatch(/ant-btn-loading/)

    // 在途：靠 disabled 挡重复提交（转圈要 300ms 后才出，这段空窗不能只靠它）。
    // 在途阶段的断言按按钮本身取、不按可访问名——jsdom 里这个页面一次重渲染约 1 秒，waitFor 返回时在途
    // 往往已过 300ms、转圈合法地出来了，可访问名是「loading 部 署」
    const okButton = () => document.querySelector('.ant-modal-footer button.ant-btn-primary') as HTMLButtonElement
    let reject!: (e: Error) => void
    vi.mocked(deployDef).mockReturnValueOnce(new Promise((_, r) => { reject = r }))
    fireEvent.click(okButton())
    expect(okButton()).toBeDisabled()
    fireEvent.click(okButton())
    expect(vi.mocked(deployDef)).toHaveBeenCalledTimes(1)

    // 服务端拒绝（如审批人写错）：提示原样带出，弹窗不关，确定键恢复可点、可访问名回到「部署」
    reject(new Error('审批人校验未通过：节点「初审」角色不存在: NOPE'))
    expect(await screen.findByText(/审批人校验未通过/)).toBeInTheDocument()
    await waitFor(() => expect(ok()).toBeEnabled(), { timeout: 3000 })
    expect(screen.getByText('部署流程定义')).toBeInTheDocument()
    expect(ok().className).not.toMatch(/ant-btn-loading/)
  })

  it('JSON 源码切回可视化设计：不带坐标的定义自动布局；非法 JSON 不切走、画布不变', { timeout: 120000 }, async () => {
    await openCreate()
    expectLaidOut(canvasFlow())
    const jsonPane = () => screen.getByRole('tabpanel', { name: 'JSON 源码' })
    const designTab = () => screen.getByRole('tab', { name: '可视化设计' })
    fireEvent.click(screen.getByRole('tab', { name: 'JSON 源码' }))
    const textarea = within(jsonPane()).getByRole('textbox')

    // 非法 JSON：停在 JSON 源码页（文本框仍在、内容未丢），画布定义不变
    fireEvent.change(textarea, { target: { value: '{ "nodes": [' } })
    fireEvent.click(designTab())
    expect(within(jsonPane()).getByRole('textbox')).toHaveValue('{ "nodes": [')
    expect(canvasFlow().nodes.map((n) => n.id)).toEqual(['start', 'a1', 'end'])

    // 合法但不带坐标：进画布时补上布局
    fireEvent.change(textarea, { target: { value: JSON.stringify(NO_COORDS) } })
    fireEvent.click(designTab())
    await waitFor(() => expect(canvasFlow().nodes.map((n) => n.id)).toEqual(['start', 'a1', 'a2', 'end']))
    expectLaidOut(canvasFlow())
  })

  it('已有布局里手写加节点 / 只给 x 不给 y：缺哪个补哪个，手工布局不动（补位的节点要能拖、能当落点）', { timeout: 120000 }, async () => {
    await openCreate()
    fireEvent.click(screen.getByRole('tab', { name: 'JSON 源码' }))
    const textarea = within(screen.getByRole('tabpanel', { name: 'JSON 源码' })).getByRole('textbox')
    fireEvent.change(textarea, { target: { value: JSON.stringify(HANDWRITTEN) } })
    fireEvent.click(screen.getByRole('tab', { name: '可视化设计' }))
    await waitFor(() => expect(canvasFlow().nodes.map((n) => n.id))
      .toEqual(['start', 'a1', 'end', 'c1', 'd1', 'e1', 'b1', 'f1']))
    const after = canvasFlow()
    expectLaidOut(after)
    // 已有两个坐标的节点原样保留（整体重排会把手工布局连同 JSON 文本一起改掉）
    expect(after.nodes[0]).toMatchObject({ x: 40, y: 300 })
    expect(after.nodes[2]).toMatchObject({ x: 1650, y: 300 })
    expect(after.nodes[6]).toMatchObject({ x: 900, y: 300 })
    // 只给了 x 的节点保住 x；(900,300) 已被占，往下挪一行——补位的节点不能盖在既有节点上
    expect(after.nodes[1]).toMatchObject({ x: 900, y: 430 })
    // 完全没坐标的新节点两个都有，落在已有节点的最右侧一列之右
    expect(after.nodes[3]).toMatchObject({ x: 1900, y: 300 })
    // 坐标不是有限数值（null / 数字字符串）同样按缺坐标处理：有效的那个轴保留，缺的那个补上
    expect(after.nodes[4]).toMatchObject({ x: 1900, y: 500 })
    expect(after.nodes[5]).toMatchObject({ x: 700, y: 300 })
    // 只给了 y 的节点保住 y；(1900,500) 已被占，往右挪一列
    expect(after.nodes[7]).toMatchObject({ x: 2150, y: 500 })
    // 按设计器的节点尺寸量包围盒：两两不重叠（坐标互不相同不代表看得见）
    expectNoOverlap(after)
  })

  it('既有坐标是天文数字（加一个列距都不再变化）时，补位循环也能结束', { timeout: 30000 }, async () => {
    await openCreate()
    fireEvent.click(screen.getByRole('tab', { name: 'JSON 源码' }))
    const textarea = within(screen.getByRole('tabpanel', { name: 'JSON 源码' })).getByRole('textbox')
    // start 在 (1e308, 80)；a1 只给了 y=80，要从「最右一列之右」沿这一行向右找空位——1e308 + 250 还是 1e308
    fireEvent.change(textarea, {
      target: {
        value: JSON.stringify({
          nodes: [
            { id: 'start', type: 'START', x: 1e308, y: 80 },
            { id: 'a1', type: 'APPROVAL', name: '初审', assignee: { type: 'ROLE', value: 'ADMINS' }, y: 80 },
          ],
          edges: [{ from: 'start', to: 'a1' }],
        }),
      },
    })
    fireEvent.click(screen.getByRole('tab', { name: '可视化设计' }))
    await waitFor(() => expect(canvasFlow().nodes.map((n) => n.id)).toEqual(['start', 'a1']))
    expect(Number.isFinite(canvasFlow().nodes[1].x)).toBe(true)
  })
})
