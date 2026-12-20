import { useCallback, useEffect, useState } from 'react'
import { Button, Card, Form, Input, Modal, Select, Space, Table, Tag, Typography, message } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { KeyOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import {
  assignUserOrg, batchUserStatus, createUser, deleteUser, disableUser, enableUser, fetchHandoverPending,
  fetchRoles, fetchUserOptions, fetchUsers, handoverUser, resetUserPassword,
  type AdminUser, type HandoverPending, type Role, type UserOption,
} from '../api/user'
import { ApiError } from '../api/client'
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

/** 审批交接弹窗（2026-12-20，用户定）：停用时可选指定交接人；已停用的用户在列表里补指定。两种入口共用，差别只在要不要先停用。 */
type HandoverDialog = { mode: 'disable' | 'handover'; user: AdminUser }

const HANDOVER_EFFECT = '指定交接人后：未办理的待办改派给交接人；在途流程走到他这一步时，任务直接派给交接人。'
  + '重新启用时撤销交接关系（已转出去的待办不收回）。'

function optionLabel(o: UserOption): string {
  return o.displayName ? `${o.displayName}（${o.username}）` : o.username
}

function HandoverModal({ dialog, onClose, onDone }: {
  dialog: HandoverDialog
  onClose: () => void
  /** 列表要不要刷新：成功，或「人已停用、只是交接没做成」都要刷。 */
  onDone: (changed: boolean) => void
}) {
  const { mode, user } = dialog
  const isDisable = mode === 'disable'
  const [pending, setPending] = useState<HandoverPending | null>(null)
  const [pendingFailed, setPendingFailed] = useState<string | null>(null)
  const [options, setOptions] = useState<UserOption[]>([])
  const [toUserId, setToUserId] = useState<number | undefined>()
  const [saving, setSaving] = useState(false)
  /** 停用落了库、交接没做成（3014）之后：人已经是停用态，再点确认只补交接，不再停用一次。 */
  const [alreadyDisabled, setAlreadyDisabled] = useState(false)
  const handingOverOnly = !isDisable || alreadyDisabled

  useEffect(() => {
    let alive = true
    fetchHandoverPending(user.id)
      .then((p) => { if (alive) setPending(p) })
      .catch((e) => { if (alive) setPendingFailed(e instanceof Error ? e.message : '流程服务暂时不可用') })
    fetchUserOptions() // 只含在用账号
      .then((all) => { if (alive) setOptions(all.filter((o) => o.id !== user.id)) })
      .catch(() => undefined)
    return () => { alive = false }
  }, [user])

  const submit = async () => {
    if (handingOverOnly && toUserId === undefined) return
    setSaving(true)
    const to = options.find((o) => o.id === toUserId)
    try {
      if (!handingOverOnly) {
        if (toUserId === undefined) await disableUser(user.id)
        else await disableUser(user.id, toUserId)
        message.success(to ? `已停用，${optionLabel(to)} 接手他名下的审批` : '已停用')
      } else {
        const result = await handoverUser(user.id, toUserId as number)
        message.success(`已交接给 ${to ? optionLabel(to) : '交接人'}：改派 ${result.transferredTasks} 个待办，`
          + `${result.runningInstances} 个在途流程之后会派给交接人`)
      }
      onClose()
      onDone(true)
    } catch (e) {
      // 3014 = 人已停用、只是交接没做成：列表要刷（他已经是停用态）；弹窗切成「补交接」留着让操作者重试
      const partial = e instanceof ApiError && e.code === 3014
      message.error(e instanceof Error ? e.message : '操作失败')
      if (partial) { setAlreadyDisabled(true); onDone(true) }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={handingOverOnly ? `给 ${user.username} 指定交接人` : `停用用户 ${user.username}？`}
      open destroyOnClose
      okText={handingOverOnly ? '指定交接人' : '停 用'}
      okButtonProps={{ danger: !handingOverOnly, disabled: handingOverOnly && toUserId === undefined }}
      confirmLoading={saving}
      onOk={submit}
      onCancel={onClose}
    >
      {pendingFailed !== null ? (
        <Typography.Paragraph type="warning">
          没查到他名下在办的流程（{pendingFailed}），现在也指定不了交接人。
          {!handingOverOnly ? '停用要求先让他发出的委托规则失效，流程服务不通时停用同样会被拒绝，恢复后再来。' : '请稍后再试。'}
        </Typography.Paragraph>
      ) : pending === null ? (
        <Typography.Paragraph type="secondary">正在查他名下在办的流程…</Typography.Paragraph>
      ) : (
        <Typography.Paragraph>
          {pending.openTasks > 0 || pending.runningInstances > 0 ? (
            <>他名下还有 <Typography.Text strong>{pending.openTasks}</Typography.Text> 个未办理的审批待办、
              <Typography.Text strong>{pending.runningInstances}</Typography.Text> 个在途流程之后会走到他这一步。</>
          ) : (
            <>他名下没有未办理的审批，也没有在途流程会走到他这一步。</>
          )}
          {pending.handoverTo !== null && (
            <div>
              现任交接人：{pending.handoverName ?? pending.handoverTo}。重新指定后，仍在他名下的待办改派给新的人，已转出去的不追着改。
            </div>
          )}
        </Typography.Paragraph>
      )}
      {!handingOverOnly && <Typography.Paragraph>停用后他无法登录办理，他发出的委托规则一并失效。</Typography.Paragraph>}
      {alreadyDisabled && <Typography.Paragraph type="warning">该用户已停用，只是交接没有完成——选好交接人后再确认一次。</Typography.Paragraph>}
      <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>{HANDOVER_EFFECT}</Typography.Paragraph>
      <Select
        style={{ width: '100%' }} showSearch optionFilterProp="label" allowClear={!handingOverOnly}
        placeholder={handingOverOnly ? '选择交接人' : '可选：指定交接人（不选可之后在列表里补）'}
        options={options.map((o) => ({ value: o.id, label: optionLabel(o) }))}
        value={toUserId} onChange={(v) => setToUserId(v)}
        disabled={pendingFailed !== null}
        aria-label="交接人"
      />
    </Modal>
  )
}

/**
 * 删除用户的二次确认（用户 2026-12-20 定）：名下有未办结的审批时提醒——删后这些审批没有人能办、界面没有恢复入口；
 * 提醒归提醒，确认要删照删，不拦。查清名下在办的流程之前不给确认（提醒还没出来就能点，等于没提醒）。
 */
function DeleteUserModal({ user, onClose, onDone }: {
  user: AdminUser
  onClose: () => void
  onDone: () => void
}) {
  const [pending, setPending] = useState<HandoverPending | null>(null)
  const [lookupFailed, setLookupFailed] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const looking = pending === null && lookupFailed === null

  useEffect(() => {
    let alive = true
    fetchHandoverPending(user.id)
      .then((p) => { if (alive) setPending(p) })
      .catch((e) => { if (alive) setLookupFailed(e instanceof Error ? e.message : '流程服务暂时不可用') })
    return () => { alive = false }
  }, [user])

  const open = pending?.openTasks ?? 0
  const running = pending?.runningInstances ?? 0
  /** 会走到他这一步的在途流程有现任交接人接手：这些不算「没人能办」，删了照旧派给交接人（交接关系不随账号删除）。 */
  const covered = running > 0 && pending?.handoverTo != null
  const stuck = open > 0 || (running > 0 && !covered)
  const advice = user.status === 'ACTIVE' ? '建议先停用并指定交接人，再删除。' : '建议先指定交接人，再删除。'
  const handoverName = pending?.handoverName ?? String(pending?.handoverTo ?? '')

  return (
    <Modal
      title={`删除用户 ${user.username}？`}
      open destroyOnClose
      okText="确认删除"
      cancelText="取消"
      okButtonProps={{ danger: true, disabled: looking }}
      confirmLoading={deleting}
      onOk={async () => {
        setDeleting(true)
        try {
          await deleteUser(user.id)
          message.success(`已删除 ${user.username}`)
          onClose()
          onDone()
        } catch (e) {
          message.error(e instanceof Error ? e.message : '删除失败')
        } finally {
          setDeleting(false)
        }
      }}
      onCancel={onClose}
    >
      {lookupFailed !== null ? (
        <Typography.Paragraph type="warning">
          没查到他名下在办的流程（{lookupFailed}）——删除前请自行确认他手上没有没办完的审批。
        </Typography.Paragraph>
      ) : pending === null ? (
        <Typography.Paragraph type="secondary">正在查他名下在办的流程…</Typography.Paragraph>
      ) : open === 0 && running === 0 ? (
        <Typography.Paragraph>他名下没有未办理的审批，也没有在途流程会走到他这一步。</Typography.Paragraph>
      ) : (
        <Typography.Paragraph type={stuck ? 'danger' : undefined}>
          {open > 0 && (
            <span>他名下还有 <Typography.Text strong>{open}</Typography.Text> 个未办理的审批待办，删除后没有人能办，界面没有恢复入口。</span>
          )}
          {running > 0 && (covered ? (
            <span>{open > 0 ? '另有 ' : '他名下另有 '}<Typography.Text strong>{running}</Typography.Text> 个在途流程会走到他这一步，现任交接人 {handoverName} 会接手，删除后照旧。</span>
          ) : (
            <span>{open > 0 ? '另有 ' : '他名下另有 '}<Typography.Text strong>{running}</Typography.Text> 个在途流程会走到他这一步，删除后没有人能办。</span>
          ))}
          {stuck && <><br />{advice}</>}
        </Typography.Paragraph>
      )}
      <Typography.Paragraph>
        删除后该用户无法登录，他发的委托规则一并失效；界面没有恢复入口，用户名仍被占用，同名账号无法再创建。
      </Typography.Paragraph>
    </Modal>
  )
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
  /** 停用 / 指定交接人弹窗（审批交接见 HandoverModal） */
  const [dialog, setDialog] = useState<HandoverDialog | null>(null)
  /** 删除二次确认弹窗（见 DeleteUserModal） */
  const [deleteTarget, setDeleteTarget] = useState<AdminUser | null>(null)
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

  const batch = (enable: boolean) => {
    const ids = selectedRowKeys as number[]
    if (!ids.length) return
    const run = () => act(async () => {
      await batchUserStatus(ids, enable)
      message.success(`已批量${enable ? '启用' : '停用'} ${ids.length} 个用户`)
    })
    // 批量停用连带让他们发出的委托规则失效，也不带动交接——先确认；批量启用只是恢复，不必
    if (enable) { run(); return }
    Modal.confirm({
      title: `停用选中的 ${ids.length} 个用户？`,
      content: '停用后他们无法登录办理，发出的委托规则一并失效；名下有在办的审批不会自动交接（要交接的请单个停用，或停用后在列表里对该用户「指定交接人」）。',
      okText: '确认停用',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: run,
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
      title: '操作', width: 300,
      render: (_, u) => {
        const isSuper = u.userType === 'SUPER'
        return (
          <Space size="small">
            {isSuper && <Typography.Text type="secondary" style={{ fontSize: 12 }}>仅 admin 本人可操作</Typography.Text>}
            {!isSuper && (
              <>
                {u.status === 'ACTIVE'
                  // 停用走弹窗：名下有在办的审批时可顺手指定交接人（一点即停会把这些审批挂死在节点上）
                  ? <Button size="small" disabled={me?.id === u.id || !canManage} onClick={() => setDialog({ mode: 'disable', user: u })}>停用</Button>
                  : <>
                    <Button size="small" disabled={!canManage} onClick={() => act(() => enableUser(u.id))}>启用</Button>
                    <Button size="small" disabled={!canManage} onClick={() => setDialog({ mode: 'handover', user: u })}>指定交接人</Button>
                  </>}
                <Button size="small" icon={<KeyOutlined />} disabled={!canManage} onClick={() => resetPwd(u)}>重置密码</Button>
                <Button size="small" danger disabled={me?.id === u.id || !canManage} onClick={() => setDeleteTarget(u)}>删除</Button>
              </>
            )}
          </Space>
        )
      },
    },
  ]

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
      {dialog && (
        <HandoverModal dialog={dialog} onClose={() => setDialog(null)} onDone={(changed) => { if (changed) load() }} />
      )}
      {deleteTarget && (
        <DeleteUserModal user={deleteTarget} onClose={() => setDeleteTarget(null)} onDone={load} />
      )}
    </Card>
  )
}
