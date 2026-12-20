import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { Button, Card, Checkbox, Form, Input, List, Modal, Select, Space, Table, Tag, Typography, message } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { PlusOutlined, ReloadOutlined, SafetyOutlined } from '@ant-design/icons'
import { usePerm } from '../perm/PermContext'
import {
  addRoleMembers, createRole, deleteRole, disableRole, enableRole, fetchAllPermissions, fetchRoleMembers,
  fetchRolePermissionIds, fetchRoles, removeRoleMember, saveRolePermissions, updateRole,
  type PermNode, type Role, type RoleMember,
} from '../api/user'

/** 无权限的写入口：置灰且不可点（后端同样按码位校验，前端门控只是不让人白点一次） */
const GATED: CSSProperties = { color: '#bbb', pointerEvents: 'none' }

/**
 * 弹窗「这一回打开」的令牌：seq 每次打开自增，current = 当前这一回（0 = 已关闭）。弹窗类异步回调回来时
 * 先核对「现在还是不是我这一回」——闭包里的目标是点击那一刻的值，请求在途时弹窗可能已关闭、切到别的目标、
 * 或关掉后又重新打开同一个，后到的响应照写就是串台。令牌不复用，重开同一个目标也分得清。
 */
function useOpenToken() {
  const ref = useRef({ seq: 0, current: 0 })
  return {
    open: () => { ref.current.current = ++ref.current.seq; return ref.current.current },
    close: () => { ref.current.current = 0 },
    current: () => ref.current.current,
    isCurrent: (token: number) => ref.current.current === token,
  }
}

/** 角色与权限管理页（方案 B/C 组：角色 CRUD + 成员 + 权限矩阵） */
export default function RoleAdminPage() {
  const { hasPerm, user } = usePerm()
  const canCreate = hasPerm('role:create')
  const canAssign = hasPerm('role:assign')
  const canPerm = hasPerm('perm:manage')
  const [roles, setRoles] = useState<Role[]>([])
  const [loading, setLoading] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [form] = Form.useForm()

  // 成员/矩阵弹窗状态
  const [memberRole, setMemberRole] = useState<Role | null>(null)
  /** 成员弹窗的打开令牌：成员请求在途时弹窗可能已关闭、切到别的角色、或关掉又重开了同一个——后到的响应
   *  写进去就是串台（显示别的角色的成员、清掉当前的选择）。 */
  const memberOpen = useOpenToken()
  /** 本回打开以来的搜索序号（后到的那次不再写入），以及是否已经应用过搜索结果（初始候选晚到时不覆盖搜索结果） */
  const memberSearches = useRef({ seq: 0, applied: false })
  /** 成员表回读的序号（自增，跨回打开不重置）：同一回里连续两次变更、或变更撞上还在途的初始加载时，
   *  后到的旧列表不得盖掉新的（此前只认打开令牌，后到的旧回读会把刚变更的结果盖回去）。 */
  const memberLoads = useRef(0)
  const [members, setMembers] = useState<RoleMember[]>([])
  const [allUsers, setAllUsers] = useState<{ id: number; username: string }[]>([])
  const [permRole, setPermRole] = useState<Role | null>(null)
  /** 权限矩阵的打开令牌：矩阵是覆盖式保存——A 的勾选晚到写进 B 的弹窗，一点保存就把 A 的权限集写进 B */
  const permOpen = useOpenToken()
  const [perms, setPerms] = useState<PermNode[]>([])
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [saving, setSaving] = useState(false)
  const [permLoading, setPermLoading] = useState(false)
  const [pendingAdd, setPendingAdd] = useState<number[]>([])
  /** 待添加的最新值：搜索结果合并时按「此刻」已选的用户保留选项——searchUsers 闭包里的 pendingAdd 是发起搜索
   *  那一刻的，在途期间新选的用户不在其中，会被挤出选项（下拉的标签退化成裸 id）。 */
  const pendingAddRef = useRef(pendingAdd)
  pendingAddRef.current = pendingAdd

  const load = useCallback(async () => {
    setLoading(true)
    try { setRoles(await fetchRoles()) } finally { setLoading(false) }
  }, [])

  useEffect(() => { load() }, [load])

  const openMembers = async (role: Role) => {
    const mine = memberOpen.open()
    memberSearches.current = { seq: 0, applied: false }
    const load = ++memberLoads.current
    setMemberRole(role)
    // 上一个角色的成员表不留在新标题下：加载在途时先清空
    setMembers([])
    // 待添加选择不跨次残留：上次选中却没点「添加」的用户，重开（或换一个角色）时不应仍处于待添加
    setPendingAdd([])
    // 加载被拒（角色已被别处删除等）：提示并关掉弹窗，不留一个成员表空着的弹窗（此前是未处理的 Promise 拒绝）
    try {
      const list = await fetchRoleMembers(role.id)
      if (memberOpen.isCurrent(mine) && memberLoads.current === load) setMembers(list)
    } catch (e) {
      // 弹窗已关 / 换了角色，或加载还在途时已有变更、变更后的回读先到：这次加载的结果作废
      if (!memberOpen.isCurrent(mine) || memberLoads.current !== load) return
      closeMembers()
      message.error(e instanceof Error ? e.message : '成员加载失败')
      return
    }
    // v1.28 P3#20：搜索式选择（此前取前 100 截断——用户量超百后段用户选不到）
    import('../api/user').then(async ({ fetchUsers }) => {
      const page = await fetchUsers({ page: 1, pageSize: 50 })
      // 弹窗已关 / 换了角色，或已经应用过搜索结果：初始候选晚到时不写进别的弹窗、不覆盖搜索结果
      if (memberOpen.isCurrent(mine) && !memberSearches.current.applied) {
        setAllUsers(page.list.map(u => ({ id: u.id, username: u.username })))
      }
    }).catch(() => {
      // 弹窗已关或换了角色：不为已经不存在的弹窗弹提示
      if (memberOpen.isCurrent(mine)) message.error('候选用户加载失败，可在下拉框里输入用户名搜索')
    })
  }

  const closeMembers = () => {
    memberOpen.close()
    setMemberRole(null)
  }

  /**
   * 成员变更后刷新成员简表；请求被拒时给出提示并保留现场（此前无兜底：失败时界面没有任何反应）。
   * 返回后续动作是否仍归这一回打开的弹窗：请求在途时弹窗已关闭、换了角色或重开过，就不动当前弹窗的状态。
   */
  const changeMembers = async (change: () => Promise<unknown>, fallback: string): Promise<boolean> => {
    if (!memberRole) return false
    const mine = memberOpen.current()
    if (mine === 0) return false
    const roleId = memberRole.id
    const detail = (e: unknown) => (e instanceof Error ? e.message : fallback)
    let changed = false
    let reload = 0
    try {
      await change()
      changed = true
      reload = ++memberLoads.current
      const list = await fetchRoleMembers(roleId)
      if (memberOpen.isCurrent(mine) && memberLoads.current === reload) setMembers(list)
      return memberOpen.isCurrent(mine)
    } catch (e) {
      // 变更已提交、只是回读失败：如实说「已提交」，别报成「添加失败」让人重复提交。
      // 回读已被之后的一次回读取代（同一回里又做了变更）：成员表的成败由后一次负责，这次不再提示
      if (!changed || memberLoads.current === reload) {
        message.error(changed ? `已提交，但成员列表刷新失败：${detail(e)}` : detail(e))
      }
      return changed && memberOpen.isCurrent(mine)
    }
  }

  /** 远程搜索用户（命中前 50；已选中项保留在选项列表，防 Select 值显示裸 id）。 */
  const searchUsers = async (keyword: string) => {
    if (!keyword.trim()) return
    const mine = memberOpen.current()
    const search = ++memberSearches.current.seq
    try {
      const { fetchUsers } = await import('../api/user')
      const page = await fetchUsers({ page: 1, pageSize: 50, username: keyword.trim() })
      // 弹窗已关 / 换了角色，或之后又搜了别的关键词：这次的结果不再写入
      if (!memberOpen.isCurrent(mine) || memberSearches.current.seq !== search) return
      memberSearches.current.applied = true
      setAllUsers(prev => {
        const keep = prev.filter(u => pendingAddRef.current.includes(u.id))
        const keepIds = new Set(keep.map(u => u.id))
        return [...keep, ...page.list
          .map(u => ({ id: u.id, username: u.username }))
          .filter(u => !keepIds.has(u.id))]
      })
    } catch (e) {
      // 搜索失败不影响之后晚到的初始候选（applied 只在成功时置位）；弹窗已关就不提示
      if (memberOpen.isCurrent(mine) && memberSearches.current.seq === search) {
        message.error(e instanceof Error ? e.message : '用户搜索失败')
      }
    }
  }

  const openPerms = async (role: Role) => {
    const mine = permOpen.open()
    setPermRole(role)
    // 不带上一个角色的勾选，加载完成前不能保存：矩阵是覆盖式保存，拿旧勾选（或空集）一点就把角色权限改掉
    setChecked(new Set())
    setPermLoading(true)
    try {
      const all = await fetchAllPermissions()
      const codes = await fetchRolePermissionIds(role.id)
      if (!permOpen.isCurrent(mine)) return
      setPerms(all)
      const codeSet = new Set(codes)
      setChecked(new Set(all.filter(p => codeSet.has(p.permCode)).map(p => p.id)))
    } catch (e) {
      if (!permOpen.isCurrent(mine)) return
      closePerms()
      message.error(e instanceof Error ? e.message : '权限加载失败')
    } finally {
      if (permOpen.isCurrent(mine)) setPermLoading(false)
    }
  }

  const closePerms = () => {
    permOpen.close()
    setPermRole(null)
  }

  const togglePerm = (id: number) => {
    setChecked(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  const saveMatrix = async () => {
    // 保存在途不重复提交：矩阵是覆盖式保存，连点两次、载荷不同而响应乱序时后到的旧集合会盖掉新集合
    if (!permRole || permLoading || saving) return
    const mine = permOpen.current()
    setSaving(true)
    try {
      await saveRolePermissions(permRole.id, Array.from(checked))
      message.success(`已保存 ${permRole.roleName} 的权限配置`)
      // 保存在途时弹窗已被关掉、又打开了别的角色：不关别人的弹窗
      if (permOpen.isCurrent(mine)) closePerms()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '保存失败')
    } finally { setSaving(false) }
  }

  const canEditRole = (r: Role) => canCreate && (r.tenantId !== 0 || user?.userType === 'SUPER')
  // 管理员组是次级管理员的引导角色：后端仅固定 admin 可停用，前端同步不展示入口
  const canToggleRole = (r: Role) => canEditRole(r) && (r.roleCode !== 'ADMINS' || user?.userType === 'SUPER')

  const toggleRole = async (r: Role) => {
    const enable = r.enabled === 0
    const run = async () => {
      try {
        if (enable) await enableRole(r.id); else await disableRole(r.id)
        message.success(enable ? `已启用 ${r.roleName}` : `已停用 ${r.roleName}（成员绑定保留）`)
        load()
      } catch (e) { message.error(e instanceof Error ? e.message : '操作失败') }
    }
    if (enable) { await run(); return }
    Modal.confirm({
      title: `确认停用角色 ${r.roleName}？`,
      content: '停用后该角色的全部成员立即失去其权限点，绑定关系保留，可随时重新启用。',
      okText: '确认停用', okButtonProps: { danger: true },
      onOk: run,
    })
  }

  /** 删除不可恢复（权限配置一并清除）：二次确认，与停用角色同款；仍有成员时由后端拒绝。 */
  const removeRole = (r: Role) => {
    Modal.confirm({
      title: `删除角色 ${r.roleName}？`,
      content: '删除后该角色的权限配置一并清除，不可恢复；仍有成员的角色需先移除成员。',
      okText: '确认删除',
      okButtonProps: { danger: true },
      onOk: async () => {
        try { await deleteRole(r.id); message.success('已删除'); load() }
        catch (e) { message.error(e instanceof Error ? e.message : '删除失败') }
      },
    })
  }

  const columns: ColumnsType<Role> = [
    { title: '编码', dataIndex: 'roleCode', width: 130 },
    {
      title: '名称', dataIndex: 'roleName', width: 130,
      render: (name: string, r) => (
        <Space size={4}>
          <span>{name}</span>
          {r.enabled === 0 && <Tag color="default">已停用</Tag>}
        </Space>
      ),
    },
    { title: '描述', dataIndex: 'description' },
    { title: '内置', dataIndex: 'builtin', width: 70, render: (b: number) => b === 1 ? <Tag>内置</Tag> : <Tag color="blue">自定义</Tag> },
    {
      title: '操作', width: 320,
      render: (_, r) => (
        <Space size="small">
          {/* 写按钮按后端码位门控（2026-11-29 五域审查：此前只靠菜单遮挡） */}
          <a style={canAssign ? undefined : GATED} onClick={() => { if (canAssign) void openMembers(r) }}>成员</a>
          {/* 权限矩阵保存对平台共享角色（tenant 0）仅平台管理员可改——入口同步按租户范围门控，
              避免非平台租户管理员打开矩阵编辑后被保存拒绝（2026-11-30 子代理审查） */}
          <a onClick={() => { if (canPerm && canEditRole(r)) void openPerms(r) }} style={canPerm && canEditRole(r) ? undefined : GATED}><SafetyOutlined /> 权限配置</a>
          <a style={canEditRole(r) ? undefined : GATED} onClick={() => {
            if (!canEditRole(r)) return
            form.setFieldsValue({ id: r.id, roleName: r.roleName, description: r.description })
            setCreateOpen(true)
          }}>编辑</a>
          {canToggleRole(r) && (
            <a style={{ color: r.enabled === 0 ? '#52c41a' : '#faad14' }} onClick={() => void toggleRole(r)}>{r.enabled === 0 ? '启用' : '停用'}</a>
          )}
          {r.builtin !== 1 && (
            <a style={canEditRole(r) ? { color: '#ff4d4f' } : GATED} onClick={() => {
              if (!canEditRole(r)) return
              removeRole(r)
            }}>删除</a>
          )}
        </Space>
      ),
    },
  ]

  const menus = perms.filter(p => p.permType === 'MENU')
  const operations = perms.filter(p => p.permType === 'OPERATION')

  return (
    <Card
      title={<Typography.Text strong>角色与权限</Typography.Text>}
      extra={
        <Space>
          <Button icon={<ReloadOutlined />} onClick={load} />
          <Button type="primary" icon={<PlusOutlined />} disabled={!canCreate} onClick={() => { form.resetFields(); setCreateOpen(true) }}>新建角色</Button>
        </Space>
      }
    >
      <Table<Role> rowKey="id" columns={columns} dataSource={roles} loading={loading} size="middle"
        pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }} />

      {/* 新建/编辑角色 */}
      <Modal
        title={form.getFieldValue('id') ? '编辑角色' : '新建角色'} open={createOpen} destroyOnClose
        onOk={async () => {
          const values = await form.validateFields()
          try {
            if (values.id) {
              await updateRole(values.id, values.roleName, values.description)
              message.success('已更新')
            } else {
              await createRole(values.roleCode, values.roleName, values.description)
              message.success('已创建，可继续配置权限')
            }
            setCreateOpen(false); load()
          } catch (e) { message.error(e instanceof Error ? e.message : '保存失败') }
        }}
        onCancel={() => setCreateOpen(false)}
      >
        <Form form={form} layout="vertical">
          <Form.Item name="id" hidden><Input /></Form.Item>
          {!form.getFieldValue('id') && (
            <Form.Item name="roleCode" label="角色编码" rules={[{ required: true }]}>
              <Input placeholder="如 QA_LEAD（唯一，创建后不可改）" />
            </Form.Item>
          )}
          <Form.Item name="roleName" label="角色名称" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="description" label="描述"><Input.TextArea rows={2} /></Form.Item>
        </Form>
      </Modal>

      {/* 成员管理 */}
      <Modal
        title={`成员 — ${memberRole?.roleName ?? ''}`} open={!!memberRole} footer={null}
        onCancel={closeMembers} width={480}
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 12 }}>
          在上方下拉框搜索并选择要添加的用户，点「添加」加入角色；点「移除」解除成员。
        </Typography.Paragraph>
        <Space.Compact style={{ width: '100%', marginBottom: 12 }}>
          <Select mode="multiple" placeholder="搜索并选择要添加的用户（输入用户名）" style={{ width: '100%' }}
            showSearch filterOption={false} onSearch={(k) => void searchUsers(k)}
            value={pendingAdd} onChange={setPendingAdd}
            options={allUsers.filter(u => !members.some(m => m.id === u.id)).map(u => ({ value: u.id, label: u.username }))} />
          <Button type="primary" disabled={pendingAdd.length === 0 || !canAssign} onClick={async () => {
            if (!memberRole) return
            const ids = pendingAdd
            if (await changeMembers(() => addRoleMembers(memberRole.id, ids), '添加失败')) setPendingAdd([])
          }}>添加</Button>
        </Space.Compact>
        {/* 列表里都是已加入的成员：只给「移除」——此前成员行上还挂着一个「＋」，调的仍是「添加成员」，点了是空操作 */}
        <List
          size="small" dataSource={members} rowKey="id" locale={{ emptyText: '暂无成员' }}
          renderItem={(m) => (
            <List.Item actions={[
              <a key="remove" style={canAssign ? { color: '#ff4d4f' } : GATED} onClick={() => {
                if (!memberRole || !canAssign) return
                void changeMembers(() => removeRoleMember(memberRole.id, m.id), '移除失败')
              }}>移除</a>,
            ]}>
              {m.username}（{m.displayName ?? '-'}）
            </List.Item>
          )}
        />
      </Modal>

      {/* 权限矩阵：加载完成前「保存配置」不可点——保存是覆盖式的。加载态别走 confirmLoading：
          antd Modal 在 confirmLoading 期间连关闭 / 取消 / Esc 一并忽略，加载卡住时用户关不掉弹窗。
          注意 okButtonProps.loading 会盖掉 confirmLoading 给按钮的 loading——保存中的转圈与禁点要在这里一并给 */}
      <Modal
        title={`权限配置 — ${permRole?.roleName ?? ''}`} open={!!permRole} width={620}
        onOk={saveMatrix} confirmLoading={saving} onCancel={closePerms} okText="保存配置"
        okButtonProps={{ disabled: !canPerm || permLoading || saving, loading: permLoading || saving }}
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          菜单权限控制界面可见；操作权限控制界面内按钮（每个界面具备独立的增删改查权限）。
        </Typography.Paragraph>
        <Typography.Title level={5} style={{ fontSize: 13 }}>界面（菜单）权限</Typography.Title>
        <Space wrap size={[8, 4]}>
          {menus.map(m => (
            <Checkbox key={m.id} checked={checked.has(m.id)} onChange={() => togglePerm(m.id)}>
              {m.permName}
            </Checkbox>
          ))}
        </Space>
        <Typography.Title level={5} style={{ fontSize: 13, marginTop: 16 }}>操作权限</Typography.Title>
        <Space wrap size={[8, 4]}>
          {operations.map(o => (
            <Checkbox key={o.id} checked={checked.has(o.id)} onChange={() => togglePerm(o.id)}>
              {o.permName}
            </Checkbox>
          ))}
        </Space>
      </Modal>
    </Card>
  )
}
