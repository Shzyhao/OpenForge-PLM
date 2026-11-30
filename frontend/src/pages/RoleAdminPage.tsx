import { useCallback, useEffect, useState } from 'react'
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
  const [members, setMembers] = useState<RoleMember[]>([])
  const [allUsers, setAllUsers] = useState<{ id: number; username: string }[]>([])
  const [permRole, setPermRole] = useState<Role | null>(null)
  const [perms, setPerms] = useState<PermNode[]>([])
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [saving, setSaving] = useState(false)
  const [pendingAdd, setPendingAdd] = useState<number[]>([])

  const load = useCallback(async () => {
    setLoading(true)
    try { setRoles(await fetchRoles()) } finally { setLoading(false) }
  }, [])

  useEffect(() => { load() }, [load])

  const openMembers = async (role: Role) => {
    setMemberRole(role)
    setMembers(await fetchRoleMembers(role.id))
    // v1.28 P3#20：搜索式选择（此前取前 100 截断——用户量超百后段用户选不到）
    import('../api/user').then(async ({ fetchUsers }) => {
      const page = await fetchUsers({ page: 1, pageSize: 50 })
      setAllUsers(page.list.map(u => ({ id: u.id, username: u.username })))
    })
  }

  /** 远程搜索用户（命中前 50；已选中项保留在选项列表，防 Select 值显示裸 id）。 */
  const searchUsers = async (keyword: string) => {
    if (!keyword.trim()) return
    const { fetchUsers } = await import('../api/user')
    const page = await fetchUsers({ page: 1, pageSize: 50, username: keyword.trim() })
    setAllUsers(prev => {
      const keep = prev.filter(u => pendingAdd.includes(u.id))
      const keepIds = new Set(keep.map(u => u.id))
      return [...keep, ...page.list
        .map(u => ({ id: u.id, username: u.username }))
        .filter(u => !keepIds.has(u.id))]
    })
  }

  const openPerms = async (role: Role) => {
    setPermRole(role)
    const all = await fetchAllPermissions()
    setPerms(all)
    const codes = await fetchRolePermissionIds(role.id)
    const codeSet = new Set(codes)
    setChecked(new Set(all.filter(p => codeSet.has(p.permCode)).map(p => p.id)))
  }

  const togglePerm = (id: number) => {
    setChecked(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  const saveMatrix = async () => {
    if (!permRole) return
    setSaving(true)
    try {
      await saveRolePermissions(permRole.id, Array.from(checked))
      message.success(`已保存 ${permRole.roleName} 的权限配置`)
      setPermRole(null)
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
          <a onClick={() => canPerm && canEditRole(r) && openPerms(r)} style={canPerm && canEditRole(r) ? undefined : GATED}><SafetyOutlined /> 权限配置</a>
          <a style={canEditRole(r) ? undefined : GATED} onClick={() => {
            if (!canEditRole(r)) return
            form.setFieldsValue({ id: r.id, roleName: r.roleName, description: r.description })
            setCreateOpen(true)
          }}>编辑</a>
          {canToggleRole(r) && (
            <a style={{ color: r.enabled === 0 ? '#52c41a' : '#faad14' }} onClick={() => void toggleRole(r)}>{r.enabled === 0 ? '启用' : '停用'}</a>
          )}
          {r.builtin !== 1 && (
            <a style={canEditRole(r) ? { color: '#ff4d4f' } : GATED} onClick={async () => {
              if (!canEditRole(r)) return
              try { await deleteRole(r.id); message.success('已删除'); load() }
              catch (e) { message.error(e instanceof Error ? e.message : '删除失败') }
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
              await createRole(values.roleCode, values.roleName)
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
        onCancel={() => setMemberRole(null)} width={480}
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 12 }}>
          用户列表：点击「＋」加入角色，点击「移除」解除（尚未加入的用户请先在列表上方的下拉框选择后点「批量」）。
        </Typography.Paragraph>
        <Space.Compact style={{ width: '100%', marginBottom: 12 }}>
          <Select mode="multiple" placeholder="搜索并选择要添加的用户（输入用户名）" style={{ width: '100%' }}
            showSearch filterOption={false} onSearch={(k) => void searchUsers(k)}
            value={pendingAdd} onChange={setPendingAdd}
            options={allUsers.filter(u => !members.some(m => m.id === u.id)).map(u => ({ value: u.id, label: u.username }))} />
          <Button type="primary" disabled={pendingAdd.length === 0 || !canAssign} onClick={async () => {
            if (!memberRole) return
            await addRoleMembers(memberRole.id, pendingAdd)
            setPendingAdd([])
            setMembers(await fetchRoleMembers(memberRole.id))
          }}>添加</Button>
        </Space.Compact>
        <List
          size="small" dataSource={members} rowKey="id" locale={{ emptyText: '暂无成员' }}
          renderItem={(m) => (
            <List.Item actions={[
              <a key="add" style={canAssign ? undefined : { color: '#bbb', pointerEvents: 'none' }} onClick={async () => {
                if (!memberRole || !canAssign) return
                await addRoleMembers(memberRole.id, [m.id]); setMembers(await fetchRoleMembers(memberRole.id))
              }}>＋</a>,
              <a key="remove" style={{ color: canAssign ? '#ff4d4f' : '#bbb', pointerEvents: canAssign ? undefined : 'none' }} onClick={async () => {
                if (!memberRole || !canAssign) return
                await removeRoleMember(memberRole.id, m.id); setMembers(await fetchRoleMembers(memberRole.id))
              }}>移除</a>,
            ]}>
              {m.username}（{m.displayName ?? '-'}）
            </List.Item>
          )}
        />
      </Modal>

      {/* 权限矩阵 */}
      <Modal
        title={`权限配置 — ${permRole?.roleName ?? ''}`} open={!!permRole} width={620}
        onOk={saveMatrix} confirmLoading={saving} onCancel={() => setPermRole(null)} okText="保存配置" okButtonProps={{ disabled: !canPerm }}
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
