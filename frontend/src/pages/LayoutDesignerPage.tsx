import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowDownOutlined, ArrowUpOutlined, SaveOutlined,
} from '@ant-design/icons'
import {
  Button, Card, Input, InputNumber, Modal, Popconfirm, Select,
  Space, Switch, Table, Tabs, Tag, Typography, message,
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import {
  fetchLayout, fetchMetaObject, fetchMetaObjects, resetLayout, saveLayout,
  type LayoutData, type LayoutField, type MetaObjectDetail, type MetaObjectSummary,
} from '../api/metadata'
import { usePerm } from '../perm/PermContext'

interface DesignRow extends LayoutField {
  displayName: string
}

/** 布局制品 → 设计器的行：带上建模里的字段显示名（标签留空时的占位；要存回去的只有设计属性） */
function toDesignRows(layout: LayoutData, detail: MetaObjectDetail): DesignRow[] {
  const nameByKey = new Map(detail.fields.map((f) => [f.fieldKey, f.displayName]))
  return layout.fields.map((f) => ({ ...f, displayName: nameByKey.get(f.fieldKey) ?? f.fieldKey }))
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
  const [resetting, setResetting] = useState(false)
  // 有未保存修改时要切对象 / 切页签：先确认，确认框里点「放弃并切换」才真的切（此前直接切，改了一半的布局说没就没）
  const [pendingSwitch, setPendingSwitch] = useState<(() => void) | null>(null)
  // 加载态：切对象 / 切页签期间表里摆的还是上一份布局——罩住不让改（这时候改，要么被吞掉，要么存到别的对象上）
  const [loading, setLoading] = useState(false)
  // 加载请求序号：只采纳最后一次。先发的响应晚到时，表里会被换成另一个对象 / 另一类布局的字段，一保存就写错地方
  const seqRef = useRef(0)

  useEffect(() => {
    fetchMetaObjects().then((r) => {
      // 只列已发布的对象：草稿还没有数据页，给它设计布局没有落点（数据页的对象下拉同样只认已发布）
      const published = r.items.filter((o) => o.status === 'PUBLISHED')
      setObjects(published)
      if (published.length > 0 && !selectedKey) setSelectedKey(published[0].objectKey)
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
      setRows(toDesignRows(layout, detail))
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
    if (!meta || loading || saving || resetting) return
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

  const switchTo = (apply: () => void) => {
    if (dirty) setPendingSwitch(() => apply)
    else apply()
  }

  /** 恢复默认：删掉这类布局的设计制品，按接口返回的默认布局回填。没定制也没未保存的修改时无物可恢复，键不给点 */
  const canReset = canManage && !!meta && (customized || dirty) && !loading && !saving && !resetting
  const reset = async () => {
    if (!meta || loading) return
    // 恢复期间切了对象 / 页签（任何一次加载都会推进序号）：响应回来时当前视图已经是另一份布局，不再回填
    const seq = seqRef.current
    setResetting(true)
    try {
      const restored = await resetLayout(meta.id, layoutType)
      if (seq === seqRef.current) {
        setCustomized(restored.customized)
        setRows(toDesignRows(restored, meta))
        setDirty(false)
      }
      message.success('已恢复默认布局，动态数据页即刻生效')
    } catch (e) {
      message.error(e instanceof Error ? e.message : '恢复默认布局失败')
    } finally {
      setResetting(false)
    }
  }

  // 保存 / 恢复默认在途：表格罩住、控件一并锁住。
  // 保存期间此前还能改（2026-12-26 独立审查顺带发现）：在途时改的行会被响应回来的「已保存」回写标成已保存，实际没存进去
  const editable = canManage && !saving && !resetting

  const columns: ColumnsType<DesignRow> = [
    {
      title: '字段', dataIndex: 'fieldKey', width: 200,
      // 首行没有「上移」、末行没有「下移」：禁掉——原先点了会把布局标成「未保存」（顺序其实没变）
      render: (_, r, index) => (
        <Space>
          <Button size="small" type="text" icon={<ArrowUpOutlined />} disabled={!editable || index === 0}
            onClick={() => move(index, -1)} />
          <Button size="small" type="text" icon={<ArrowDownOutlined />} disabled={!editable || index === rows.length - 1}
            onClick={() => move(index, 1)} />
          <Typography.Text code>{r.fieldKey}</Typography.Text>
          <Typography.Text type="secondary">{r.displayName}</Typography.Text>
        </Space>
      ),
    },
    {
      title: '显示', dataIndex: 'visible', width: 80,
      render: (_, r) => <Switch checked={r.visible} size="small" disabled={!editable}
        onChange={(v) => update(r.fieldKey, { visible: v })} />,
    },
    {
      title: '自定义标签', dataIndex: 'label', width: 180,
      render: (_, r) => <Input value={r.label ?? ''} placeholder={r.displayName} disabled={!editable}
        onChange={(e) => update(r.fieldKey, { label: e.target.value })} />,
    },
    layoutType === 'LIST'
      ? {
          title: '列宽(px)', dataIndex: 'width', width: 130,
          render: (_, r: DesignRow) => <InputNumber value={r.width ?? undefined} min={80} max={600}
            placeholder="默认" style={{ width: '100%' }} disabled={!editable}
            onChange={(v) => update(r.fieldKey, { width: v ?? null })} />,
        }
      : {
          title: '跨列(1-3)', dataIndex: 'colSpan', width: 130,
          render: (_, r: DesignRow) => <InputNumber value={r.colSpan ?? 1} min={1} max={3}
            style={{ width: '100%' }} disabled={!editable}
            onChange={(v) => update(r.fieldKey, { colSpan: v ?? 1 })} />,
        },
  ]

  return (
    <Card
      title={<Typography.Text strong>界面设计器</Typography.Text>}
      extra={
        <Space>
          <Select style={{ width: 220 }} placeholder="选择对象" value={selectedKey}
            onChange={(k) => switchTo(() => setSelectedKey(k))}
            options={objects.map((o) => ({ value: o.objectKey, label: `${o.displayName}（${o.objectKey}）` }))} />
          {/* 恢复默认：转圈延迟出、在途靠 disabled 挡——快操作立即出现又消失的加载图标会卡在离场态 */}
          <Popconfirm title="恢复默认布局？" okText="恢复" cancelText="取消" okButtonProps={{ danger: true }}
            description="已保存的定制和未保存的修改都会清除，字段回到建模顺序。"
            onConfirm={() => void reset()} disabled={!canReset}>
            <Button danger loading={resetting ? { delay: 300 } : false} disabled={!canReset}>恢复默认</Button>
          </Popconfirm>
          {/* 恢复默认 / 保存在途时保存键不可点、表格罩住并锁住控件（下方 editable）：DELETE 与 PUT 穿插的话，无论谁先落库，
              页面都会停在「默认的行 + 已定制」、与库不一致；保存途中改的行则会被标成已保存而实际没存 */}
          <Button type="primary" icon={<SaveOutlined />} loading={saving}
            disabled={!canManage || !dirty || loading || saving || resetting} onClick={save}>保存布局</Button>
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
      <Tabs activeKey={layoutType} onChange={(k) => switchTo(() => setLayoutType(k as 'FORM' | 'LIST'))} items={[
        { key: 'LIST', label: '列表布局（列序/可见/列宽）' },
        { key: 'FORM', label: '表单布局（字段序/可见/标签/跨列）' },
      ]} />
      {/* 加载 / 保存 / 恢复默认在途都罩住：罩层（Spin 的模糊遮罩）本身拦指针事件，控件另有 disabled 兜底 */}
      <Table rowKey="fieldKey" size="small" loading={loading || saving || resetting} dataSource={rows} columns={columns} pagination={false} />
      <Modal title="布局有未保存的修改" open={pendingSwitch !== null} okText="放弃并切换" cancelText="留在本页"
        onOk={() => {
          const apply = pendingSwitch
          setPendingSwitch(null)
          // 「放弃并切换」：修改从此刻起算丢弃——新布局落定之前再切一次，不该再弹一遍确认
          setDirty(false)
          apply?.()
        }}
        onCancel={() => setPendingSwitch(null)} width={416}>
        当前布局有未保存的修改，切换后会丢失。要保留请先点「保存布局」。
      </Modal>
    </Card>
  )
}
