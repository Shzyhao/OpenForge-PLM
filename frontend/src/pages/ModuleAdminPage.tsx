import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Card, Popconfirm, Space, Table, Tag, Typography, message } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { ReloadOutlined } from '@ant-design/icons'
import { disableModule, enableModule, fetchModules, type ModuleInfo } from '../api/modules'
import { usePerm } from '../perm/PermContext'

const TYPE_LABELS: Record<string, { label: string; color: string }> = {
  KERNEL: { label: '内核', color: 'purple' },
  BUSINESS: { label: '业务', color: 'blue' },
  AI: { label: 'AI', color: 'cyan' },
  EXTENSION: { label: '动态对象', color: 'geekblue' },
}

/** 模块管理页（A4 设计 3.5）：注册表全量视图 + 启停（停用即摘除：路由/菜单同步消失） */
export default function ModuleAdminPage() {
  const { hasPerm } = usePerm()
  const canManage = hasPerm('module:manage')
  const [data, setData] = useState<ModuleInfo[]>([])
  const [loading, setLoading] = useState(false)
  // 在途的启停按模块键记：谁的请求回来、列表也刷新完，谁才可再点
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set())
  const busyRef = useRef(new Set<string>())
  const setBusy = (key: string, on: boolean) => {
    if (on) busyRef.current.add(key)
    else busyRef.current.delete(key)
    setBusyKeys(new Set(busyRef.current))
  }
  // 列表请求序号：只采纳最后一次。停用请求在途时点了刷新，那次刷新的响应是停用之前发出的，晚到会把列表换回旧状态
  const seqRef = useRef(0)
  // 最新一次列表请求的落定：load() 被后来的请求超越时会等到那后一次落定才返回——启停靠它判断「列表已经是新的」
  const latestDoneRef = useRef<Promise<void>>(Promise.resolve())

  const load = useCallback(async () => {
    const seq = ++seqRef.current
    let markDone!: () => void
    const done = new Promise<void>((r) => { markDone = r })
    latestDoneRef.current = done
    setLoading(true)
    let superseded = false
    try {
      const list = await fetchModules()
      if (seq !== seqRef.current) superseded = true
      else setData(list)   // 这里别写 return：后面还有「被超越时等最新那一次」的两步
    } catch (e) {
      if (seq === seqRef.current) message.error(e instanceof Error ? e.message : '加载失败')
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
    if (superseded) await latestDoneRef.current   // 被超越：等最新那一次落定（连续被超越时它也会等下去）
    markDone()
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const toggle = async (row: ModuleInfo, action: 'enable' | 'disable') => {
    const key = row.moduleKey
    if (busyRef.current.has(key)) return   // 接口对已启用的模块再启用也放行（多写一行审计）：连点靠这里挡
    setBusy(key, true)
    try {
      if (action === 'enable') {
        await enableModule(key)
        message.success(`${row.displayName} 已启用`)
      } else {
        await disableModule(key)
        message.success(`${row.displayName} 已停用（路由与菜单将在 30s 内摘除）`)
      }
      // 等列表回来再解在途：状态换成新的之前再点一下会发第二次。重拉若被一次刷新超越，load() 会等那后一次落定
      await load()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '操作失败')
    } finally {
      setBusy(key, false)
    }
  }

  const columns: ColumnsType<ModuleInfo> = [
    { title: '模块', dataIndex: 'moduleKey', width: 140, render: (v: string) => <Typography.Text code>{v}</Typography.Text> },
    { title: '显示名', dataIndex: 'displayName', width: 130 },
    {
      title: '类型', dataIndex: 'moduleType', width: 100,
      render: (t: string) => <Tag color={TYPE_LABELS[t]?.color}>{TYPE_LABELS[t]?.label ?? t}</Tag>,
    },
    {
      title: '状态', dataIndex: 'status', width: 100,
      render: (s: string) => s === 'ENABLED' ? <Tag color="green">启用</Tag>
        : s === 'BROKEN' ? <Tag color="red">损坏</Tag> : <Tag color="default">停用</Tag>,
    },
    { title: '版本', dataIndex: 'version', width: 80 },
    {
      title: '路由前缀', dataIndex: 'routes', width: 260,
      render: (r: string) => {
        try {
          return (JSON.parse(r) as string[]).map((p) => <Tag key={p}>{p}</Tag>)
        } catch {
          return '-'
        }
      },
    },
    {
      title: '依赖', dataIndex: 'dependencies', width: 130,
      render: (d: string) => {
        try {
          const deps = JSON.parse(d) as string[]
          return deps.length === 0 ? '-' : deps.join(', ')
        } catch {
          return '-'
        }
      },
    },
    { title: '服务地址', dataIndex: 'serviceUri', width: 170, render: (v: string | null) => v ?? '-' },
    { title: '心跳', dataIndex: 'heartbeatAt', width: 165,
      render: (v: string) => (v ?? '').replace('T', ' ').slice(0, 19) },
    {
      title: '操作', width: 110,
      render: (_, row) => {
        const busy = busyKeys.has(row.moduleKey)
        const locked = !canManage || busy
        return (
          <Space>
            {row.moduleType !== 'KERNEL' && row.status !== 'ENABLED' && (
              // 转圈延迟出：接口很快放行时立即出现又消失的加载图标会卡在离场态；这段空窗里靠 disabled 挡重复提交
              <Button size="small" type="primary" disabled={locked}
                loading={busy ? { delay: 300 } : false} onClick={() => toggle(row, 'enable')}>启用</Button>
            )}
            {row.moduleType !== 'KERNEL' && row.status !== 'DISABLED' && (
              <Popconfirm title={`停用 ${row.displayName}？`} description="路由与菜单将摘除；存在启用中的依赖方时会被拒绝。"
                onConfirm={() => toggle(row, 'disable')} disabled={locked}>
                <Button size="small" danger disabled={locked}>停用</Button>
              </Popconfirm>
            )}
          </Space>
        )
      },
    },
  ]

  return (
    <Card
      title={<Typography.Text strong>模块管理</Typography.Text>}
      extra={<Space>
        <Typography.Text type="secondary">停用即摘除：网关路由与前端菜单同步移除</Typography.Text>
        <Button icon={<ReloadOutlined />} onClick={load} />
      </Space>}
    >
      <Table rowKey="id" size="middle" loading={loading} dataSource={data} columns={columns}
        pagination={false} />
    </Card>
  )
}
