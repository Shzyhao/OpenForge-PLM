import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowDownOutlined, ArrowUpOutlined, SaveOutlined,
} from '@ant-design/icons'
import {
  Button, Card, Input, InputNumber, Select,
  Space, Switch, Table, Tabs, Tag, Typography, message,
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import {
  fetchLayout, fetchMetaObject, fetchMetaObjects, saveLayout,
  type LayoutField, type MetaObjectDetail, type MetaObjectSummary,
} from '../api/metadata'
import { usePerm } from '../perm/PermContext'

interface DesignRow extends LayoutField {
  displayName: string
}

/** 表单/列表设计器（F3-2）：字段顺序/可见性/标签/列宽（表单）/跨列（表单） */
export default function LayoutDesignerPage() {
  const { hasPerm } = usePerm()
  const canManage = hasPerm('meta:manage')
  const [objects, setObjects] = useState<MetaObjectSummary[]>([])
  const [selectedKey, setSelectedKey] = useState<string | undefined>()
  const [meta, setMeta] = useState<MetaObjectDetail | null>(null)
  const [layoutType, setLayoutType] = useState<'FORM' | 'LIST'>('LIST')
  const [rows, setRows] = useState<DesignRow[]>([])
  const [customized, setCustomized] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  // 加载态：切对象 / 切页签期间表里摆的还是上一份布局——罩住不让改（这时候改，要么被吞掉，要么存到别的对象上）
  const [loading, setLoading] = useState(false)
  // 加载请求序号：只采纳最后一次。先发的响应晚到时，表里会被换成另一个对象 / 另一类布局的字段，一保存就写错地方
  const seqRef = useRef(0)

  useEffect(() => {
    fetchMetaObjects().then((r) => {
      setObjects(r.items)
      if (r.items.length > 0 && !selectedKey) setSelectedKey(r.items[0].objectKey)
    }).catch(() => message.error('加载对象列表失败'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const load = useCallback(async () => {
    if (!selectedKey) return
    const summary = objects.find((o) => o.objectKey === selectedKey)
    if (!summary) return
    // 发出请求才占序号：提前返回的空加载不超越在途的那一次（否则在途的那次成了「被丢弃的」，转圈没人收）
    const seq = ++seqRef.current
    setLoading(true)
    try {
      // 详情与布局到齐才一起落状态：先后落的话，中间有一段页头是新的对象、表里是上一个对象的字段
      const [detail, layout] = await Promise.all([fetchMetaObject(summary.id), fetchLayout(summary.id, layoutType)])
      if (seq !== seqRef.current) return
      setMeta(detail)
      setCustomized(layout.customized)
      const nameByKey = new Map(detail.fields.map((f) => [f.fieldKey, f.displayName]))
      setRows(layout.fields.map((f) => ({ ...f, displayName: nameByKey.get(f.fieldKey) ?? f.fieldKey })))
      setDirty(false)
    } catch (e) {
      if (seq !== seqRef.current) return
      // 没加载出来就不留上一份可编辑的内容（否则选中的是乙、改的和存的是甲）
      setMeta(null)
      setRows([])
      setCustomized(false)
      setDirty(false)
      throw e
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [selectedKey, objects, layoutType])

  useEffect(() => {
    load().catch(() => message.error('加载布局失败'))
  }, [load])

  const move = (index: number, delta: number) => {
    setRows((prev) => {
      const next = [...prev]
      const target = index + delta
      if (target < 0 || target >= next.length) return prev
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
    setDirty(true)
  }

  const update = (fieldKey: string, patch: Partial<DesignRow>) => {
    setRows((prev) => prev.map((r) => (r.fieldKey === fieldKey ? { ...r, ...patch } : r)))
    setDirty(true)
  }

  const save = async () => {
    if (!meta || loading) return
    // 保存期间切了对象 / 页签（任何一次加载都会推进序号）：响应回来时当前视图已经是另一份布局，不再改它的定制标记
    const seq = seqRef.current
    setSaving(true)
    try {
      const saved = await saveLayout(meta.id, layoutType, rows.map(({ fieldKey, visible, label, width, colSpan }) => ({
        fieldKey, visible, label: label ?? undefined, width: width ?? undefined, colSpan: colSpan ?? undefined,
      })))
      if (seq === seqRef.current) {
        setCustomized(saved.customized)
        setDirty(false)
      }
      message.success('布局已保存，动态数据页即刻生效')
    } catch (e) {
      message.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const columns: ColumnsType<DesignRow> = [
    {
      title: '字段', dataIndex: 'fieldKey', width: 200,
      // 首行没有「上移」、末行没有「下移」：禁掉——原先点了会把布局标成「未保存」（顺序其实没变）
      render: (_, r, index) => (
        <Space>
          <Button size="small" type="text" icon={<ArrowUpOutlined />} disabled={!canManage || index === 0}
            onClick={() => move(index, -1)} />
          <Button size="small" type="text" icon={<ArrowDownOutlined />} disabled={!canManage || index === rows.length - 1}
            onClick={() => move(index, 1)} />
          <Typography.Text code>{r.fieldKey}</Typography.Text>
          <Typography.Text type="secondary">{r.displayName}</Typography.Text>
        </Space>
      ),
    },
    {
      title: '显示', dataIndex: 'visible', width: 80,
      render: (_, r) => <Switch checked={r.visible} size="small" disabled={!canManage}
        onChange={(v) => update(r.fieldKey, { visible: v })} />,
    },
    {
      title: '自定义标签', dataIndex: 'label', width: 180,
      render: (_, r) => <Input value={r.label ?? ''} placeholder={r.displayName} disabled={!canManage}
        onChange={(e) => update(r.fieldKey, { label: e.target.value })} />,
    },
    layoutType === 'LIST'
      ? {
          title: '列宽(px)', dataIndex: 'width', width: 130,
          render: (_, r: DesignRow) => <InputNumber value={r.width ?? undefined} min={80} max={600}
            placeholder="默认" style={{ width: '100%' }} disabled={!canManage}
            onChange={(v) => update(r.fieldKey, { width: v ?? null })} />,
        }
      : {
          title: '跨列(1-3)', dataIndex: 'colSpan', width: 130,
          render: (_, r: DesignRow) => <InputNumber value={r.colSpan ?? 1} min={1} max={3}
            style={{ width: '100%' }} disabled={!canManage}
            onChange={(v) => update(r.fieldKey, { colSpan: v ?? 1 })} />,
        },
  ]

  return (
    <Card
      title={<Typography.Text strong>界面设计器</Typography.Text>}
      extra={
        <Space>
          <Select style={{ width: 220 }} placeholder="选择对象" value={selectedKey}
            onChange={(k) => { setSelectedKey(k); setDirty(false) }}
            options={objects.map((o) => ({ value: o.objectKey, label: `${o.displayName}（${o.objectKey}）` }))} />
          <Button type="primary" icon={<SaveOutlined />} loading={saving}
            disabled={!canManage || !dirty || loading} onClick={save}>保存布局</Button>
        </Space>
      }
    >
      {meta && (
        <Typography.Paragraph type="secondary">
          {meta.displayName} · <Typography.Text code>{meta.tableName}</Typography.Text>
          {'　'}
          {customized ? <Tag color="blue">已定制</Tag> : <Tag>默认布局</Tag>}
          {dirty && <Tag color="orange">未保存</Tag>}
        </Typography.Paragraph>
      )}
      <Tabs activeKey={layoutType} onChange={(k) => setLayoutType(k as 'FORM' | 'LIST')} items={[
        { key: 'LIST', label: '列表布局（列序/可见/列宽）' },
        { key: 'FORM', label: '表单布局（字段序/可见/标签/跨列）' },
      ]} />
      <Table rowKey="fieldKey" size="small" loading={loading} dataSource={rows} columns={columns} pagination={false} />
    </Card>
  )
}
