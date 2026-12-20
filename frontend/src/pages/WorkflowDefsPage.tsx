import { useCallback, useEffect, useState } from 'react'
import { Button, Card, Input, Modal, Space, Table, Tabs, Tag, Typography, message } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { EditOutlined, EyeOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import { deployDef, fetchDefs, type WorkflowDef } from '../api/workflow'
import FlowDesigner, { buildDeployDefinition } from '../components/FlowDesigner'
import { autoLayout, nodeSize, parseDefinition, type FlowDef, type FlowNode } from '../flow/flowModel'
import { usePerm } from '../perm/PermContext'

// 审批人角色编码须与角色种子一致（auth V14 起 ADMIN 演进为 ADMINS）：按示例原样部署后，
// 任务的候选组就是这个编码——编码不存在时任务落到无人可见的候选组（ecr-review v1 角色漂移同族）
const EXAMPLE = `{
  "nodes": [
    {"id": "start", "type": "START"},
    {"id": "a1", "type": "APPROVAL", "name": "初审", "assignee": {"type": "ROLE", "value": "ADMINS"}},
    {"id": "end", "type": "END"}
  ],
  "edges": [
    {"from": "start", "to": "a1"}, {"from": "a1", "to": "end"}
  ]
}`

const EMPTY_FLOW: FlowDef = { nodes: [], edges: [] }

/** 补位用的网格：列距与行距同 autoLayout；外边距保证补位的节点不与既有节点贴在一起 */
const COL = 250
const ROW = 130
const GAP = 24
/** 两个坐标都没有的节点先在最右一列向下排，一列放满这么多行再换下一列 */
const ROWS_PER_COL = 12
/** 步进上限：既有坐标大到加一个列距都不再变化（手写 JSON 里的天文数字）时，循环也必须结束 */
const MAX_STEPS = 2000

/**
 * 进画布前的统一规则：定义缺布局坐标（手写 JSON / 不带坐标的示例）→ 补坐标。
 * 缺坐标的节点渲染在原点、拖不动也当不了连线落点（#94）；全部缺坐标时叠成一团，只有最后渲染的节点
 * 可见。四条进画布的路径（新建 / 行内部署新版本 / 只读预览 / JSON 源码切回）必须走同一条规则——
 * #94 只补了中间两条，新建与 JSON 两条由 v1.50 的契约层 e2e 翻出。
 * 全部缺坐标 → 分层自动布局；只是个别节点缺（在已有布局的定义里手写加节点）→ 缺哪个补哪个：
 * 有效的那个轴保留，缺的轴从最右一列 / 最上一行起按网格步进，跳过已被占的位置（节点包围盒加外边距
 * 相交即算占位——只给 x 的节点可能与既有节点同列同行），已有节点的手工布局不动（整体重排会把手工布局
 * 连同 JSON 文本一起改掉）。
 */
function toCanvasFlow(def: FlowDef): FlowDef {
  // 坐标只认有限数值：手写 JSON 里的 null / 数字字符串 / NaN 同样算缺（parseDefinition 原样透传，不做归一化）
  const coord = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  const ok = (n: FlowNode) => coord(n.x) && coord(n.y)
  const placed = def.nodes.filter(ok)
  if (placed.length === def.nodes.length) return def
  if (placed.length === 0) return autoLayout(def)
  const occupied = [...placed]
  const taken = (n: FlowNode, x: number, y: number) => {
    const { w, h } = nodeSize(n)
    return occupied.some((o) => {
      const size = nodeSize(o)
      return Math.abs(o.x! - x) < (size.w + w) / 2 + GAP && Math.abs(o.y! - y) < (size.h + h) / 2 + GAP
    })
  }
  const right = Math.max(...placed.map((n) => n.x as number)) + COL
  const top = Math.min(...placed.map((n) => n.y as number))
  const settle = (n: FlowNode): FlowNode => {
    let x = coord(n.x) ? n.x : right
    let y = coord(n.y) ? n.y : top
    let steps = 0
    if (coord(n.y) && !coord(n.x)) {
      while (taken(n, x, y) && steps++ < MAX_STEPS) x += COL   // 只给了 y：沿这一行向右找
    } else {
      let row = 0
      while (taken(n, x, y) && steps++ < MAX_STEPS) {
        if (coord(n.x) || ++row <= ROWS_PER_COL) y += ROW   // 只给了 x：只在这一列里向下找
        else { x += COL; y = top; row = 0 }                 // 都没给：换下一列
      }
    }
    const node = { ...n, x, y }
    occupied.push(node)
    return node
  }
  return { ...def, nodes: def.nodes.map((n) => (ok(n) ? n : settle(n))) }
}

/** 流程定义管理（M3 + 可视化设计器）：可视化/JSON 双模式部署 + 版本列表 + 只读预览 */
export default function WorkflowDefsPage() {
  // 部署走 workflow:manage（2026-11-29 五域审查：整页写入口此前只靠菜单遮挡）
  const canManage = usePerm().hasPerm('workflow:manage')
  const [defs, setDefs] = useState<WorkflowDef[]>([])
  const [loading, setLoading] = useState(false)
  // 部署弹窗（create = 新流程；edit = 基于既有版本部署新版本）
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'create' | 'edit'>('create')
  const [defKey, setDefKey] = useState('')
  const [name, setName] = useState('')
  const [flow, setFlow] = useState<FlowDef>(EMPTY_FLOW)
  const [jsonText, setJsonText] = useState('')
  const [activeTab, setActiveTab] = useState<'design' | 'json'>('design')
  const [deploying, setDeploying] = useState(false)
  // 只读预览弹窗
  const [preview, setPreview] = useState<{ title: string; flow: FlowDef } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setDefs(await fetchDefs())
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const openCreate = () => {
    setMode('create')
    setDefKey('')
    setName('')
    setFlow(toCanvasFlow(parseDefinition(EXAMPLE).def ?? EMPTY_FLOW))
    setJsonText('')
    setActiveTab('design')
    setOpen(true)
  }

  const openEdit = (def: WorkflowDef) => {
    const parsed = parseDefinition(def.definition)
    if (!parsed.def) {
      message.error(`定义解析失败：${parsed.error}`)
      return
    }
    setMode('edit')
    setDefKey(def.defKey)
    setName(def.name)
    setFlow(toCanvasFlow(parsed.def))
    setJsonText('')
    setActiveTab('design')
    setOpen(true)
  }

  const openPreview = (def: WorkflowDef) => {
    const parsed = parseDefinition(def.definition)
    if (!parsed.def) {
      message.error(`定义解析失败：${parsed.error}`)
      return
    }
    setPreview({
      title: `${def.defKey} v${def.version} · ${def.name}`,
      flow: toCanvasFlow(parsed.def),
    })
  }

  // Tab 切换时双向同步：设计器 ↔ JSON 文本
  const onTabChange = (key: string) => {
    if (key === 'json') {
      setJsonText(JSON.stringify(flow, null, 2))
      setActiveTab('json')
    } else {
      const parsed = parseDefinition(jsonText)
      if (!parsed.def) {
        message.error(`JSON 解析失败：${parsed.error}`)
        return
      }
      setFlow(toCanvasFlow(parsed.def))
      setActiveTab('design')
    }
  }

  const deploy = async () => {
    const { json, errors } = buildDeployDefinition(flow)
    if (errors.length) {
      message.error(`${errors[0]}${errors.length > 1 ? `（共 ${errors.length} 项）` : ''}`)
      return
    }
    setDeploying(true)
    try {
      const def = await deployDef({ defKey: defKey.trim(), name: name.trim(), definition: json! })
      message.success(`部署成功：${def.defKey} v${def.version}`)
      setOpen(false)
      load()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '部署失败')
    } finally {
      setDeploying(false)
    }
  }
  const columns: ColumnsType<WorkflowDef> = [
    { title: '流程键', dataIndex: 'defKey', width: 160 },
    { title: '名称', dataIndex: 'name' },
    { title: '版本', dataIndex: 'version', width: 80, render: (v: number) => <Tag>v{v}</Tag> },
    { title: '状态', dataIndex: 'status', width: 110, render: (s: string) => <Tag color="green">{s}</Tag> },
    {
      title: '操作', width: 190,
      render: (_, def) => (
        <Space>
          <a onClick={() => openPreview(def)}><EyeOutlined /> 查看</a>
          {/* 行内部署同按 workflow:manage 门控（2026-11-30 子代理审查：仅顶部按钮门控漏了行内入口） */}
          <a style={canManage ? undefined : { color: '#bbb', pointerEvents: 'none' }} onClick={() => { if (canManage) void openEdit(def) }}><EditOutlined /> 部署新版本</a>
        </Space>
      ),
    },
  ]

  return (
    <Card
      title={<Typography.Text strong>流程定义</Typography.Text>}
      extra={
        <Space>
          <Button icon={<ReloadOutlined />} onClick={load} />
          <Button type="primary" icon={<PlusOutlined />} disabled={!canManage} onClick={openCreate}>部署新流程</Button>
        </Space>
      }
    >
      <Table<WorkflowDef> rowKey="id" columns={columns} dataSource={defs} loading={loading}
        pagination={false} size="middle" />
      <Modal
        title={mode === 'create' ? '部署流程定义' : `部署新版本：${defKey}`}
        open={open} onOk={deploy} onCancel={() => setOpen(false)} width={960}
        // 不用 confirmLoading：它在加载期间连关闭 / 取消 / Esc 一并忽略（请求卡住时弹窗关不掉）。
        // 转圈走 okButtonProps.loading 并延迟 300ms 出：服务端很快就拒了（审批人写错、结构校验不过）时
        // 按钮只亮一瞬，antd 加载图标的入场动画还没真正开始就被打断，之后停在「离场中」再也不退
        // （真实浏览器实测：图标节点常驻，按钮的可访问名一直是「loading 部 署」）。
        // 延迟期间按钮靠 disabled 挡重复提交。注意对象写法的含义是「正在加载、延迟 300ms 才出转圈」，
        // 不在途时要显式给 false——常驻传 { delay } 的话按钮 300ms 后永久 loading（探针实测）
        okText="部署" cancelText="取消"
        okButtonProps={{
          disabled: deploying || !defKey.trim() || !name.trim(),
          loading: deploying ? { delay: 300 } : false,
        }}
      >
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          <Space>
            <Input
              placeholder="流程键（如 part-release）" value={defKey} style={{ width: 240 }}
              disabled={mode === 'edit'}
              onChange={(e) => setDefKey(e.target.value)} />
            <Input placeholder="流程名称" value={name} style={{ width: 240 }}
              onChange={(e) => setName(e.target.value)} />
          </Space>
          <Tabs activeKey={activeTab} onChange={onTabChange} items={[
            {
              key: 'design', label: '可视化设计',
              children: (
                <>
                  <FlowDesigner value={flow} onChange={setFlow} height={480} />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    拖拽移动节点；从节点右侧圆点拖出连线；点击节点/连线在右侧面板编辑；滚轮缩放、空白处拖动平移。部署即新版本，在途实例按启动时快照执行。
                  </Typography.Text>
                </>
              ),
            },
            {
              key: 'json', label: 'JSON 源码',
              children: (
                <>
                  <Input.TextArea
                    rows={18} value={jsonText} onChange={(e) => setJsonText(e.target.value)}
                    style={{ fontFamily: 'monospace', fontSize: 12 }}
                  />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    切回「可视化设计」时解析此 JSON 并载入画布。节点类型：START / APPROVAL（assignee: USER|ROLE|USERS）/ CONDITION（rules[].to 分支路由）/ END；x/y 为设计器布局坐标。
                  </Typography.Text>
                </>
              ),
            },
          ]} />
        </Space>
      </Modal>
      <Modal
        title={preview?.title} open={!!preview} onCancel={() => setPreview(null)} width={960}
        footer={<Button type="primary" onClick={() => setPreview(null)}>关闭</Button>}
      >
        {preview && <FlowDesigner value={preview.flow} onChange={() => {}} readOnly height={520} />}
      </Modal>
    </Card>
  )
}
