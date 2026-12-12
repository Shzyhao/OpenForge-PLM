import { useCallback, useEffect, useState } from 'react'
import { Button, Card, Form, Input, Modal, Select, Space, Table, Tag, Typography, message } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { KeyOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import {
  assignUserOrg, batchUserStatus, createUser, deleteUser, disableUser, enableUser, fetchRoles, fetchUsers,
  resetUserPassword, type AdminUser, type Role,
} from '../api/user'
import { fetchOrgTree, type OrgNode } from '../api/org'
import { usePerm } from '../perm/PermContext'

function randomPassword(): string {
  // crypto 安全随机（审查 P3：Math.random 可预测，初始密码属敏感凭据）
  const bytes = new Uint32Array(4)
  crypto.getRandomValues(bytes)
  return 'Of@' + Array.from(bytes).map((n) => n.toString(36)).join('').slice(0, 12) + Math.floor((bytes[0] % 90) + 10)
}

function flattenOrgs(nodes: OrgNode[], depth = 0): { value: number; label: string }[] {
  return nodes.flatMap((n) => [
    { value: n.id, label: `${'　'.repeat(depth)}${n.orgName}` },
    ...flattenOrgs(n.children ?? [], depth + 1),
  ])
}

/** 用户管理页（方案 D 组；十轮补批量启停 + 组织挂接 + 租户可见性） */
export default function UserAdminPage() {
  const { user: me, hasPerm } = usePerm()
  const canManage = hasPerm('user:manage')
  const [data, setData] = useState<AdminUser[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [username, setUsername] = useState('')
  const [roles, setRoles] = useState<Role[]>([])
  const [orgOptions, setOrgOptions] = useState<{ value: number; label: string }[]>([])
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([])
  const [createOpen, setCreateOpen] = useState(false)
  const [form] = Form.useForm()

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await fetchUsers({ page, pageSize: 10, username })
      setData(result.list)
      setTotal(result.total)
      setSelectedRowKeys([])
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [page, username])

  useEffect(() => { load() }, [load])
  useEffect(() => { fetchRoles().then(setRoles).catch(() => undefined) }, [])
  useEffect(() => { fetchOrgTree().then((t) => setOrgOptions(flattenOrgs(t))).catch(() => undefined) }, [])

  const act = async (fn: () => Promise<unknown>) => {
    try { await fn(); message.success('操作成功'); load() }
    catch (e) { message.error(e instanceof Error ? e.message : '操作失败') }
  }

  const batch = async (enable: boolean) => {
    const ids = selectedRowKeys as number[]
    if (!ids.length) return
    act(async () => {
      await batchUserStatus(ids, enable)
      message.success(`已批量${enable ? '启用' : '停用'} ${ids.length} 个用户`)
    })
  }

  const columns: ColumnsType<AdminUser> = [
    { title: '用户名', dataIndex: 'username', width: 120 },
    { title: '姓名', dataIndex: 'displayName', width: 100 },
    { title: '邮箱', dataIndex: 'email', ellipsis: true },
    { title: '租户', dataIndex: 'tenantId', width: 60, render: (t: number) => <Tag>{t}</Tag> },
    {
      title: '类型', dataIndex: 'userType', width: 80,
      render: (t: string) => t === 'SUPER' ? <Tag color="red">admin</Tag> : <Tag>普通</Tag>,
    },
    {
      title: '状态', dataIndex: 'status', width: 80,
      render: (s: string) => <Tag color={s === 'ACTIVE' ? 'green' : 'default'}>{s === 'ACTIVE' ? '启用' : '停用'}</Tag>,
    },
    {
      title: '所属组织', dataIndex: 'orgId', width: 170,
      // 挂接组织走 org:manage（后端码位）：与 user:manage 是两个权限点，无权时置灰（2026-11-29 五域审查）
      render: (orgId: number | null, u) => (
        <Select size="small" allowClear placeholder="未分配" style={{ width: 150 }}
          value={orgId ?? undefined} options={orgOptions}
          disabled={u.userType === 'SUPER' || !hasPerm('org:manage')}
          onChange={(v) => act(() => assignUserOrg(u.id, (v as number) ?? null))} />
      ),
    },
    {
      title: '操作', width: 220,
      render: (_, u) => {
        const isSuper = u.userType === 'SUPER'
        return (
          <Space size="small">
            {isSuper && <Typography.Text type="secondary" style={{ fontSize: 12 }}>仅 admin 本人可操作</Typography.Text>}
            {!isSuper && (
              <>
                {u.status === 'ACTIVE'
                  ? <Button size="small" disabled={me?.id === u.id || !canManage} onClick={() => act(() => disableUser(u.id))}>停用</Button>
                  : <Button size="small" disabled={!canManage} onClick={() => act(() => enableUser(u.id))}>启用</Button>}
                <Button size="small" icon={<KeyOutlined />} disabled={!canManage} onClick={() => resetPwd(u)}>重置密码</Button>
                <Button size="small" danger disabled={me?.id === u.id || !canManage} onClick={() => removeUser(u)}>删除</Button>
              </>
            )}
          </Space>
        )
      },
    },
  ]

  /** 删除不可恢复：二次确认（与重置密码同款）——删后无法登录、界面没有恢复入口，且用户名仍被占用。 */
  const removeUser = (u: AdminUser) => {
    Modal.confirm({
      title: `删除用户 ${u.username}？`,
      content: '删除后该用户无法登录，界面没有恢复入口；用户名仍被占用，同名账号无法再创建。',
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => act(() => deleteUser(u.id)),
    })
  }

  const resetPwd = (u: AdminUser) => {
    // 二次确认 + 防重（2026-11-28 审查实锤：重置即让对方会话密码失效，误触代价高；连点会连发随机密码）
    Modal.confirm({
      title: `确认重置 ${u.username} 的密码？`,
      content: '将生成新的随机初始密码，该用户当前密码立即失效（下次登录强制改密）。',
      okText: '确认重置',
      cancelText: '取消',
      onOk: async () => {
        const pwd = randomPassword()
        try {
          await resetUserPassword(u.id, pwd)
          Modal.info({
            title: `已重置 ${u.username} 的密码`,
            content: <div><p>新密码（一次性展示，请立即转交）：</p>
              <Typography.Text copyable code style={{ fontSize: 16 }}>{pwd}</Typography.Text>
              <p style={{ color: '#888', marginTop: 8, fontSize: 12 }}>该用户下次登录将被强制修改密码。</p></div>,
          })
        } catch (e) {
          message.error(e instanceof Error ? e.message : '重置失败')
        }
      },
    })
  }

  return (
    <Card
      title={<Typography.Text strong>用户管理</Typography.Text>}
      extra={
        <Space>
          <Input.Search placeholder="按用户名搜索" allowClear style={{ width: 180 }}
            onSearch={(v) => { setPage(1); setUsername(v) }} />
          <Button icon={<ReloadOutlined />} onClick={load} />
          <Button disabled={!selectedRowKeys.length || !canManage} onClick={() => batch(true)}>批量启用</Button>
          <Button danger disabled={!selectedRowKeys.length || !canManage} onClick={() => batch(false)}>批量停用</Button>
          <Button type="primary" icon={<PlusOutlined />} disabled={!canManage} onClick={() => setCreateOpen(true)}>新建用户</Button>
        </Space>
      }
    >
      <Table<AdminUser> rowKey="id" columns={columns} dataSource={data} loading={loading} size="middle"
        rowSelection={{ selectedRowKeys, onChange: (keys) => setSelectedRowKeys(keys),
          getCheckboxProps: (u) => ({ disabled: u.userType === 'SUPER' }) }}
        pagination={{ current: page, total, pageSize: 10, onChange: setPage, showTotal: (t) => `共 ${t} 条` }} />
      <Modal
        title="新建用户" open={createOpen} destroyOnClose
        onOk={async () => {
          const values = await form.validateFields()
          try {
            const u = await createUser(values)
            message.success(`创建成功：${u.username}（首次登录将强制修改密码）`)
            setCreateOpen(false); form.resetFields(); load()
          } catch (e) { message.error(e instanceof Error ? e.message : '创建失败') }
        }}
        onCancel={() => setCreateOpen(false)}
      >
        <Form form={form} layout="vertical">
          <Form.Item name="username" label="用户名" rules={[{ required: true, min: 3, max: 64 }]}>
            <Input placeholder="登录用户名" />
          </Form.Item>
          <Form.Item name="password" label="初始密码" rules={[{ required: true },
            { pattern: /^(?=.*[A-Za-z])(?=.*\d).{8,}$/, message: '≥8位且包含字母与数字' }]}>
            <Input.Password placeholder="≥8位且包含字母与数字"
              addonAfter={<a onClick={() => form.setFieldValue('password', randomPassword())}>随机</a>} />
          </Form.Item>
          <Form.Item name="displayName" label="姓名"><Input /></Form.Item>
          <Form.Item name="email" label="邮箱" rules={[{ type: 'email', message: '邮箱格式不正确' }]}>
            <Input placeholder="name@example.com" />
          </Form.Item>
          <Form.Item name="roleIds" label="角色">
            <Select mode="multiple" placeholder="选择角色（可稍后分配）"
              options={roles.map(r => ({ value: r.id, label: `${r.roleName}(${r.roleCode})` }))} />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  )
}
