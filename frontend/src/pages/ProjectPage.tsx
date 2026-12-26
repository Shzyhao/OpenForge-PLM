import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Card, Form, Input, List, Modal, Space, Tag, Typography, message } from 'antd'
import { CheckOutlined, PlusOutlined, RightOutlined, ReloadOutlined } from '@ant-design/icons'
import {
  addProjectTask, closeProject, createProject, fetchProjectTasks, fetchProjects, moveTask,
  type Project, type ProjectTask,
} from '../api/project'
import { usePerm } from '../perm/PermContext'

const TASK_ACTIONS: Record<string, { next: string; label: string }> = {
  TODO: { next: 'DOING', label: '开始' },
  DOING: { next: 'DONE', label: '完成' },
}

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
const values = await form.validateFields()
try {
  const project = await createProject(values)
  message.success(`创建成功：${project.projectNumber}`)
  setCreateOpen(false)
  form.resetFields()
  // 新建的项目排在第 1 页（按 id 倒序）：停在后页时留在原页看不到它
  if (page !== 1) setPage(1)
  else load()
} catch (e) {
  message.error(e instanceof Error ? e.message : '创建失败')
}
    } finally {
      creatingRef.current = false
    }
  }

  const [taskTitle, setTaskTitle] = useState('')
  const [form] = Form.useForm()
  // 任务面板的令牌：只认最后一次打开 / 刷新的那一次——先点甲再点乙，甲的任务响应晚到不能盖掉乙的
  const tasksSeq = useRef(0)
  // 写操作的在途判断：慢响应下连点「添加」会建出重复任务（创建不幂等）；连点「结项」「开始」的第二下会被后端以状态不合法拒掉
  // （按项目 / 按任务记，别用单个开关：甲的在途时乙的入口不该被吞）
  const addingRef = useRef(new Set<number>())
  const movingRef = useRef(new Set<number>())
  const closingRef = useRef(new Set<number>())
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

  return (
    <Card
      title={<Typography.Text strong>项目管理</Typography.Text>}
      extra={
        <Space>
          <Button icon={<ReloadOutlined />} onClick={reload} />
          <Button type="primary" icon={<PlusOutlined />} disabled={!canManage} onClick={() => setCreateOpen(true)}>新建项目</Button>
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
                     <a key="close" style={canManage ? undefined : { color: '#bbb', pointerEvents: 'none' }}
                     onClick={() => close(p)}>结项</a>]
                  : [<Tag key="closed" color="default">已结项</Tag>]),
              ]}
            >
              <List.Item.Meta
                title={<Space>{p.name}<Typography.Text code style={{ fontSize: 11 }}>{p.projectNumber}</Typography.Text></Space>}
                description={p.description ?? ''}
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
                    actions={action
                      ? [<Button key="move" size="small" disabled={!canManage} type={t.status === 'DOING' ? 'primary' : 'default'}
                          icon={t.status === 'DOING' ? <CheckOutlined /> : <RightOutlined />}
                          onClick={() => move(t, action.next)}>
                          {action.label}
                        </Button>]
                      : [<Tag key="done" color="success">已完成</Tag>]}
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
          <Form.Item name="name" label="项目名称" rules={[{ required: true, message: '请输入名称' }]}>
            <Input placeholder="如：新型密封件研发" />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea rows={3} />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  )
}
