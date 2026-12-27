import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert, Button, Card, Col, DatePicker, Form, Input, InputNumber, Modal, Popconfirm, Row, Select,
  Space, Switch, Table, Tag, Typography, message,
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import dayjs, { type Dayjs } from 'dayjs'
import {
  FIELD_TYPES, createRecord, deleteRecord, fetchLayout, fetchMetaObject, fetchMetaObjects,
  fetchRecords, updateRecord, type DynamicRecord, type LayoutData, type MetaObjectDetail,
  type MetaObjectSummary,
} from '../api/metadata'
import { usePerm } from '../perm/PermContext'

interface FilterDraft {
  field: string
  op: 'eq' | 'like' | 'in'
  value: string
}

/** 固定布局下，设计器没设宽的数据列的默认宽（像素）：长文本在这一列里折行，不把表撑开 */
const DEFAULT_COL_WIDTH = 200

/** 动态对象数据页（F2 设计 3）：发布后即刻可用，表格/表单按元数据渲染 */
export default function ObjectDataPage() {
  const { hasPerm } = usePerm()
  const [objects, setObjects] = useState<MetaObjectSummary[]>([])
  const [selectedKey, setSelectedKey] = useState<string | undefined>()
  const [meta, setMeta] = useState<MetaObjectDetail | null>(null)
  const [rows, setRows] = useState<DynamicRecord[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize] = useState(15)
  const [sort, setSort] = useState<string | undefined>()
  const [filters, setFilters] = useState<string[]>([])
  const [draft, setDraft] = useState<FilterDraft | null>(null)
  const [loading, setLoading] = useState(false)
  const [listLayout, setListLayout] = useState<LayoutData | null>(null)
  const [formLayout, setFormLayout] = useState<LayoutData | null>(null)
  // 当前的定义 / 布局属于哪个对象（2026-12-27）：切对象后、新定义落定之前，表里摆的还是上一个对象的列——
  // 这时候新建 / 编辑 / 删除都不能点（弹窗表单按旧定义的字段渲染、请求却发到新对象上，少字段错字段都会写进去）
  const [defKey, setDefKey] = useState<string | undefined>(undefined)
  // 定义在途 / 失败要分开（2026-12-27 独立审查）：详情拉不到时 defReady 永远不成立——转圈不能跟着「没落定」走，
  // 否则失败后表一直转、也没有重试入口（只能切走再切回）。转圈只认「在途」；失败时出一条带「重试」的提示
  const [defLoading, setDefLoading] = useState(false)
  // 点「重试」推进一次：让定义那一段 effect 重跑
  const [defTick, setDefTick] = useState(0)
  // 定义（详情 + 两类布局）的请求序号：只认最后一次切对象的那一次——先发的响应晚到时不能盖掉后一次的
  // （此前没有：快速连切两个对象，甲的定义晚到会把乙的列换掉；详情和布局各改各的，中间还会出一版拼接的列）
  const defSeq = useRef(0)
  // 记录列表的请求序号：同理（切对象 / 翻页 / 改过滤与排序都会重拉）
  const rowsSeq = useRef(0)
  const [editing, setEditing] = useState<DynamicRecord | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [form] = Form.useForm()

  useEffect(() => {
    fetchMetaObjects().then((r) => {
      const published = r.items.filter((o) => o.status === 'PUBLISHED')
      setObjects(published)
      // EXTENSION 模块菜单深链：/meta/data?object=xxx 预选对象
      const fromQuery = new URLSearchParams(window.location.search).get('object')
      const preferred = fromQuery && published.some((o) => o.objectKey === fromQuery) ? fromQuery : undefined
      if (preferred) setSelectedKey(preferred)
      else if (published.length > 0 && !selectedKey) setSelectedKey(published[0].objectKey)
    }).catch(() => message.error('加载对象列表失败'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!selectedKey) {
      defSeq.current++   // 作废在途的那一次
      setMeta(null)
      setListLayout(null)
      setFormLayout(null)
      setDefKey(undefined)
      setDefLoading(false)
      return
    }
    const summary = objects.find((o) => o.objectKey === selectedKey)
    if (!summary) return
    const seq = ++defSeq.current
    setDefLoading(true)
    // 详情与布局到齐才一起落状态（此前三个请求各落各的：中间有一段列是新定义的、顺序和显隐是上一个对象的布局）。
    // 布局拉不到按「未定制」走（后端派生默认布局，应用层无需分支）；详情拉不到才算失败——不留上一个对象的定义在表里
    Promise.all([
      fetchMetaObject(summary.id),
      fetchLayout(summary.id, 'LIST').catch(() => null),
      fetchLayout(summary.id, 'FORM').catch(() => null),
    ]).then(([detail, list, form]) => {
      if (seq !== defSeq.current) return   // 期间又切了对象：这次的结果作废
      setMeta(detail)
      setListLayout(list)
      setFormLayout(form)
      setDefKey(selectedKey)
      setDefLoading(false)
    }).catch(() => {
      if (seq !== defSeq.current) return   // 作废的那一次不弹错误提示
      setMeta(null)
      setListLayout(null)
      setFormLayout(null)
      setDefKey(undefined)
      setDefLoading(false)
      message.error('加载对象定义失败')
    })
  }, [selectedKey, objects, defTick])

  const load = useCallback(async () => {
    if (!selectedKey) return
    const seq = ++rowsSeq.current
    setLoading(true)
    try {
      const r = await fetchRecords(selectedKey, { page, pageSize, filters, sort })
      if (seq !== rowsSeq.current) return   // 期间又切了对象 / 翻了页：这次的结果作废
      setRows(r.items)
      setTotal(r.total)
    } catch (e) {
      if (seq !== rowsSeq.current) return
      message.error(e instanceof Error ? e.message : '加载失败')
    } finally {
      // 被超越的那一次不收转圈（转圈归最新的一次收），否则后一次还在途表就先解锁了
      if (seq === rowsSeq.current) setLoading(false)
    }
  }, [selectedKey, page, pageSize, filters, sort])

  useEffect(() => {
    load()
  }, [load])

  // 写操作（新建 / 编辑 / 删除）回来后的重拉要用「最新的」load（2026-12-27 独立审查）：行上的「删除」在列定义的
  // useMemo 里，闭包里的 load / selectedKey 是列定义那一轮渲染的——停在第 3 页删一行会拉回第 1 页的行而分页还停在第 3 页；
  // 删除在途时切了对象，这个旧 load 抢到最新序号、把甲的行刷进乙的列下（正好抵消「切走先清旧行」）
  const loadRef = useRef(load)
  useEffect(() => { loadRef.current = load }, [load])
  const selectedKeyRef = useRef(selectedKey)
  useEffect(() => { selectedKeyRef.current = selectedKey }, [selectedKey])

  const fieldDef = (key: string) => meta?.fields.find((f) => f.fieldKey === key)
  // 选中对象的定义已落定：此后列、表单、过滤字段才与行是同一个对象的
  const defReady = !!selectedKey && defKey === selectedKey && !!meta
  // 定义加载失败（不在途、也没落定）：表格不转圈，出一条带「重试」的提示
  const defFailed = !!selectedKey && !defReady && !defLoading
  const retryDef = () => setDefTick((t) => t + 1)
  const canCreate = !!selectedKey && hasPerm(`${selectedKey}:create`)
  const canUpdate = !!selectedKey && hasPerm(`${selectedKey}:update`)
  const canDelete = !!selectedKey && hasPerm(`${selectedKey}:delete`)
  // 设计器给没给过列宽（可见的列里）：给过才用固定布局——固定布局下列宽才是定值；
  // 没给过的对象保持自动布局（固定布局下没宽的列会被长文本撑开、出横向滚动，是回归）
  const hasDesignedWidth = !!listLayout && listLayout.fields.some((l) => l.visible && l.width != null)

  const columns: ColumnsType<DynamicRecord> = useMemo(() => {
    if (!meta) return []
    const layoutByKey = new Map((listLayout?.fields ?? []).map((l) => [l.fieldKey, l]))
    const orderedFields = listLayout
      ? listLayout.fields.filter((l) => l.visible).map((l) => meta.fields.find((f) => f.fieldKey === l.fieldKey)!).filter(Boolean)
      : meta.fields
    const fieldCols: ColumnsType<DynamicRecord> = orderedFields.map((f) => ({
      title: layoutByKey.get(f.fieldKey)?.label || f.displayName,
      dataIndex: f.fieldKey,
      key: f.fieldKey,
      sorter: true,
      // 固定布局下（有列设了宽）：没设宽的数据列给默认宽，长文本在这一列里折行；自动布局下不给宽
      width: layoutByKey.get(f.fieldKey)?.width ?? (hasDesignedWidth ? DEFAULT_COL_WIDTH : undefined),
      render: (v: unknown) => {
        if (v === null || v === undefined) return <Typography.Text type="secondary">-</Typography.Text>
        if (f.fieldType === 'BOOLEAN') return v === 1 || v === true ? <Tag color="green">是</Tag> : <Tag>否</Tag>
        if (f.fieldType === 'REFERENCE') return <Typography.Text code>#{String(v)}</Typography.Text>
        if (f.fieldType === 'DATE') return String(v).replace('T', ' ').slice(0, 19)
        if (f.fieldType === 'NUMBER') return String(v)
        return String(v)
      },
    }))
    return [
      { title: 'ID', dataIndex: 'id', width: 70, sorter: true },
      ...fieldCols,
      { title: '创建时间', dataIndex: 'created_at', width: 170,
        render: (v: string) => (v ?? '').replace('T', ' ').slice(0, 19) },
      {
        // 不给定宽：表比卡片窄时多余宽度落给这一列，设计器设了列宽的列保持原值。
        // 选中对象的定义没落定之前不可点（见 defReady）：这时候表里的行与新对象不是一套
        title: '操作',
        render: (_, row) => (
          <Space>
            <Button size="small" disabled={!canUpdate || !defReady} onClick={() => openEdit(row)}>编辑</Button>
            <Popconfirm title="软删除该记录？" disabled={!canDelete || !defReady} onConfirm={() => remove(row.id)}>
              <Button size="small" danger disabled={!canDelete || !defReady}>删除</Button>
            </Popconfirm>
          </Space>
        ),
      },
    ]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta, listLayout, canUpdate, canDelete, hasDesignedWidth, defReady])

  const openEdit = (row: DynamicRecord) => {
    if (!defReady) return
    setEditing(row)
    const values: Record<string, unknown> = {}
    meta?.fields.forEach((f) => {
      const v = row[f.fieldKey]
      if (v === null || v === undefined) return
      if (f.fieldType === 'DATE') values[f.fieldKey] = dayjs(String(v))
      else if (f.fieldType === 'BOOLEAN') values[f.fieldKey] = v === 1 || v === true
      else values[f.fieldKey] = v
    })
    form.setFieldsValue(values)
    setModalOpen(true)
  }

  const openCreate = () => {
    if (!defReady) return
    setEditing(null)
    form.resetFields()
    setModalOpen(true)
  }

  const save = async () => {
    const key = selectedKeyRef.current
    if (!key || !meta || !defReady) return
    const raw = await form.validateFields()
    const body: Record<string, unknown> = {}
    meta.fields.forEach((f) => {
      const v = raw[f.fieldKey]
      if (v === undefined || v === null) return
      if (f.fieldType === 'DATE') body[f.fieldKey] = (v as Dayjs).format('YYYY-MM-DDTHH:mm:ss')
      else if (f.fieldType === 'BOOLEAN') body[f.fieldKey] = v ? 1 : 0
      else body[f.fieldKey] = v
    })
    setSaving(true)
    try {
      if (editing) {
        await updateRecord(key, editing.id, body)
        message.success('已更新')
      } else {
        await createRecord(key, body)
        message.success('已创建')
      }
      setModalOpen(false)
      if (selectedKeyRef.current === key) loadRef.current()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const remove = async (id: number) => {
    const key = selectedKeyRef.current
    if (!key || !defReady) return
    try {
      await deleteRecord(key, id)
      message.success('已删除')
      // 期间切了别的对象就不重拉：此刻的面板是乙的，不能再把甲的行拉进来（乙的行由切过去那一次自己拉）
      if (selectedKeyRef.current === key) loadRef.current()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '删除失败')
    }
  }

  const applyFilter = () => {
    if (!draft || !draft.field || !draft.value) return
    setFilters((prev) => [...prev, `${draft.field}:${draft.op}:${draft.value}`])
    setDraft(null)
    setPage(1)
  }

  const renderFormInput = (fieldType: string, maxLength?: number | null) => {
    switch (fieldType) {
      case 'NUMBER':
        return <InputNumber style={{ width: '100%' }} />
      case 'DATE':
        return <DatePicker showTime style={{ width: '100%' }} />
      case 'BOOLEAN':
        return <Switch />
      case 'REFERENCE':
        return <InputNumber style={{ width: '100%' }} placeholder="被引记录 id" min={1} />
      default:
        return <Input maxLength={maxLength ?? undefined} placeholder={maxLength ? `≤ ${maxLength} 字符` : undefined} />
    }
  }

  return (
    <Card
      title={<Typography.Text strong>动态对象数据</Typography.Text>}
      extra={
        <Space>
          <Select style={{ width: 220 }} placeholder="选择已发布对象" value={selectedKey}
            onChange={(k) => {
              // 换了对象：先作废甲的在途请求，再清掉甲的行——留着的话，表里（此刻）是甲的列、行是甲的数据，
              // 而行上的「编辑 / 删除」按此刻选中的对象键 + 甲的记录 id 发请求，删到的可能是乙的另一条记录
              rowsSeq.current++
              setLoading(false)
              setSelectedKey(k)
              setPage(1); setFilters([]); setSort(undefined); setDraft(null)
              setRows([]); setTotal(0)
            }}
            options={objects.map((o) => ({ value: o.objectKey, label: `${o.displayName}（${o.objectKey}）` }))} />
          <Button type="primary" icon={<PlusOutlined />} disabled={!canCreate || !defReady} onClick={openCreate}>新建记录</Button>
          {/* 定义加载失败时这一键是「重试定义」（行已经加载过，缺的是定义）；其余时候照旧只重拉行 */}
          <Button icon={<ReloadOutlined />} aria-label={defFailed ? 'retry-def' : 'reload'}
            onClick={() => { if (defFailed) retryDef(); else load() }} />
        </Space>
      }
    >
      {meta && (
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          {meta.displayName} → 物理表 <Typography.Text code>{meta.tableName}</Typography.Text>
          （v{meta.version}，{meta.fields.length} 个字段）
        </Typography.Paragraph>
      )}

      <Space wrap style={{ marginBottom: 12 }}>
        {/* 过滤字段取自当前定义：选中对象的定义没落定之前不给选（字段清单还是上一个对象的） */}
        <Select style={{ width: 160 }} placeholder="过滤字段" value={draft?.field} disabled={!defReady}
          options={meta?.fields.map((f) => ({ value: f.fieldKey, label: f.displayName })) ?? []}
          onChange={(v) => setDraft((d) => ({ field: v, op: d?.op ?? 'eq', value: d?.value ?? '' }))} />
        <Select style={{ width: 100 }} value={draft?.op ?? 'eq'}
          options={[
            { value: 'eq', label: '等于' },
            { value: 'like', label: '包含' },
            { value: 'in', label: '属于' },
          ]}
          disabled={draft ? (fieldDef(draft.field)?.fieldType ?? 'STRING') !== 'STRING' && draft.op === 'like' : false}
          onChange={(v) => setDraft((d) => ({ field: d?.field ?? '', op: v as FilterDraft['op'], value: d?.value ?? '' }))} />
        <Input style={{ width: 200 }} placeholder="值（in 用逗号分隔）" value={draft?.value}
          onChange={(e) => setDraft((d) => ({ field: d?.field ?? '', op: d?.op ?? 'eq', value: e.target.value }))} />
        <Button icon={<SearchOutlined />} disabled={!defReady} onClick={applyFilter}>过滤</Button>
        {filters.map((f, i) => (
          <Tag key={f + i} closable onClose={() => setFilters((prev) => prev.filter((_, j) => j !== i))}>
            {f}
          </Tag>
        ))}
      </Space>

      {defFailed && (
        <Alert type="error" showIcon style={{ marginBottom: 12 }} message="对象定义加载失败"
          description="列表与表单暂时没法按这个对象的定义渲染，重试一次。"
          action={<Button size="small" onClick={retryDef}>重试</Button>} />
      )}

      {/* 列宽严格生效（设计器给过列宽的对象）：固定布局 + 表宽按各列宽度之和——设计器给的列宽是定值（此前自动布局只把列宽当提示，
          内容一挤列宽就变）；合计超出卡片宽度时横向滚动。没给过列宽的对象仍是自动布局，与此前相同 */}
      <Table rowKey="id" size="middle" loading={loading || (!!selectedKey && !defReady && defLoading)} dataSource={rows} columns={columns}
        tableLayout={hasDesignedWidth ? 'fixed' : undefined} scroll={hasDesignedWidth ? { x: 'max-content' } : undefined}
        pagination={{ current: page, pageSize, total, showSizeChanger: false }}
        onChange={(p, _f, sorter) => {
          setPage(p.current ?? 1)
          const s = Array.isArray(sorter) ? sorter[0] : sorter
          if (s?.order) setSort(`${s.order === 'descend' ? '-' : ''}${String(s.field)}`)
          else setSort(undefined)
        }} />

      <Modal title={editing ? `编辑记录 #${editing.id}` : '新建记录'} open={modalOpen} width={720}
        onCancel={() => setModalOpen(false)} onOk={save} confirmLoading={saving} okButtonProps={{ disabled: editing ? !canUpdate : !canCreate }}>
        {/* labelWrap：一行三格时每格只有约 210 像素，「显示名（字段键）」长了要折行，不能裁掉 */}
        <Form form={form} layout="vertical" labelWrap>
          {/* 按设计器的「跨列」排栅格：一行三格，跨列 1 / 2 / 3 = 占 8 / 16 / 24 栅格（此前不读跨列，一律一行一个）。
              越界的值按 1~3 夹取（设计器只让填 1~3，接口直写的制品不做保证） */}
          <Row gutter={16}>
            {(formLayout
              ? formLayout.fields.filter((l) => l.visible)
                .map((l) => ({ f: meta?.fields.find((x) => x.fieldKey === l.fieldKey), l }))
                .filter((x) => !!x.f)
              : (meta?.fields ?? []).map((f) => ({ f, l: undefined as undefined | { label?: string | null; colSpan?: number | null } }))
            ).map(({ f, l }) => (
              <Col key={f!.fieldKey} span={Math.min(Math.max(l?.colSpan ?? 1, 1), 3) * 8}>
                <Form.Item name={f!.fieldKey}
                  label={`${l?.label || f!.displayName}（${f!.fieldKey}）`}
                  rules={f!.required && !editing ? [{ required: true, message: '必填' }] : []}
                  valuePropName={f!.fieldType === 'BOOLEAN' ? 'checked' : 'value'}>
                  {renderFormInput(f!.fieldType, f!.maxLength)}
                </Form.Item>
              </Col>
            ))}
          </Row>
        </Form>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          类型映射：{FIELD_TYPES.map((t) => t.label).join(' / ')}；引用字段填被引对象记录 id。
        </Typography.Text>
      </Modal>
    </Card>
  )
}
