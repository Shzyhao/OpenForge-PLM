import { useCallback, useEffect, useRef, useState, type Key } from 'react'
import {
  Button, Card, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Table, Tag, Tree,
  Typography, message,
} from 'antd'
import type { TableColumnsType } from 'antd'
import { PlusOutlined, SearchOutlined } from '@ant-design/icons'
import {
  BOM_STATE_LABELS, BOM_USAGE_TYPE_LABELS, BomHeader, BomLineView, BomSubstituteView,
  VALIDITY_LABELS,
  addBomLine, addBomSubstitute, fetchBom, fetchBomLines, fetchParts, removeBomLine,
  removeBomSubstitute, reviseBom, updateBomSubstitute,
} from '../api/material'
import { BomExpandNode } from '../api/material'
import { get } from '../api/client'
import { usePerm } from '../perm/PermContext'
import { useNavigate } from 'react-router-dom'

const USAGE_TAG_COLORS: Record<string, string> = { NORMAL: 'default', ALTERNATE: 'orange', OPTIONAL: 'blue' }

/** 已发布物料远程搜索选择（D7：草稿件不可被 BOM 引用） */
function PartSelect(props: { value?: number; onChange?: (v: number) => void; placeholder?: string }) {
  const [options, setOptions] = useState<{ label: string; value: number }[]>([])
  const [loading, setLoading] = useState(false)
  // 请求序号：聚焦（不带关键字）与每次输入各发一次请求，先发的慢响应回来时不得覆盖后发请求的选项
  const searchSeq = useRef(0)
  const search = useCallback(async (kw?: string) => {
    const seq = ++searchSeq.current
    setLoading(true)
    try {
      const page = await fetchParts({ page: 1, pageSize: 20, name: kw || undefined, lifecycleState: 'RELEASED' })
      if (seq !== searchSeq.current) return   // 期间又发过请求：本次响应已过期
      setOptions(page.list.map(p => ({ label: `${p.partNumber} ${p.name}`, value: p.id })))
    } finally {
      if (seq === searchSeq.current) setLoading(false)
    }
  }, [])
  return (
    <Select
      showSearch allowClear filterOption={false} loading={loading}
      value={props.value} onChange={props.onChange} placeholder={props.placeholder}
      onSearch={kw => search(kw)} onFocus={() => search()} options={options} style={{ minWidth: 240 }}
    />
  )
}

interface AntTreeNode {
  title: React.ReactNode
  key: string
  children?: AntTreeNode[]
}

function toTree(node: BomExpandNode, path: string): AntTreeNode {
  const key = `${path}/${node.partNumber}×${node.quantity}`
  const validityTag = node.validityStatus && node.validityStatus !== 'VALID'
    ? <Tag color={VALIDITY_LABELS[node.validityStatus]?.color ?? 'default'} style={{ marginLeft: 8 }}>
        {VALIDITY_LABELS[node.validityStatus]?.label ?? node.validityStatus}
      </Tag>
    : null
  const subChildren: AntTreeNode[] = (node.substitutes ?? []).map((s, i) => ({
    key: `${key}#sub${i}`,
    title: (
      <span>
        <Tag color="orange">替代#{s.priority}</Tag>
        {s.partNumber} — {s.name}
        <Typography.Text type="secondary"> ×系数{s.qtyCoefficient}</Typography.Text>
      </span>
    ),
  }))
  return {
    title: (
      <span>
        {node.partNumber} — {node.name}
        <Typography.Text type="secondary"> ×{node.quantity}</Typography.Text>
        {validityTag}
      </span>
    ),
    key,
    children: [...node.children.map(c => toTree(c, key)), ...subChildren],
  }
}

/** 展开树（多层结构 + 替代件标注）：与行清单同属一个 BOM，行/替代组变更后随行清单一起刷新。 */
async function fetchTree(bomId: number): Promise<AntTreeNode[]> {
  const root = await get<BomExpandNode>(`/api/v1/boms/expand?bomId=${bomId}&level=10`)
  return [toTree(root, '')]
}

/** 所有含子节点的节点 key——受控展开用：`defaultExpandAll` 只在首次挂载生效，之后行变更新增的节点与
 *  再次查询带来的多层结构都会默认收起（v1.47 e2e 实锤：加行后树上有子节点却不展开）。 */
function parentKeys(nodes: AntTreeNode[]): Key[] {
  return nodes.filter((n) => (n.children?.length ?? 0) > 0)
    .flatMap((n) => [n.key, ...parentKeys(n.children ?? [])])
}

const errorText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback)

/**
 * 替代组面板（行展开区）。每个展开行一个组件实例、各持各的表单实例——此前所有展开行与「编辑替代件」
 * 弹窗共用页面级同一个 Form 实例：多行同时展开时，任一面板的提交都落到最后挂载的那一行（在 A 行
 * 面板加替代件写进 B 行），且各面板已选值互相串显（v1.47 e2e 实锤）。
 */
function SubstitutePanel({ bomId, line, canManage, editable, onChanged, onRequestChange }: {
  bomId: number
  line: BomLineView
  canManage: boolean
  editable: boolean
  /** 替代组变更成功后刷新行清单与展开树 */
  onChanged: () => Promise<void>
  /** 已发布版的替代组调整入口（变更中心） */
  onRequestChange: (bomId: number, lineId: number) => void
}) {
  const [addForm] = Form.useForm<{ substitutePartId: number; priority?: number; qtyCoefficient?: number }>()
  const [editForm] = Form.useForm<{ priority?: number; qtyCoefficient?: number }>()
  const [editing, setEditing] = useState<BomSubstituteView | null>(null)
  const [savingAdd, setSavingAdd] = useState(false)
  const [savingEdit, setSavingEdit] = useState(false)
  const submitting = useRef(false)   // 防双击（审查 P2）

  // 打开编辑弹窗时回填该替代件的值（rc-field-form 在表单挂载前也写入 store，挂载后即显示）
  useEffect(() => {
    if (editing) editForm.setFieldsValue({ priority: editing.priority, qtyCoefficient: editing.qtyCoefficient })
  }, [editing, editForm])

  const add = async (values: { substitutePartId: number; priority?: number; qtyCoefficient?: number }) => {
    if (submitting.current) return
    submitting.current = true
    setSavingAdd(true)
    try {
      await addBomSubstitute(bomId, line.id, {
        substitutePartId: values.substitutePartId,
        priority: values.priority || undefined,
        qtyCoefficient: values.qtyCoefficient || undefined,
      })
      message.success('替代件已添加')
      addForm.resetFields()
      await onChanged()
    } catch (e) {
      message.error(errorText(e, '添加失败'))
    } finally {
      setSavingAdd(false)
      submitting.current = false
    }
  }

  const saveEdit = async () => {
    if (!editing || submitting.current) return
    submitting.current = true
    setSavingEdit(true)
    try {
      const values = await editForm.validateFields()
      await updateBomSubstitute(bomId, line.id, editing.id, {
        priority: values.priority ?? undefined,
        qtyCoefficient: values.qtyCoefficient ?? undefined,
      })
      message.success('替代件已更新')
      setEditing(null)
      await onChanged()
    } catch (e) {
      message.error(errorText(e, '更新失败'))
    } finally {
      setSavingEdit(false)
      submitting.current = false
    }
  }

  const remove = async (subId: number) => {
    try {
      await removeBomSubstitute(bomId, line.id, subId)
      message.success('替代件已移除')
      await onChanged()
    } catch (e) {
      message.error(errorText(e, '移除失败'))
    }
  }

  const columns: TableColumnsType<BomSubstituteView> = [
    { title: '优先级', dataIndex: 'priority', key: 'priority', width: 80 },
    { title: '件号', dataIndex: 'partNumber', key: 'partNumber', width: 140 },
    { title: '名称', dataIndex: 'name', key: 'name' },
    { title: '替代系数', dataIndex: 'qtyCoefficient', key: 'qtyCoefficient', width: 100 },
    ...(canManage && editable
      ? [{
          title: '操作', key: 'op', width: 120,
          render: (_: unknown, sub: BomSubstituteView) => (
            <Space>
              <Button size="small" onClick={() => setEditing(sub)}>编辑</Button>
              <Popconfirm title="确认移除该替代件？" onConfirm={() => remove(sub.id)}>
                <Button size="small" danger>删除</Button>
              </Popconfirm>
            </Space>
          ),
        }]
      : []),
  ]

  return (
    <div style={{ margin: '4px 0' }}>
      <Typography.Text strong style={{ display: 'block', marginBottom: 8 }}>
        替代组（{line.substitutes.length}）
      </Typography.Text>
      <Table rowKey="id" size="small" pagination={false}
        dataSource={line.substitutes} columns={columns} />
      {canManage && editable && (
        // Form name 作为字段 id 前缀：否则每个面板的输入框都叫 id="priority"，标签（for）会指向文档里第一个同名元素
        <Form name={`bom-sub-add-${line.id}`} form={addForm} layout="inline" style={{ marginTop: 12 }} onFinish={add}>
          <Form.Item name="substitutePartId" rules={[{ required: true, message: '选择替代件' }]}>
            <PartSelect placeholder="选择替代件（已发布）" />
          </Form.Item>
          <Form.Item name="priority">
            <InputNumber min={1} placeholder="优先级（空=组尾）" />
          </Form.Item>
          <Form.Item name="qtyCoefficient">
            <InputNumber min={0.0001} step={0.1} placeholder="系数（默认1）" />
          </Form.Item>
          <Form.Item>
            <Button type="primary" htmlType="submit" size="small" icon={<PlusOutlined />} loading={savingAdd}>
              添加替代件
            </Button>
          </Form.Item>
        </Form>
      )}
      {canManage && !editable && (
        <Button size="small" type="primary" ghost style={{ marginTop: 12 }} onClick={() => onRequestChange(bomId, line.id)}>
          发起替代变更
        </Button>
      )}

      <Modal title={editing ? `编辑替代件：${editing.partNumber}` : '编辑替代件'}
        open={!!editing} onOk={saveEdit} onCancel={() => setEditing(null)}
        confirmLoading={savingEdit} destroyOnClose okText="保存" cancelText="取消">
        <Form name={`bom-sub-edit-${line.id}`} form={editForm} layout="vertical">
          <Form.Item name="priority" label="优先级（小者优先）">
            <InputNumber min={1} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="qtyCoefficient" label="替代系数">
            <InputNumber min={0.0001} step={0.1} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  )
}

/** BOM 行管理（含替代组）与多层展开。草稿可编辑行/替代组；发布版可升版。 */
export default function BomPage() {
  const { hasPerm } = usePerm()
  const canManage = hasPerm('bom:manage')
  const navigate = useNavigate()

  const [bomId, setBomId] = useState<number | null>(null)
  const [bom, setBom] = useState<BomHeader | null>(null)
  const [lines, setLines] = useState<BomLineView[]>([])
  const [loading, setLoading] = useState(false)
  const [tree, setTree] = useState<AntTreeNode[]>([])
  // 树数据变化即全展开（等价于「每次都是首次挂载的 defaultExpandAll」）；两次数据变化之间用户可手动收起。
  // 展开键与树数据同批落（此前放在副作用里补设：每次数据变化都多一轮整页重渲染，还多一跳异步）
  const [expandedKeys, setExpandedKeys] = useState<Key[]>([])
  const applyTree = useCallback((nodes: AntTreeNode[]) => {
    setTree(nodes)
    setExpandedKeys(parentKeys(nodes))
  }, [])

  const [addLineOpen, setAddLineOpen] = useState(false)
  const creatingRef = useRef(false)   // 防双击（审查 P2）
  const [lineForm] = Form.useForm()

  const editable = bom?.lifecycleState === 'DRAFT'

  /**
   * 行/替代组变更后刷新行清单与展开树——同页两块展示必须是同一个 BOM 的同一状态（此前只刷新行清单，
   * 展开树停在变更前的结构直到再次查询）。域间独立：任一路失败不清空另一路已显示的数据。
   */
  const refreshAfterChange = useCallback(async (id: number) => {
    const [lineRows, treeNodes] = await Promise.allSettled([fetchBomLines(id), fetchTree(id)])
    if (lineRows.status === 'fulfilled') setLines(lineRows.value)
    if (treeNodes.status === 'fulfilled') applyTree(treeNodes.value)
    if (lineRows.status === 'rejected' || treeNodes.status === 'rejected') {
      message.warning('部分数据加载失败，请点击查询刷新')
    }
  }, [applyTree])

  const query = async () => {
    if (!bomId) return
    setLoading(true)
    try {
      // 域间独立加载（2026-11-28 审查实锤：Promise.all 一损俱损——展开树失败曾把整页清空且无法自救）
      const [header, lineRows, treeNodes] = await Promise.allSettled([
        fetchBom(bomId),
        fetchBomLines(bomId),
        fetchTree(bomId),
      ])
      setBom(header.status === 'fulfilled' ? header.value : null)
      setLines(lineRows.status === 'fulfilled' ? lineRows.value : [])
      applyTree(treeNodes.status === 'fulfilled' ? treeNodes.value : [])
      const failed = [header, lineRows, treeNodes].filter(r => r.status === 'rejected') as PromiseRejectedResult[]
      if (failed.length > 0) {
        message.warning(`部分数据加载失败：${failed[0].reason instanceof Error ? failed[0].reason.message : '请稍后重试'}`)
      }
    } finally {
      setLoading(false)
    }
  }

  const openAddLine = () => {
    lineForm.resetFields()
    setAddLineOpen(true)
  }

  const submitAddLine = async () => {
    if (!bom || creatingRef.current) return
    creatingRef.current = true
    try {
      await doAddLine()
    } finally {
      creatingRef.current = false
    }
  }

  const doAddLine = async () => {
    if (!bom) return
    const values = await lineForm.validateFields()
    try {
      await addBomLine(bom.id, {
        childPartId: values.childPartId,
        quantity: values.quantity,
        refDes: values.refDes || undefined,
        usageType: values.usageType || undefined,
      })
      message.success('行已添加')
      setAddLineOpen(false)
      await refreshAfterChange(bom.id)
    } catch (e) {
      message.error(errorText(e, '添加失败'))
    }
  }

  // 防重入靠 Popconfirm：onConfirm 直接接 async 函数，antd ActionButton 拿到返回的 Promise 后，
  // 在它结束前忽略后续「确定」点击、保持确认框不关（BomPage.test 有用例钉住这一前提——后端对重复升版
  // 按链尾重算版本号，两份新草稿都会留档且 BOM 没有删除入口）
  const submitRevise = async () => {
    if (!bom) return
    try {
      const next = await reviseBom(bom.id)
      message.success(`已升版 ${bom.version} → ${next.version}，新版为草稿`)
      // 页面整体切到新版本：BOM ID 输入框（受控）、头、行清单、展开树同为新 BOM
      setBomId(next.id)
      setBom(next)
      await refreshAfterChange(next.id)
    } catch (e) {
      message.error(errorText(e, '升版失败'))
    }
  }

  const lineColumns: TableColumnsType<BomLineView> = [
    { title: '行号', dataIndex: 'position', key: 'position', width: 64 },
    { title: '子件件号', dataIndex: 'childPartNumber', key: 'childPartNumber', width: 140 },
    { title: '名称', dataIndex: 'childPartName', key: 'childPartName' },
    { title: '数量', dataIndex: 'quantity', key: 'quantity', width: 90 },
    { title: '位号', dataIndex: 'refDes', key: 'refDes', width: 140, render: v => v ?? '-' },
    {
      title: '有效期', key: 'validity', width: 190,
      render: (_, line) => (
        <Space size={6}>
          <span style={{ fontSize: 12 }}>
            {line.effectiveFrom ?? '—'} ~ {line.effectiveTo ?? '—'}
          </span>
          <Tag color={VALIDITY_LABELS[line.validityStatus]?.color ?? 'default'}>
            {VALIDITY_LABELS[line.validityStatus]?.label ?? line.validityStatus}
          </Tag>
        </Space>
      ),
    },
    {
      title: '用量类型', dataIndex: 'usageType', key: 'usageType', width: 90,
      render: v => <Tag color={USAGE_TAG_COLORS[v] ?? 'default'}>{BOM_USAGE_TYPE_LABELS[v] ?? v}</Tag>,
    },
    {
      title: '替代件', key: 'subs', width: 90,
      render: (_, line) => line.substitutes.length > 0
        ? <Tag color="orange">{line.substitutes.length} 个</Tag>
        : <Typography.Text type="secondary">-</Typography.Text>,
    },
    ...(canManage && editable
      ? [{
          title: '操作', key: 'op', width: 80,
          render: (_: unknown, line: BomLineView) => (
            <Popconfirm title="删除行将同时移除其替代组，确认？" onConfirm={() => removeLine(line.id)}>
              <Button size="small" danger>删除</Button>
            </Popconfirm>
          ),
        }]
      : []),
  ]

  const stateBadge = bom ? BOM_STATE_LABELS[bom.lifecycleState] : null

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      <Card
        title={<Typography.Text strong>BOM 行管理</Typography.Text>}
        extra={bom && (
          <Space>
            <Typography.Text type="secondary">{bom.bomNumber}</Typography.Text>
            <Typography.Text strong>{bom.version}</Typography.Text>
            {stateBadge && <Tag color={stateBadge.color}>{stateBadge.label}</Tag>}
            {canManage && editable && <Button type="primary" icon={<PlusOutlined />} onClick={openAddLine}>添加行</Button>}
            {canManage && bom.lifecycleState === 'RELEASED' && (
              <Popconfirm title={`升版将生成 ${bom.version.slice(0, -1)}${Number(bom.version.split('/')[1]) + 1} 新草稿（深拷贝行与替代组），确认？`}
                onConfirm={submitRevise}>
                <Button>升版</Button>
              </Popconfirm>
            )}
          </Space>
        )}
      >
        <Space style={{ marginBottom: 16 }}>
          {/* 受控：升版切到新 BOM 后输入框随之显示新 id（此前非受控，仍显示旧 id，再点查询会跳回旧版本） */}
          <InputNumber placeholder="BOM ID" min={1} value={bomId} onChange={v => setBomId(v)} />
          <Button type="primary" icon={<SearchOutlined />} loading={loading} onClick={query}>查询</Button>
        </Space>
        {bom ? (
          <Table<BomLineView>
            rowKey="id" size="small" pagination={false} dataSource={lines}
            expandable={{
              expandedRowRender: line => (
                <SubstitutePanel bomId={bom.id} line={line} canManage={canManage} editable={editable}
                  onChanged={() => refreshAfterChange(bom.id)}
                  onRequestChange={(id, lineId) => navigate(`/change?action=substitute&bomId=${id}&lineId=${lineId}`)} />
              ),
              rowExpandable: () => true,
            }}
            columns={lineColumns}
          />
        ) : (
          <Typography.Text type="secondary">输入 BOM ID 并点击查询：查看行清单与替代组，草稿可编辑、发布版可升版</Typography.Text>
        )}
      </Card>

      <Card title={<Typography.Text strong>BOM 展开</Typography.Text>}>
        {tree.length > 0
          ? <Tree treeData={tree} expandedKeys={expandedKeys}
              onExpand={(keys) => setExpandedKeys(keys)} showLine />
          : <Typography.Text type="secondary">查询 BOM 后此处展示多层结构（橙色节点为替代件标注，含环检测）</Typography.Text>}
      </Card>

      <Modal title="添加 BOM 行" open={addLineOpen} onOk={submitAddLine} onCancel={() => setAddLineOpen(false)}
        destroyOnClose okText="添加" cancelText="取消">
        <Form name="bom-line-add" form={lineForm} layout="vertical">
          <Form.Item name="childPartId" label="子件（已发布物料）" rules={[{ required: true, message: '选择子件' }]}>
            <PartSelect placeholder="搜索已发布物料" />
          </Form.Item>
          <Form.Item name="quantity" label="数量" rules={[{ required: true, message: '输入数量' }]}>
            <InputNumber min={0.0001} precision={4} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="refDes" label="位号（可选，逗号分隔）">
            <Input placeholder="如 R1,R2,R3" />
          </Form.Item>
          <Form.Item name="usageType" label="用量类型" initialValue="NORMAL">
            <Select options={[
              { value: 'NORMAL', label: '正常' },
              { value: 'ALTERNATE', label: '替代' },
              { value: 'OPTIONAL', label: '选配' },
            ]} />
          </Form.Item>
        </Form>
      </Modal>
    </Space>
  )

  async function removeLine(lineId: number) {
    if (!bom) return
    try {
      await removeBomLine(bom.id, lineId)
      message.success('行已删除')
      await refreshAfterChange(bom.id)
    } catch (e) {
      message.error(errorText(e, '删除失败'))
    }
  }
}
