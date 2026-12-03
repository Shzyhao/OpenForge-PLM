import { useCallback, useEffect, useState , useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { usePerm } from '../perm/PermContext'
import { Button, Card, Descriptions, Drawer, Empty, Form, Input, Modal, Select, Space, Table, Tag, Typography, message } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import {
  PART_STATE_LABELS, PART_TYPE_LABELS,
  createPart, fetchCategoryTree, fetchParts, partAction,
  type CategoryNode, type Part,
} from '../api/material'
import { fetchDrawingsByPart, type DrawingByPart } from '../api/drawing'
import { ApiError } from '../api/client'

/** 物料管理页（M2）：列表 + 筛选 + 新建 + 状态流转（禁用/启用走统一变更中心，刀2） */
export default function MaterialPage() {
  const creatingRef = useRef(false)
  const navigate = useNavigate()
  const { hasPerm } = usePerm()
  const canCreate = hasPerm('part:create')
  // 行内流转对齐后端码位：提交/发布/驳回 = part:update；禁用/启用变更跳转变更单 = change:manage
  // （2026-11-29 五域审查：行内写按钮此前未门控，只靠菜单遮挡）
  const canUpdate = hasPerm('part:update')
  const canChange = hasPerm('change:manage')
  const [data, setData] = useState<Part[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [nameFilter, setNameFilter] = useState('')
  const [stateFilter, setStateFilter] = useState<string | undefined>()
  const [categories, setCategories] = useState<CategoryNode[]>([])
  const [createOpen, setCreateOpen] = useState(false)
  const [form] = Form.useForm()
  // 物料详情抽屉（v1.28 P3#18：含关联图纸区）
  const [detailPart, setDetailPart] = useState<Part | null>(null)
  const [linkedDrawings, setLinkedDrawings] = useState<DrawingByPart[]>([])
  const [drawingsLoading, setDrawingsLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await fetchParts({ page, pageSize: 10, name: nameFilter, lifecycleState: stateFilter })
      setData(result.list)
      setTotal(result.total)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [page, nameFilter, stateFilter])

  useEffect(() => { load() }, [load])
  useEffect(() => {
    fetchCategoryTree().then(setCategories).catch(() => undefined)
  }, [])

  // 分类树展平为 Select 选项（缩进表示层级）
  const flatten = (nodes: CategoryNode[], depth = 0): { value: number; label: string }[] =>
    nodes.flatMap(n => [{ value: n.id, label: `${'　'.repeat(depth)}${n.categoryName}` }, ...flatten(n.children, depth + 1)])

  const columns: ColumnsType<Part> = [
    { title: '物料编号', dataIndex: 'partNumber', width: 160 },
    { title: '名称', dataIndex: 'name' },
    { title: '类型', dataIndex: 'type', width: 100, render: (t: string) => PART_TYPE_LABELS[t] ?? t },
    { title: '版本', dataIndex: 'version', width: 80 },
    {
      title: '状态', dataIndex: 'lifecycleState', width: 100,
      render: (s: string) => {
        const meta = PART_STATE_LABELS[s]
        return meta ? <Tag color={meta.color}>{meta.label}</Tag> : s
      },
    },
    {
      title: '操作', width: 340,
      render: (_, part) => (
        <Space size="small">
          <Button size="small" onClick={() => openDetail(part)}>详情</Button>
          {part.lifecycleState === 'DRAFT' && (
            <Button size="small" type="primary" ghost disabled={!canUpdate} onClick={() => act(part.id, 'submit')}>提交</Button>
          )}
          {part.lifecycleState === 'REVIEWING' && (
            <>
              <Button size="small" type="primary" disabled={!canUpdate} onClick={() => act(part.id, 'approve')}>发布</Button>
              <Button size="small" disabled={!canUpdate} onClick={() => act(part.id, 'reject')}>驳回</Button>
            </>
          )}
          {part.lifecycleState === 'RELEASED' && (
            <Button size="small" danger ghost disabled={!canChange}
              onClick={() => navigate(`/change?action=part-state&partId=${part.id}&target=FROZEN`)}>
              禁用变更
            </Button>
          )}
          {part.lifecycleState === 'FROZEN' && (
            <Button size="small" type="primary" ghost disabled={!canChange}
              onClick={() => navigate(`/change?action=part-state&partId=${part.id}&target=RELEASED`)}>
              启用变更
            </Button>
          )}
        </Space>
      ),
    },
  ]

  const act = async (id: number, action: 'submit' | 'approve' | 'reject') => {
    try {
      await partAction(id, action)
      message.success('操作成功')
      load()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '操作失败')
    }
  }

  /** 打开详情抽屉：物料基础信息 + 关联图纸（drawing 域 by-part 反查，v1.28 P3#18）。 */
  const openDetail = async (part: Part) => {
    setDetailPart(part)
    setLinkedDrawings([])
    setDrawingsLoading(true)
    try {
      setLinkedDrawings(await fetchDrawingsByPart(part.id))
    } catch (e) {
      // 图纸域未启用（模块未注册）时反查 404/502——抽屉里降级提示，不阻断基础信息展示
      message.warning(e instanceof Error ? `关联图纸加载失败：${e.message}` : '关联图纸加载失败')
    } finally {
      setDrawingsLoading(false)
    }
  }

  const onCreate = async () => {
    if (creatingRef.current) return   // 防双击双建（审查 P2 实测：Modal onOk async 无守卫）
    creatingRef.current = true
    try {
      await doCreate()
    } finally {
      creatingRef.current = false
    }
  }

  const doCreate = async () => {
    const values = await form.validateFields()
    try {
      const part = await createPart(values)
      message.success(`创建成功：${part.partNumber}`)
      setCreateOpen(false)
      form.resetFields()
      load()
    } catch (e) {
      message.error(e instanceof ApiError ? e.message : '创建失败')
    }
  }

  return (
    <Card
      title={<Typography.Text strong>物料管理</Typography.Text>}
      extra={
        <Space>
          <Input.Search
            placeholder="按名称搜索" allowClear style={{ width: 200 }}
            onSearch={(v) => { setPage(1); setNameFilter(v) }}
          />
          <Select
            placeholder="状态" allowClear style={{ width: 120 }}
            options={Object.entries(PART_STATE_LABELS).map(([v, m]) => ({ value: v, label: m.label }))}
            onChange={(v) => { setPage(1); setStateFilter(v) }}
          />
          <Button icon={<ReloadOutlined />} onClick={load} />
          <Button type="primary" icon={<PlusOutlined />} disabled={!canCreate} onClick={() => setCreateOpen(true)}>新建物料</Button>
        </Space>
      }
    >
      <Table<Part>
        rowKey="id" columns={columns} dataSource={data} loading={loading}
        pagination={{ current: page, total, pageSize: 10, onChange: setPage, showTotal: (t) => `共 ${t} 条` }}
      />
      <Modal title="新建物料" open={createOpen} onOk={onCreate} onCancel={() => setCreateOpen(false)} destroyOnClose>
        <Form form={form} layout="vertical" initialValues={{ type: 'MADE' }}>
          <Form.Item name="name" label="物料名称" rules={[{ required: true, message: '请输入名称' }]}>
            <Input placeholder="如：法兰盘" />
          </Form.Item>
          <Form.Item name="type" label="物料类型" rules={[{ required: true }]}>
            <Select options={Object.entries(PART_TYPE_LABELS).map(([v, l]) => ({ value: v, label: l }))} />
          </Form.Item>
          <Form.Item name="categoryId" label="物料分类" rules={[{ required: true, message: '请选择分类' }]}>
            <Select placeholder="选择分类" options={flatten(categories)} />
          </Form.Item>
          <Form.Item name="unit" label="计量单位">
            <Input placeholder="如：件" style={{ width: 120 }} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 物料详情抽屉（v1.28 P3#18）：基础信息 + 关联图纸 */}
      <Drawer
        title={`物料详情 — ${detailPart?.partNumber ?? ''}`}
        width={560} open={!!detailPart} onClose={() => setDetailPart(null)}
      >
        {detailPart && (
          <>
            <Descriptions size="small" column={2} bordered>
              <Descriptions.Item label="物料编号">{detailPart.partNumber}</Descriptions.Item>
              <Descriptions.Item label="名称">{detailPart.name}</Descriptions.Item>
              <Descriptions.Item label="类型">{PART_TYPE_LABELS[detailPart.type] ?? detailPart.type}</Descriptions.Item>
              <Descriptions.Item label="版本">{detailPart.version}</Descriptions.Item>
              <Descriptions.Item label="状态">
                {(() => {
                  const meta = PART_STATE_LABELS[detailPart.lifecycleState]
                  return meta ? <Tag color={meta.color}>{meta.label}</Tag> : detailPart.lifecycleState
                })()}
              </Descriptions.Item>
              <Descriptions.Item label="计量单位">{detailPart.unit ?? '-'}</Descriptions.Item>
            </Descriptions>
            <Typography.Title level={5} style={{ fontSize: 14, marginTop: 16 }}>关联图纸（{linkedDrawings.length}）</Typography.Title>
            <Table<DrawingByPart>
              rowKey="drawingId" size="small" loading={drawingsLoading} dataSource={linkedDrawings}
              locale={{ emptyText: <Empty description="暂无关联图纸（图纸域维护物料关联）" /> } as never}
              pagination={linkedDrawings.length > 8 ? { pageSize: 8, showSizeChanger: false } : false}
              columns={[
                { title: '图号', dataIndex: 'drawingNumber', width: 140 },
                { title: '标题', dataIndex: 'title', ellipsis: true },
                { title: '版本', dataIndex: 'version', width: 70 },
                { title: '角色', dataIndex: 'role', width: 90 },
                { title: '状态', dataIndex: 'lifecycleState', width: 90 },
              ]}
            />
          </>
        )}
      </Drawer>
    </Card>
  )
}
