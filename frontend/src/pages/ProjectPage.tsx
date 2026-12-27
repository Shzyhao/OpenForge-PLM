import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import {
  Button, Card, DatePicker, Form, Input, List, Modal, Popconfirm, Select, Space, Tag, Typography, message,
  type SelectProps,
} from 'antd'
import { CheckOutlined, PlusOutlined, RightOutlined, ReloadOutlined } from '@ant-design/icons'
import dayjs, { type Dayjs } from 'dayjs'
import {
  addProjectTask, closeProject, createProject, deleteProject, deleteProjectTask, fetchProjectTasks, fetchProjects, moveTask,
  updateProject, updateProjectTask, type Project, type ProjectTask,
} from '../api/project'
import { fetchUserOptions, type UserOption } from '../api/user'
import { usePerm } from '../perm/PermContext'

const TASK_ACTIONS: Record<string, { next: string; label: string }> = {
  TODO: { next: 'DOING', label: '开始' },
  DOING: { next: 'DONE', label: '完成' },
}

const USER_LABEL = (u: UserOption) => (u.displayName && u.displayName !== u.username ? `${u.displayName}（${u.username}）` : u.username)
/** 无管理权限时列表项的写入口：置灰且不响应（下拉里没有「禁用」态的链接可写） */
const MUTED: CSSProperties = { color: '#bbb', pointerEvents: 'none' }

/** 计划起止两个日期框（新建与编辑共用）：结束不早于开始在行内拦下。结束依赖开始——开始改了，结束跟着重校验 */
function PlanRangeFields() {
  return (
    <Space size={16} style={{ display: 'flex' }} align="start">
      <Form.Item name="plannedStart" label="计划开始">
        <DatePicker />
      </Form.Item>
      <Form.Item name="plannedEnd" label="计划结束" dependencies={['plannedStart']}
        rules={[({ getFieldValue }) => ({
          validator(_, value: Dayjs | undefined) {
            const start: Dayjs | undefined = getFieldValue('plannedStart')
            if (value && start && value.isBefore(start)) return Promise.reject(new Error('计划结束日期不能早于开始日期'))
            return Promise.resolve()
          },
        })]}>
        <DatePicker />
      </Form.Item>
    </Space>
  )
}

/** 负责人下拉（新建 / 编辑项目与编辑任务的执行人共用）：可搜索、可清空。
 *  Form.Item 只给它直接包着的那一个元素注入 value / onChange——这里要把透传进来的属性原样交给 Select */
function OwnerSelect({ owners, ...rest }: { owners: UserOption[] } & SelectProps<number>) {
  return <Select<number> allowClear showSearch optionFilterProp="label" placeholder="未指定"
    options={owners.map((u) => ({ value: u.id, label: USER_LABEL(u) }))} {...rest} />
}

/** 编辑弹窗表单的取值（提交时再转成接口体：日期转 YYYY-MM-DD、留空的转 null） */
interface EditValues {
  name: string
  description?: string
  ownerId?: number
  plannedStart?: Dayjs
  plannedEnd?: Dayjs
}

const toEditValues = (p: Project): EditValues => ({
  name: p.name,
  description: p.description ?? undefined,
  ownerId: p.ownerId ?? undefined,
  plannedStart: p.plannedStart ? dayjs(p.plannedStart) : undefined,
  plannedEnd: p.plannedEnd ? dayjs(p.plannedEnd) : undefined,
})

/** 任务编辑弹窗表单的取值（标题 / 执行人 / 截止日期） */
interface TaskEditValues {
  title: string
  assigneeId?: number
  dueDate?: Dayjs
}

const toTaskValues = (t: ProjectTask): TaskEditValues => ({
  title: t.title,
  assigneeId: t.assigneeId ?? undefined,
  dueDate: t.dueDate ? dayjs(t.dueDate) : undefined,
})

/** 项目表单的取值 → 接口体（新建与编辑同一口径：名称去首尾空白、描述留空转 null、日期转 YYYY-MM-DD、没填的可选项发 null） */
const toProjectBody = (values: EditValues) => ({
  name: values.name.trim(),
  description: values.description?.trim() || null,
  ownerId: values.ownerId ?? null,
  plannedStart: values.plannedStart?.format('YYYY-MM-DD') ?? null,
  plannedEnd: values.plannedEnd?.format('YYYY-MM-DD') ?? null,
})

/** 项目管理页（M6）：项目列表 + 任务看板（轻量三态流转） */
export default function ProjectPage() {
  const { hasPerm } = usePerm()
  const canManage = hasPerm('project:manage')
  const [projects, setProjects] = useState<Project[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<Project | null>(null)
  const [tasks, setTasks] = useState<ProjectTask[]>([])
  const [createOpen, setCreateOpen] = useState(false)
  const creatingRef = useRef(false)   // 防双击双建（审查 P2：五页新建弹窗双击双建实纱）
  const doCreateProject = async () => {
    if (creatingRef.current) return
    creatingRef.current = true
    try {
      // 校验不过时 validateFields 抛的是表单的错误对象（不是 Error）：表单自己标红，这里接住、不弹提示、不发请求
      // （此前只包了 finally、没接——空表单点确定会留下一个未处理的 Promise 拒绝）
      const values = await form.validateFields().catch(() => null)
      if (!values) return
      const project = await createProject(toProjectBody(values as EditValues))
      message.success(`创建成功：${project.projectNumber}`)
      setCreateOpen(false)
      form.resetFields()
      // 新建的项目排在第 1 页（按 id 倒序）：停在后页时留在原页看不到它
      if (page !== 1) setPage(1)
      else load()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '创建失败')
    } finally {
      creatingRef.current = false
    }
  }

  const [taskTitle, setTaskTitle] = useState('')
  const [form] = Form.useForm()
  // 编辑弹窗（2026-12-26 批：此前项目页没有编辑、删除入口）
  const [editOpen, setEditOpen] = useState(false)
  const [editing, setEditing] = useState<Project | null>(null)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)   // 防双击双提交（与新建同一个口径）
  const [owners, setOwners] = useState<UserOption[]>([])
  // 用户清单的令牌：只认最后一次打开弹窗（新建 / 编辑项目、编辑任务）的那一次
  const ownersSeq = useRef(0)
  const [editForm] = Form.useForm()
  // 任务面板的令牌：只认最后一次打开 / 刷新的那一次——先点甲再点乙，甲的任务响应晚到不能盖掉乙的
  const tasksSeq = useRef(0)
  // 写操作的在途判断：慢响应下连点「添加」会建出重复任务（创建不幂等）；连点「结项」「开始」的第二下会被后端以状态不合法拒掉
  // （按项目 / 按任务记，别用单个开关：甲的在途时乙的入口不该被吞）
  const addingRef = useRef(new Set<number>())
  const movingRef = useRef(new Set<number>())
  const closingRef = useRef(new Set<number>())
  const deletingRef = useRef(new Set<number>())
  const removingTaskRef = useRef(new Set<number>())
  // 任务编辑弹窗（2026-12-27 批：此前任务只有添加与流转——标题写错了没法改、建多了没法删）
  const [taskEditing, setTaskEditing] = useState<ProjectTask | null>(null)
  const [taskEditOpen, setTaskEditOpen] = useState(false)
  const [taskSaving, setTaskSaving] = useState(false)
  const taskSavingRef = useRef(false)   // 防双击双提交（与项目编辑同一个口径）
  const [taskForm] = Form.useForm()
  // 任务面板此刻选着哪个项目：写操作回来时面板还选着它，才重拉它的任务
  // （不能拿令牌比：提交期间点过刷新令牌就变了，这次重拉会落空、新任务不出来）
  const selectedRef = useRef<number | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await fetchProjects(page)
      setProjects(result.list)
      setTotal(result.total)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [page])

  useEffect(() => { load() }, [load])

  /** 拉某个项目的任务并显示；期间又打开 / 刷新了别的，这次的结果作废（面板已经是别的项目的）。 */
  const loadTasks = async (project: Project) => {
    const seq = ++tasksSeq.current
    try {
      const rows = await fetchProjectTasks(project.id)
      if (seq === tasksSeq.current) setTasks(rows)
    } catch (e) {
      if (seq === tasksSeq.current) message.error(e instanceof Error ? e.message : '任务加载失败')
    }
  }

  const openProject = (project: Project) => {
    setSelected(project)
    selectedRef.current = project.id
    setTasks([])   // 换了项目：不借新标题显示上一个项目的任务
    loadTasks(project)
  }

  const reload = () => {
    load()
    if (selected) loadTasks(selected)
  }

  const close = async (project: Project) => {
    if (closingRef.current.has(project.id)) return
    closingRef.current.add(project.id)
    try {
      await closeProject(project.id)
      message.success('已结项')
      // 列表重绘之前「结项」入口还在：等列表回来再解开在途标记，这中间再点一下不会发出第二次
      await load()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '结项失败')
    } finally {
      closingRef.current.delete(project.id)
    }
  }

  const addTask = async () => {
    if (!selected) return
    const title = taskTitle.trim()
    if (!title || addingRef.current.has(selected.id)) return
    const project = selected
    addingRef.current.add(project.id)
    try {
      await addProjectTask(project.id, title)
      // 输入框是所有项目共用的：提交期间切到别的项目、改了标题，这次成功不能把它清掉
      setTaskTitle((current) => (current.trim() === title ? '' : current))
      if (selectedRef.current === project.id) await loadTasks(project)   // 提交期间换了项目，就不往面板里刷它的任务
    } catch (e) {
      // 此前失败是静默的：已结项的项目点「添加」没反应也不提示
      message.error(e instanceof Error ? e.message : '添加任务失败')
    } finally {
      addingRef.current.delete(project.id)
    }
  }

  const move = async (task: ProjectTask, next: string) => {
    if (!selected || movingRef.current.has(task.id)) return
    movingRef.current.add(task.id)
    const project = selected
    try {
      await moveTask(task.id, next)
      if (selectedRef.current === project.id) await loadTasks(project)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '任务流转失败')
    } finally {
      movingRef.current.delete(task.id)
    }
  }

  // ===== 任务的编辑 / 删除（2026-12-27 批）=====

  const openTaskEdit = (t: ProjectTask) => {
    setTaskEditing(t)
    // 显式回填这一条的值（与项目编辑同一个坑：表单仓库跨弹窗留存，只靠 initialValues 会带出上一条的）
    taskForm.resetFields()
    taskForm.setFieldsValue(toTaskValues(t))
    loadOwners(t.assigneeId)
    setTaskEditOpen(true)
  }

  const saveTaskEdit = async () => {
    if (!taskEditing || taskSavingRef.current) return
    const task = taskEditing
    // 在途标记先于校验占上：校验是异步的，这期间连点的第二下不能漏过去
    taskSavingRef.current = true
    setTaskSaving(true)
    try {
      let values: TaskEditValues
      try {
        values = await taskForm.validateFields()
      } catch {
        return   // 校验不过：表单自己标红
      }
      await updateProjectTask(task.id, {
        title: values.title.trim(),
        assigneeId: values.assigneeId ?? null,
        dueDate: values.dueDate?.format('YYYY-MM-DD') ?? null,
      })
      message.success('任务已更新')
      setTaskEditOpen(false)
      // 提交期间切了项目：面板已是别的项目的，不往里刷它的任务
      if (selectedRef.current === task.projectId && selected) await loadTasks(selected)
    } catch (e) {
      // 弹窗不关，改了再提交（如并发下项目刚被结项：接口拒，原因照原样提示）
      message.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      taskSavingRef.current = false
      setTaskSaving(false)
    }
  }

  const removeTask = async (task: ProjectTask) => {
    if (removingTaskRef.current.has(task.id)) return
    removingTaskRef.current.add(task.id)
    try {
      await deleteProjectTask(task.id)
      message.success('任务已删除')
      if (selectedRef.current === task.projectId && selected) await loadTasks(selected)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '删除任务失败')
    } finally {
      removingTaskRef.current.delete(task.id)
    }
  }

  // ===== 编辑 / 删除（2026-12-26 批）=====

  /** 载入下拉的用户清单（项目负责人 / 任务执行人共用——几个弹窗不会同时开）：登录即可拉的轻量清单。
   *  当前值不在清单里（如已停用被滤掉）时补一项占位，免得下拉里只剩一个数字；清单拉不到时也还剩这一项，照常可提交 */
  const loadOwners = (current: number | null) => {
    const seq = ++ownersSeq.current
    const placeholder: UserOption[] = current == null ? [] : [{ id: current, username: `用户 #${current}`, displayName: null }]
    setOwners(placeholder)
    fetchUserOptions().then((list) => {
      // 只认最后一次打开的那一次：打开甲立刻关掉再打开乙，甲的清单晚到不能盖掉乙的占位项
      if (seq !== ownersSeq.current) return
      const kept = current != null && !list.some((u) => u.id === current) ? placeholder : []
      setOwners([...list, ...kept])
    }).catch(() => undefined)
  }

  const openCreate = () => {
    loadOwners(null)
    setCreateOpen(true)
  }

  const openEdit = (p: Project) => {
    setEditing(p)
    // 表单显式回填这一条的值（清掉上一次的校验痕迹）：表单仓库跨弹窗留存，initialValues 只在表单第一次挂载时生效——
    // 只靠它的话，关掉甲再打开乙，标题是乙的、字段带出的还是甲的，一保存就把甲的内容写进乙
    editForm.resetFields()
    editForm.setFieldsValue(toEditValues(p))
    loadOwners(p.ownerId)
    setEditOpen(true)   // 表单随弹窗挂载，初值走 initialValues
  }

  const doSave = async () => {
    if (!editing || savingRef.current) return
    // 在途标记先于校验占上：校验是异步的，这期间连点的第二下不能漏过去（与新建同一口径）
    savingRef.current = true
    setSaving(true)
    try {
      let values: EditValues
      try {
        values = await editForm.validateFields()
      } catch {
        return   // 校验不过：表单自己标红
      }
      const updated = await updateProject(editing.id, toProjectBody(values))
      message.success('项目已更新')
      setEditOpen(false)
      // 任务面板里选着的正是它：面板标题跟着新数据走
      if (selectedRef.current === updated.id) setSelected(updated)
      await load()
    } catch (e) {
      // 此前（新建）失败只提示；这里同样弹窗不关，改了再提交
      message.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const remove = async (p: Project) => {
    if (deletingRef.current.has(p.id)) return
    deletingRef.current.add(p.id)
    try {
      await deleteProject(p.id)
      message.success(`已删除：${p.projectNumber}（可在回收站恢复）`)
      // 任务面板里选着的正是它：面板收起（项目已进回收站）
      if (selectedRef.current === p.id) {
        setSelected(null)
        selectedRef.current = null
        setTasks([])
      }
      // 删的是本页最后一条且不在第 1 页 → 退回上一页（否则停在一个空页上）
      if (page !== 1 && projects.length <= 1) setPage(page - 1)
      else await load()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '删除失败')
    } finally {
      deletingRef.current.delete(p.id)
    }
  }

  return (
    <Card
      title={<Typography.Text strong>项目管理</Typography.Text>}
      extra={
        <Space>
          <Button icon={<ReloadOutlined />} onClick={reload} />
          <Button type="primary" icon={<PlusOutlined />} disabled={!canManage} onClick={openCreate}>新建项目</Button>
        </Space>
      }
    >
      <Space align="start" style={{ width: '100%' }}>
        <List<Project>
          style={{ width: 340, marginRight: 24 }}
          loading={loading} dataSource={projects} rowKey="id" size="small"
          pagination={{ current: page, total, pageSize: 10, onChange: setPage, size: 'small' }}
          renderItem={(p) => (
            <List.Item
              actions={[
                ...(p.status === 'ACTIVE'
                  ? [<a key="open" onClick={() => openProject(p)}>打开</a>,
                     // 编辑只对进行中的项目开放（已结项的接口也拒）；无权限时除了置灰，处理器里也判一次
                     <a key="edit" style={canManage ? undefined : MUTED}
                       onClick={() => { if (canManage) openEdit(p) }}>编辑</a>,
                     <a key="close" style={canManage ? undefined : MUTED} onClick={() => close(p)}>结项</a>]
                  : [<Tag key="closed" color="default">已结项</Tag>]),
                // 无权限时置灰且不响应：与「结项」同一处理
                <Popconfirm key="del" title="删除该项目？" description="移入回收站，可在回收站恢复。"
                  okText="删除" cancelText="取消" okButtonProps={{ danger: true }}
                  onConfirm={() => remove(p)} disabled={!canManage}>
                  <Typography.Link type={canManage ? 'danger' : undefined}
                    style={canManage ? undefined : { ...MUTED }}>删除</Typography.Link>
                </Popconfirm>,
              ]}
            >
              <List.Item.Meta
                title={<Space>{p.name}<Typography.Text code style={{ fontSize: 11 }}>{p.projectNumber}</Typography.Text></Space>}
                description={
                  <>
                    {p.description ?? ''}
                    {(p.plannedStart || p.plannedEnd) && (
                      <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
                        计划：{p.plannedStart ?? '…'} ~ {p.plannedEnd ?? '…'}
                      </Typography.Text>
                    )}
                  </>
                }
              />
            </List.Item>
          )}
        />

        {selected ? (
          <Card size="small" title={`任务 — ${selected.name}`} style={{ flex: 1 }} extra={
            <Space.Compact>
              <Input size="small" placeholder="新任务标题" style={{ width: 180 }}
                value={taskTitle} onChange={(e) => setTaskTitle(e.target.value)} />
              <Button size="small" type="primary" icon={<PlusOutlined />} disabled={!canManage} onClick={addTask}>添加</Button>
            </Space.Compact>
          }>
            <List<ProjectTask>
              dataSource={tasks} rowKey="id" size="small"
              locale={{ emptyText: '暂无任务' }}
              renderItem={(t) => {
                const action = TASK_ACTIONS[t.status]
                return (
                  <List.Item
                    actions={[
                      ...(action
                        ? [<Button key="move" size="small" disabled={!canManage} type={t.status === 'DOING' ? 'primary' : 'default'}
                            icon={t.status === 'DOING' ? <CheckOutlined /> : <RightOutlined />}
                            onClick={() => move(t, action.next)}>
                            {action.label}
                          </Button>]
                        : [<Tag key="done" color="success">已完成</Tag>]),
                      // 编辑 / 删除要有管理权限：无权限时置灰且不响应（与列表项的入口同一处理）。
                      // 已结项项目的任务接口会拒（与加任务同口径），页面把原因提示出来
                      <a key="edit" style={canManage ? undefined : MUTED}
                        onClick={() => { if (canManage) openTaskEdit(t) }}>编辑</a>,
                      <Popconfirm key="del" title="删除该任务？" description="删除后不可恢复。"
                        okText="删除" cancelText="取消" okButtonProps={{ danger: true }}
                        onConfirm={() => removeTask(t)} disabled={!canManage}>
                        <Typography.Link type={canManage ? 'danger' : undefined}
                          style={canManage ? undefined : { ...MUTED }}>删除</Typography.Link>
                      </Popconfirm>,
                    ]}
                  >
                    <Space>
                      <Tag color={t.status === 'TODO' ? 'default' : t.status === 'DOING' ? 'processing' : 'success'}>{t.status}</Tag>
                      {t.title}
                    </Space>
                  </List.Item>
                )
              }}
            />
          </Card>
        ) : (
          <Typography.Text type="secondary" style={{ flex: 1 }}>← 选择一个项目查看任务</Typography.Text>
        )}
      </Space>

      <Modal
        title="新建项目" open={createOpen} destroyOnClose
        onOk={doCreateProject}
        onCancel={() => setCreateOpen(false)}
      >
        <Form form={form} layout="vertical">
          <Form.Item name="name" label="项目名称"
            rules={[{ required: true, message: '请输入名称' }, { max: 255, message: '名称不超过 255 个字符' }]}>
            <Input maxLength={255} placeholder="如：新型密封件研发" />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea rows={3} />
          </Form.Item>
          {/* 负责人与计划起止（2026-12-27 批）：此前新建只有名称 / 描述，要建完再编辑才补得上；日期先后的行内校验与编辑同一套 */}
          <Form.Item name="ownerId" label="负责人">
            <OwnerSelect owners={owners} />
          </Form.Item>
          <PlanRangeFields />
        </Form>
      </Modal>

      <Modal
        title={editing ? `编辑项目 ${editing.projectNumber}` : '编辑项目'} open={editOpen} destroyOnHidden
        onOk={doSave}
        onCancel={() => setEditOpen(false)}
        okText="保存" cancelText="取消"
        // 在途时确定键禁点挡重复提交；转圈延迟出（快操作立即出现又消失的加载图标会卡在离场态）
        okButtonProps={{ disabled: saving, loading: saving ? { delay: 300 } : false }}
        cancelButtonProps={{ disabled: saving }}
        closable={!saving} keyboard={!saving} maskClosable={!saving}
      >
        {/* 表单随弹窗挂载：初值走 initialValues（先 setFieldsValue 再开弹窗时表单还没挂上） */}
        <Form form={editForm} layout="vertical" initialValues={editing ? toEditValues(editing) : undefined}>
          <Form.Item name="name" label="项目名称"
            rules={[{ required: true, whitespace: true, message: '请输入名称' }, { max: 255, message: '名称不超过 255 个字符' }]}>
            <Input maxLength={255} />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea rows={3} />
          </Form.Item>
          <Form.Item name="ownerId" label="负责人">
            <OwnerSelect owners={owners} />
          </Form.Item>
          <PlanRangeFields />
        </Form>
      </Modal>

      <Modal
        title={taskEditing ? `编辑任务 #${taskEditing.id}` : '编辑任务'} open={taskEditOpen} destroyOnHidden
        onOk={saveTaskEdit}
        onCancel={() => setTaskEditOpen(false)}
        okText="保存" cancelText="取消"
        okButtonProps={{ disabled: taskSaving, loading: taskSaving ? { delay: 300 } : false }}
        cancelButtonProps={{ disabled: taskSaving }}
        closable={!taskSaving} keyboard={!taskSaving} maskClosable={!taskSaving}
      >
        <Form form={taskForm} layout="vertical" initialValues={taskEditing ? toTaskValues(taskEditing) : undefined}>
          <Form.Item name="title" label="任务标题"
            rules={[{ required: true, whitespace: true, message: '请输入标题' }, { max: 255, message: '标题不超过 255 个字符' }]}>
            <Input maxLength={255} />
          </Form.Item>
          <Form.Item name="assigneeId" label="执行人">
            <OwnerSelect owners={owners} />
          </Form.Item>
          <Form.Item name="dueDate" label="截止日期">
            <DatePicker />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  )
}
