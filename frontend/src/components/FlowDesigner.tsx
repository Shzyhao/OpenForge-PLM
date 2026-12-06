import { useEffect, useRef, useState } from 'react'
import {
  Button, Divider, Drawer, Input, Modal, Popconfirm, Space, Tag, Typography, message,
} from 'antd'
import {
  ClearOutlined, DeleteOutlined, ExpandOutlined, PartitionOutlined, PlusOutlined,
  ZoomInOutlined, ZoomOutOutlined,
} from '@ant-design/icons'
import {
  NODE_TYPE_META, autoLayout, nodeLabel, nodeSize, newNodeId,
  toDefinitionJson, validateFlow, visualEdges,
  type FlowDef, type FlowNode, type NodeType,
} from '../flow/flowModel'
import { behaviorOf, WORKFLOW_NODE_TYPES, type NodeBehavior } from '../flow/nodeTypes'
import { NODE_PANEL_SLOTS } from '../flow/propertyPanels'

interface Props {
  value: FlowDef
  onChange: (next: FlowDef) => void
  readOnly?: boolean
  height?: number
  /** 工具栏可新增的节点类型（默认工作流全集；编排画布传自有类型集） */
  nodeTypes?: NodeType[]
}

type View = { tx: number; ty: number; k: number }
type Selection = { kind: 'node'; id: string } | { kind: 'edge'; key: string } | null
type Interaction =
  | { kind: 'drag'; id: string; offX: number; offY: number }
  | { kind: 'connect'; from: string; via?: 'branch' }
  | { kind: 'pan'; sx: number; sy: number; tx: number; ty: number }

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** 三次贝塞尔中点（label 锚点） */
function bezierMid(s: { x: number; y: number }, c1: { x: number; y: number },
  c2: { x: number; y: number }, t: { x: number; y: number }) {
  return {
    x: 0.125 * s.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * t.x,
    y: 0.125 * s.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * t.y,
  }
}

/**
 * 可视化流程设计器（自研 SVG 画布，零新增依赖）：
 * 拖拽移动 / 右侧圆点拖出连线 / 点选后在面板编辑属性 / 分层自动布局 / 滚轮缩放拖拽平移。
 * 条件节点的出口连线由分支规则渲染（expr 标注），保存时经 toDefinitionJson 规范化。
 */
export default function FlowDesigner({ value, onChange, readOnly = false, height = 520, nodeTypes }: Props) {
  const svgRef = useRef<SVGSVGElement>(null)
  const [view, setView] = useState<View>({ tx: 20, ty: 20, k: 1 })
  const viewRef = useRef(view)
  viewRef.current = view
  const [selected, setSelected] = useState<Selection>(null)
  const [connectPos, setConnectPos] = useState<{ x: number; y: number } | null>(null)
  const [ruleModal, setRuleModal] = useState<{ from: string; to: string; expr: string } | null>(null)
  const interRef = useRef<Interaction | null>(null)
  // 默认取注册表的工作流节点集（此前此处重复写了一份字面量，注册表常量反而零引用）
  const toolbarTypes: NodeType[] = nodeTypes ?? WORKFLOW_NODE_TYPES

  const nodesById = new Map(value.nodes.map((n) => [n.id, n]))
  const selNode = selected?.kind === 'node' ? nodesById.get(selected.id) ?? null : null
  const selEdge = selected?.kind === 'edge'
    ? visualEdges(value).find((e) => e.key === selected.key) ?? null
    : null

  const toWorld = (clientX: number, clientY: number) => {
    const rect = svgRef.current!.getBoundingClientRect()
    const v = viewRef.current
    return { x: (clientX - rect.left - v.tx) / v.k, y: (clientY - rect.top - v.ty) / v.k }
  }

  // ===== 画布指针交互 =====
  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    const el = e.target as Element
    const handleId = el.getAttribute('data-handle-id')
    const branchHandleId = el.getAttribute('data-branch-handle-id')
    const nodeId = el.getAttribute('data-node-id')
    const edgeKey = el.getAttribute('data-edge-key')
    // capture 失败（合成事件/指针已释放）不应中断交互——后续 move 仅在捕获成功时有精确跟随
    try {
      svgRef.current?.setPointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
    if (!readOnly && branchHandleId) {
      interRef.current = { kind: 'connect', from: branchHandleId, via: 'branch' }
      setConnectPos(toWorld(e.clientX, e.clientY))
      return
    }
    if (!readOnly && handleId) {
      interRef.current = { kind: 'connect', from: handleId }
      setConnectPos(toWorld(e.clientX, e.clientY))
      return
    }
    if (nodeId) {
      if (readOnly) {
        setSelected({ kind: 'node', id: nodeId })
        return
      }
      const n = nodesById.get(nodeId)
      const w = toWorld(e.clientX, e.clientY)
      if (n && n.x !== undefined && n.y !== undefined) {
        interRef.current = { kind: 'drag', id: nodeId, offX: w.x - n.x, offY: w.y - n.y }
      }
      setSelected({ kind: 'node', id: nodeId })
      return
    }
    if (edgeKey) {
      setSelected({ kind: 'edge', key: edgeKey })
      return
    }
    setSelected(null)
    // 空白处按下：平移画布（只读预览同样支持）
    const v = viewRef.current
    interRef.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, tx: v.tx, ty: v.ty }
  }

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const it = interRef.current
    if (!it) return
    if (it.kind === 'pan') {
      setView((v) => ({ ...v, tx: it.tx + e.clientX - it.sx, ty: it.ty + e.clientY - it.sy }))
    } else if (it.kind === 'connect') {
      setConnectPos(toWorld(e.clientX, e.clientY))
    } else {
      const w = toWorld(e.clientX, e.clientY)
      onChange({
        ...value,
        nodes: value.nodes.map((n) => (n.id === it.id
          ? { ...n, x: Math.round(w.x - it.offX), y: Math.round(w.y - it.offY) } : n)),
      })
    }
  }

  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const it = interRef.current
    interRef.current = null
    if (it?.kind !== 'connect') return
    setConnectPos(null)
    const w = toWorld(e.clientX, e.clientY)
    const hit = [...value.nodes].reverse().find((n) => {
      const { w: bw, h: bh } = nodeSize(n)
      return n.x !== undefined && n.y !== undefined
        && Math.abs(w.x - n.x) <= bw / 2 && Math.abs(w.y - n.y) <= bh / 2
    })
    if (hit) applyConnect(it.from, hit.id, it.via)
  }

  // 滚轮缩放（以光标为中心；React 合成 onWheel 为 passive，需原生监听才能 preventDefault）
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = svg.getBoundingClientRect()
      const cx = e.clientX - rect.left
      const cy = e.clientY - rect.top
      setView((v) => {
        const k = clamp(v.k * (e.deltaY < 0 ? 1.1 : 0.9), 0.4, 2)
        return { k, tx: cx - ((cx - v.tx) / v.k) * k, ty: cy - ((cy - v.ty) / v.k) * k }
      })
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [])

  // Delete 键删除选中节点/连线（输入框聚焦时除外）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (readOnly || !selected || (e.key !== 'Delete' && e.key !== 'Backspace')) return
      const tag = (document.activeElement?.tagName ?? '').toUpperCase()
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      e.preventDefault()
      removeSelected()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, readOnly, value])

  // ===== 模型变更 =====
  const patchNode = (id: string, patch: Partial<FlowNode>) =>
    onChange({ ...value, nodes: value.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) })

  const applyConnect = (fromId: string, toId: string, via?: 'branch') => {
    if (fromId === toId) return
    const from = nodesById.get(fromId)
    const to = nodesById.get(toId)
    if (!from || !to) return
    const fromBehavior: NodeBehavior = behaviorOf(from.type)
    if (!behaviorOf(to.type).canBeConnectTarget) {
      message.warning(`「${behaviorOf(to.type).label}」节点不能作为连线的目标`)
      return
    }
    if (via === 'branch' || fromBehavior.connectViaRuleModal) {
      if (via === 'branch' && fromBehavior.ruleTargetCheck) {
        const err = fromBehavior.ruleTargetCheck(to)
        if (err) {
          message.warning(err)
          return
        }
      }
      setRuleModal({ from: fromId, to: toId, expr: '' })
      return
    }
    if (!fromBehavior.hasOutgoingEdge) {
      message.warning(`「${fromBehavior.label}」节点没有出边`)
      return
    }
    onChange({ ...value, edges: [...value.edges.filter((e) => e.from !== fromId), { from: fromId, to: toId }] })
  }

  const confirmRuleModal = () => {
    if (!ruleModal) return
    const from = nodesById.get(ruleModal.from)
    if (!from) return
    const expr = ruleModal.expr.trim()
    if (!expr && (from.rules ?? []).some((r) => !r.expr?.trim() && r.to !== ruleModal.to)) {
      message.warning('该节点已存在默认分支（表达式留空），默认分支只能有一个')
      return
    }
    const rules = (from.rules ?? []).filter((r) => r.to !== ruleModal.to)
    rules.push(expr ? { expr, to: ruleModal.to } : { to: ruleModal.to })
    patchNode(ruleModal.from, { rules })
    setRuleModal(null)
    setSelected({ kind: 'node', id: ruleModal.from })
  }

  const removeSelected = () => {
    if (!selected) return
    if (selected.kind === 'node') {
      onChange({
        nodes: value.nodes.filter((n) => n.id !== selected.id).map((n) => {
          const cleaned = behaviorOf(n.type).onNodeRemoved?.(n, selected.id) ?? {}
          return Object.keys(cleaned).length ? { ...n, ...cleaned } : n
        }),
        edges: value.edges.filter((e) => e.from !== selected.id && e.to !== selected.id),
      })
    } else {
      const ve = visualEdges(value).find((x) => x.key === selected.key)
      if (ve) {
        if (ve.kind === 'rule') {
          const from = nodesById.get(ve.from)
          const idx = Number(ve.key.split('-')[2])
          if (from?.rules) patchNode(ve.from, { rules: from.rules.filter((_, i) => i !== idx) })
        } else {
          onChange({ ...value, edges: value.edges.filter((e) => !(e.from === ve.from && e.to === ve.to)) })
        }
      }
    }
    setSelected(null)
  }

  const addNode = (type: NodeType) => {
    const svg = svgRef.current
    const rect = svg?.getBoundingClientRect()
    const v = viewRef.current
    const cx = rect ? (rect.width / 2 - v.tx) / v.k : 200
    const cy = rect ? (rect.height / 2 - v.ty) / v.k : 160
    const id = newNodeId(value, type)
    const node: FlowNode = {
      id, type,
      ...behaviorOf(type).defaults?.(value, id),
      x: Math.round(cx + (Math.random() * 60 - 30)),
      y: Math.round(cy + (Math.random() * 40 - 20)),
    }
    onChange({ nodes: [...value.nodes, node], edges: value.edges })
    setSelected({ kind: 'node', id })
  }

  const fitView = () => {
    const svg = svgRef.current
    if (!svg || value.nodes.length === 0) return
    const xs = value.nodes.filter((n) => n.x !== undefined).map((n) => n.x!)
    const ys = value.nodes.filter((n) => n.y !== undefined).map((n) => n.y!)
    if (!xs.length) return
    const minX = Math.min(...xs) - 120
    const maxX = Math.max(...xs) + 120
    const minY = Math.min(...ys) - 80
    const maxY = Math.max(...ys) + 80
    const rect = svg.getBoundingClientRect()
    const k = clamp(Math.min(rect.width / (maxX - minX), rect.height / (maxY - minY), 1.2), 0.4, 1.2)
    setView({ k, tx: (rect.width - (minX + maxX) * k) / 2, ty: (rect.height - (minY + maxY) * k) / 2 })
  }

  // ===== 渲染几何 =====
  const anchor = (n: FlowNode, side: 'right' | 'left') => {
    const { w } = nodeSize(n)
    return { x: (n.x ?? 0) + (side === 'right' ? w / 2 : -w / 2), y: n.y ?? 0 }
  }

  // startDy：分支锚点连线自橙色锚点（右下）出发，与主线出边在起点处错开
  const edgePath = (from: FlowNode, to: FlowNode, startDy = 0): { d: string; mid: { x: number; y: number } } => {
    const forward = (to.x ?? 0) > (from.x ?? 0)
    const { w } = nodeSize(from)
    const s = { x: (from.x ?? 0) + (forward ? w / 2 : -w / 2), y: (from.y ?? 0) + startDy }
    const t = anchor(to, forward ? 'left' : 'right')
    let c1: { x: number; y: number }
    let c2: { x: number; y: number }
    if (forward) {
      const dx = Math.max(50, Math.abs(t.x - s.x) / 2)
      c1 = { x: s.x + dx, y: s.y }
      c2 = { x: t.x - dx, y: t.y }
    } else {
      c1 = { x: s.x - 70, y: s.y + 90 }
      c2 = { x: t.x + 70, y: t.y + 90 }
    }
    return { d: `M ${s.x} ${s.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${t.x} ${t.y}`, mid: bezierMid(s, c1, c2, t) }
  }

  const vEdges = visualEdges(value)
  const connectFrom = interRef.current?.kind === 'connect'
    ? nodesById.get((interRef.current as { from: string }).from) : null

  const errors = validateFlow(value)

  // ===== 属性面板 =====
  const drawerNode = selNode
  const panelSlot = drawerNode ? NODE_PANEL_SLOTS[drawerNode.type] : null
  // 插槽可能是含 hooks 的组件（如 STEP 面板）——必须以 JSX 元素渲染而非直接调用
  const PanelSlot = panelSlot as unknown as
    ((props: { node: FlowNode; def: FlowDef; readOnly: boolean; patch: (id: string, patch: Partial<FlowNode>) => void }) => React.ReactElement | null) | null

  return (
    <div>
      {!readOnly && (
        <div style={{ marginBottom: 8, display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
          <Space size={4} wrap>
            <span style={{ color: '#8c8c8c', fontSize: 12 }}>新增：</span>
            {toolbarTypes.map((t) => (
              <Button key={t} size="small" icon={<PlusOutlined />} onClick={() => addNode(t)}>
                {NODE_TYPE_META[t].label}
              </Button>
            ))}
          </Space>
          <Divider type="vertical" />
          <Space size={4} wrap>
            <Button size="small" icon={<PartitionOutlined />} onClick={() => onChange(autoLayout(value))}>自动布局</Button>
            <Popconfirm title="清空画布？" onConfirm={() => { onChange({ nodes: [], edges: [] }); setSelected(null) }}>
              <Button size="small" icon={<ClearOutlined />} danger>清空</Button>
            </Popconfirm>
          </Space>
          <Divider type="vertical" />
          <Space size={4}>
            <Button size="small" icon={<ZoomOutOutlined />} onClick={() => setView((v) => ({ ...v, k: clamp(v.k * 0.85, 0.4, 2) }))} />
            <Typography.Text type="secondary" style={{ fontSize: 12, width: 42, textAlign: 'center' }}>
              {Math.round(view.k * 100)}%
            </Typography.Text>
            <Button size="small" icon={<ZoomInOutlined />} onClick={() => setView((v) => ({ ...v, k: clamp(v.k * 1.15, 0.4, 2) }))} />
            <Button size="small" icon={<ExpandOutlined />} onClick={fitView} title="适应画布" />
          </Space>
          <Divider type="vertical" />
          <Typography.Text type={errors.length ? 'danger' : 'secondary'} style={{ fontSize: 12 }}>
            {errors.length ? `${errors.length} 项待完善（部署前校验）` : '结构完整 ✓'}
          </Typography.Text>
        </div>
      )}
      <svg
        ref={svgRef}
        data-testid="flow-designer"
        style={{
          width: '100%', height, border: '1px solid #f0f0f0', borderRadius: 8,
          background: '#fafafa', cursor: readOnly ? 'grab' : 'default', display: 'block',
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      >
        <defs>
          <pattern id="of-grid" width="24" height="24" patternUnits="userSpaceOnUse">
            <path d="M 24 0 L 0 0 0 24" fill="none" stroke="#f0f0f0" strokeWidth="1" />
          </pattern>
          {[['#8c8c8c', 'gray'], ['#fa8c16', 'orange'], ['#1677ff', 'blue']].map(([color, id]) => (
            <marker key={id} id={`of-arrow-${id}`} viewBox="0 0 10 10" refX="9" refY="5"
              markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill={color} />
            </marker>
          ))}
        </defs>
        <g transform={`translate(${view.tx} ${view.ty}) scale(${view.k})`}>
          <rect x={-2000} y={-2000} width={6000} height={5000} fill="url(#of-grid)" />
          {vEdges.map((ve) => {
            const from = nodesById.get(ve.from)
            const to = nodesById.get(ve.to)
            if (!from || !to || from.x === undefined || to.x === undefined) return null
            const { d, mid } = edgePath(from, to,
              ve.kind === 'rule' && behaviorOf(from.type).branchAnchor ? 16 : 0)
            const active = selected?.kind === 'edge' && selected.key === ve.key
            const color = ve.kind === 'rule' ? '#fa8c16' : '#8c8c8c'
            return (
              <g key={ve.key}>
                <path d={d} data-edge-key={ve.key} fill="none" stroke="transparent" strokeWidth={16}
                  style={{ cursor: 'pointer' }} />
                <path d={d} fill="none" stroke={active ? '#1677ff' : color}
                  strokeWidth={active ? 2.5 : 1.5} markerEnd={`url(#of-arrow-${active ? 'blue' : ve.kind === 'rule' ? 'orange' : 'gray'})`}
                  style={{ pointerEvents: 'none' }} />
                {ve.label && (
                  <g style={{ pointerEvents: 'none' }}>
                    <rect x={mid.x - ve.label.length * 5.6 - 4} y={mid.y - 9}
                      width={ve.label.length * 11.2 + 8} height={18} rx={3}
                      fill="#fff" opacity={0.92} stroke={active ? '#1677ff' : '#fa8c16'} strokeWidth={0.5} />
                    <text x={mid.x} y={mid.y + 4} textAnchor="middle" fontSize={11}
                      fill={ve.label === '默认' ? '#fa8c16' : '#595959'}>{ve.label}</text>
                  </g>
                )}
              </g>
            )
          })}
          {value.nodes.map((n) => {
            const { w, h } = nodeSize(n)
            const x = n.x ?? 0
            const y = n.y ?? 0
            const behavior = behaviorOf(n.type)
            const meta = NODE_TYPE_META[n.type]
            const active = selected?.kind === 'node' && selected.id === n.id
            const subtitle = behavior.summary?.(n)
            const summaryDanger = n.type === 'APPROVAL' && !n.assignee?.type
            return (
              <g key={n.id} data-node-id={n.id} style={{ cursor: readOnly ? 'grab' : 'move' }}>
                {active && <rect x={x - w / 2 - 4} y={y - h / 2 - 4} width={w + 8} height={h + 8}
                  rx={12} fill="none" stroke="#1677ff" strokeWidth={1} strokeDasharray="4 3" />}
                {behavior.small
                  ? <rect data-node-id={n.id} x={x - w / 2} y={y - h / 2} width={w} height={h} rx={22}
                    fill="#fff" stroke={meta.color} strokeWidth={active ? 2.5 : 1.5} />
                  : <rect data-node-id={n.id} x={x - w / 2} y={y - h / 2} width={w} height={h} rx={10}
                    fill="#fff" stroke={meta.color} strokeWidth={active ? 2.5 : 1.5} />}
                <text data-node-id={n.id} x={x} y={behavior.small ? y + 5 : y - 6}
                  textAnchor="middle" fontSize={behavior.small ? 13 : 14} fontWeight={600} fill="#262626"
                  style={{ pointerEvents: 'none' }}>
                  {nodeLabel(n)}
                </text>
                {!behavior.small && subtitle !== undefined && (
                  <text data-node-id={n.id} x={x} y={y + 14} textAnchor="middle" fontSize={11}
                    fill={summaryDanger ? '#cf1322' : '#8c8c8c'}
                    style={{ pointerEvents: 'none' }}>
                    {subtitle}
                  </text>
                )}
                {!readOnly && behavior.hasOutgoingEdge && (
                  <circle data-handle-id={n.id} cx={x + w / 2} cy={y} r={6}
                    fill="#fff" stroke="#1677ff" strokeWidth={1.5} style={{ cursor: 'crosshair' }} />
                )}
                {!readOnly && behavior.branchAnchor && (
                  <circle data-branch-handle-id={n.id} cx={x + w / 2} cy={y + 16} r={6}
                    fill="#fff" stroke="#fa8c16" strokeWidth={1.5} style={{ cursor: 'crosshair' }} />
                )}
              </g>
            )
          })}
          {connectFrom && connectPos && (() => {
            const it = interRef.current
            const fromBranch = it?.kind === 'connect' && it.via === 'branch'
              && behaviorOf(connectFrom.type).branchAnchor
            return (
              <line
                x1={anchor(connectFrom, 'right').x} y1={(connectFrom.y ?? 0) + (fromBranch ? 16 : 0)}
                x2={connectPos.x} y2={connectPos.y}
                stroke="#1677ff" strokeWidth={1.5} strokeDasharray="6 4"
              />
            )
          })()}
        </g>
      </svg>

      <Drawer
        title={selNode ? '节点属性' : '连线'}
        width={360}
        open={!!selected}
        onClose={() => setSelected(null)}
        destroyOnClose
      >
        {selNode && (
          <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <Space>
              <Tag color={NODE_TYPE_META[selNode.type].color}>{NODE_TYPE_META[selNode.type].label}</Tag>
              <Typography.Text code>{selNode.id}</Typography.Text>
            </Space>
            {panelSlot && (
              <label style={{ display: 'block' }}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>节点名称</Typography.Text>
                <Input value={selNode.name ?? ''} disabled={readOnly}
                  placeholder={NODE_TYPE_META[selNode.type].label}
                  onChange={(e) => patchNode(selNode.id, { name: e.target.value })} />
              </label>
            )}
            {panelSlot && PanelSlot && <PanelSlot node={selNode} def={value} readOnly={readOnly} patch={patchNode} />}
            {!readOnly && (
              <Popconfirm title={`删除节点「${nodeLabel(selNode)}」及其关联连线？`} onConfirm={removeSelected}>
                <Button danger icon={<DeleteOutlined />}>删除节点</Button>
              </Popconfirm>
            )}
          </Space>
        )}
        {selEdge && (
          <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <Typography.Text>
              {nodesById.get(selEdge.from) ? nodeLabel(nodesById.get(selEdge.from)!) : selEdge.from}
              {' → '}
              {nodesById.get(selEdge.to) ? nodeLabel(nodesById.get(selEdge.to)!) : selEdge.to}
            </Typography.Text>
            {selEdge.kind === 'rule' && <Tag color="orange">条件分支：{selEdge.label}</Tag>}
            {selEdge.kind === 'rule' && !readOnly && (() => {
              const from = nodesById.get(selEdge.from)
              const idx = Number(selEdge.key.split('-')[2])
              const rules = from?.rules ?? []
              if (!from || !rules[idx]) return null
              return (
                <label style={{ display: 'block' }}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    分支表达式（留空 = 默认分支）
                  </Typography.Text>
                  <Input value={rules[idx].expr ?? ''} placeholder="SpEL 表达式"
                    onChange={(e) => {
                      const next = [...rules]
                      next[idx] = { ...rules[idx], expr: e.target.value }
                      patchNode(selEdge.from, { rules: next })
                    }} />
                </label>
              )
            })()}
            {!readOnly && <Button danger icon={<DeleteOutlined />} onClick={removeSelected}>删除连线</Button>}
          </Space>
        )}
      </Drawer>

      <Modal
        title="条件分支表达式"
        open={!!ruleModal}
        onOk={confirmRuleModal}
        onCancel={() => setRuleModal(null)}
        okText="确定"
        cancelText="取消"
        destroyOnClose
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          目标：{ruleModal ? nodeLabel(nodesById.get(ruleModal.to) ?? ({ id: ruleModal.to } as FlowNode)) : ''}
          。{ruleModal
            ? behaviorOf(nodesById.get(ruleModal.from)?.type ?? 'START').ruleModalHint
            ?? '表达式留空 = 默认分支（兜底）；填写 SpEL 表达式（如 #amount > 1000）。'
            : ''}
        </Typography.Paragraph>
        <Input value={ruleModal?.expr ?? ''} autoFocus placeholder="留空作为默认分支，或输入 SpEL"
          onChange={(e) => setRuleModal((m) => (m ? { ...m, expr: e.target.value } : m))} />
      </Modal>
    </div>
  )
}

/** 供页面部署使用的便捷封装：规范化 + 校验一体 */
export function buildDeployDefinition(def: FlowDef): { json?: string; errors: string[] } {
  const errors = validateFlow(def)
  if (errors.length) return { errors }
  return { json: toDefinitionJson(def), errors: [] }
}
