import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { message } from 'antd'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  addProjectTask, closeProject, createProject, deleteProject, deleteProjectTask, fetchProjectTasks, fetchProjects, moveTask,
  updateProject, updateProjectTask, type Project, type ProjectTask,
} from '../api/project'
import { fetchUserOptions } from '../api/user'
import { ApiError } from '../api/client'
import ProjectPage from './ProjectPage'

// R14 第三批（v1.28）：项目页列表/任务面板/空态
// 2026-12-22：契约层 e2e（e2e/project.e2e.ts 骨架23）首跑前后翻出的七处——打开项目连带重拉列表、
// 晚到的任务响应、连点「添加」重复建任务、写操作失败静默、后页新建看不到新项目、
// 连点「开始」「结项」重复提交、刷新按钮不刷任务；另钉自查补的四条（添加 / 流转在途时点刷新、切项目）
// 与独立审查补的两条（在途时切到别的项目照样能提交且不清它刚输入的标题、结项后等列表回来才解在途标记）
// 2026-12-26 批（用户拍板项）：编辑 / 删除入口
// 2026-12-27 批：任务的编辑 / 删除入口；新建表单补负责人与计划起止（日期先后的行内校验与编辑同一套）
vi.mock('../api/project', () => ({
  fetchProjects: vi.fn(),
  fetchProjectTasks: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(),
  deleteProject: vi.fn(),
  addProjectTask: vi.fn(),
  closeProject: vi.fn(),
  moveTask: vi.fn(),
  updateProjectTask: vi.fn(),
  deleteProjectTask: vi.fn(),
}))
vi.mock('../api/user', () => ({ fetchUserOptions: vi.fn(async () => []) }))

configure({ asyncUtilTimeout: 5000 })

const PROJECT = {
  id: 1, projectNumber: 'PRJ-001', name: '平台迁移', description: null,
  ownerId: null, status: 'ACTIVE', plannedStart: null, plannedEnd: null,
}
const of = (id: number, name: string): Project => ({ ...PROJECT, id, name, projectNumber: `PRJ-${id}` })
const task = (id: number, title: string, status = 'TODO'): ProjectTask =>
  ({ id, title, status, projectId: 1, assigneeId: null, dueDate: null })
const pageOf = (rows: Project[], total = rows.length, page = 1) => ({ list: rows, total, page, pageSize: 10 }) as never

/** 手动落定的 Promise：造「先发的请求晚到」的时序。 */
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
  // clearAllMocks 不还原 mockResolvedValue 留下的实现：每条用例自己声明前置状态（这里先摆回缺省）
  vi.mocked(fetchProjects).mockResolvedValue(pageOf([]))
  vi.mocked(fetchProjectTasks).mockResolvedValue([])
  vi.mocked(addProjectTask).mockReset()
  vi.mocked(closeProject).mockReset()
  vi.mocked(moveTask).mockReset()
  vi.mocked(updateProject).mockReset()
  vi.mocked(deleteProject).mockReset().mockResolvedValue(undefined)
  vi.mocked(updateProjectTask).mockReset()
  vi.mocked(deleteProjectTask).mockReset().mockResolvedValue(undefined)
  vi.mocked(fetchUserOptions).mockReset().mockResolvedValue([])
})

afterEach(() => {
  vi.restoreAllMocks()
  message.destroy()   // antd message 挂在 document.body 上，自动卸载清不掉，会带到下一条用例
})

// 写按钮权限门控（2026-11-28 审查批二残留）依赖 PermContext——测试注入全权限上下文保持原断言
function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

const renderPage = () => render(<PermContext.Provider value={permOf()}><ProjectPage /></PermContext.Provider>)

describe('ProjectPage', () => {
  it('列表渲染项目编号/名称', async () => {
    const { fetchProjects } = await import('../api/project')
    vi.mocked(fetchProjects).mockResolvedValueOnce({ list: [PROJECT] as never, total: 1, page: 1, pageSize: 10 })
    render(<PermContext.Provider value={permOf()}><ProjectPage /></PermContext.Provider>)
    expect(await screen.findByText('平台迁移')).toBeInTheDocument()
    expect(screen.getByText('PRJ-001')).toBeInTheDocument()
  })

  it('点"打开"加载项目任务列表', async () => {
    const { fetchProjects, fetchProjectTasks } = await import('../api/project')
    vi.mocked(fetchProjects).mockResolvedValueOnce({ list: [PROJECT] as never, total: 1, page: 1, pageSize: 10 })
    vi.mocked(fetchProjectTasks).mockResolvedValueOnce([
      { id: 9, title: '迁移数据库', status: 'TODO', projectId: 1, assigneeId: null, dueDate: null },
    ] as never)
    render(<PermContext.Provider value={permOf()}><ProjectPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('打开'))
    await waitFor(() => {
      expect(fetchProjectTasks).toHaveBeenCalledWith(1)
    })
    expect(await screen.findByText('迁移数据库')).toBeInTheDocument()
  })

  it('空列表展示空态', async () => {
    render(<PermContext.Provider value={permOf()}><ProjectPage /></PermContext.Provider>)
    expect(await screen.findAllByText('No data')).not.toHaveLength(0)
  })

  // ===== 2026-12-22：契约层 e2e 骨架23 首跑前后翻出 =====

  it('点「打开」只拉任务，不连带重拉项目列表（此前每次打开都重拉列表：左侧列表闪一次加载态并被遮住，任务请求发两次）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    renderPage()
    fireEvent.click(await screen.findByText('打开'))
    await screen.findByText('任务 — 平台迁移')
    await waitFor(() => expect(fetchProjectTasks).toHaveBeenCalledWith(1))
    expect(fetchProjectTasks, '任务只拉一次').toHaveBeenCalledTimes(1)
    expect(fetchProjects, '打开项目不应重拉项目列表').toHaveBeenCalledTimes(1)
  })

  it('先点甲再点乙：甲的任务响应晚到，不盖掉乙的任务', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([of(1, '平台迁移'), of(2, '新产线')]))
    const aTasks = deferred<ProjectTask[]>()
    const bTasks = deferred<ProjectTask[]>()
    vi.mocked(fetchProjectTasks).mockImplementation((id) => (id === 1 ? aTasks : bTasks).promise)
    renderPage()
    await screen.findByText('平台迁移')
    fireEvent.click(screen.getAllByText('打开')[0])   // 甲：任务还没回来
    fireEvent.click(screen.getAllByText('打开')[1])   // 乙
    await act(async () => { bTasks.resolve([task(9, '乙的任务')]) })
    expect(await screen.findByText('乙的任务')).toBeInTheDocument()
    await act(async () => { aTasks.resolve([task(8, '甲的任务')]) })   // 甲的响应这时候才到
    expect(screen.getByText('任务 — 新产线')).toBeInTheDocument()
    expect(screen.getByText('乙的任务')).toBeInTheDocument()
    expect(screen.queryByText('甲的任务'), '晚到的甲的任务不能显示到乙的任务面板里').not.toBeInTheDocument()
  })

  it('「添加」在途时再点不重复提交（此前慢响应下连点会建出两条同名任务）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    renderPage()
    fireEvent.click(await screen.findByText('打开'))
    const pending = deferred<ProjectTask>()
    vi.mocked(addProjectTask).mockImplementation(() => pending.promise)
    fireEvent.change(await screen.findByPlaceholderText('新任务标题'), { target: { value: '迁移数据库' } })
    const add = screen.getByRole('button', { name: /添\s*加/ })
    fireEvent.click(add)
    fireEvent.click(add)   // 第一次还没回来
    expect(addProjectTask, '在途时再点不应再发一次').toHaveBeenCalledTimes(1)
    expect(addProjectTask).toHaveBeenCalledWith(1, '迁移数据库')
    await act(async () => { pending.resolve(task(50, '迁移数据库')) })
    await waitFor(() => expect(screen.getByPlaceholderText('新任务标题')).toHaveValue(''))   // 成功才清输入
  })

  it('「添加」在途时点了刷新：提交成功后照样重拉任务（自查：拿令牌比的话刷新过一次这次重拉就落空，新任务不出来）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    renderPage()
    fireEvent.click(await screen.findByText('打开'))
    await waitFor(() => expect(fetchProjectTasks).toHaveBeenCalledTimes(1))
    const pending = deferred<ProjectTask>()
    vi.mocked(addProjectTask).mockImplementation(() => pending.promise)
    fireEvent.change(screen.getByPlaceholderText('新任务标题'), { target: { value: '迁移数据库' } })
    fireEvent.click(screen.getByRole('button', { name: /添\s*加/ }))
    fireEvent.click(screen.getByRole('button', { name: 'reload' }))   // 提交还在途：点刷新
    await waitFor(() => expect(fetchProjectTasks).toHaveBeenCalledTimes(2))
    vi.mocked(fetchProjectTasks).mockResolvedValue([task(50, '迁移数据库')])
    await act(async () => { pending.resolve(task(50, '迁移数据库')) })
    await waitFor(() => expect(fetchProjectTasks, '提交成功后的重拉不该落空').toHaveBeenCalledTimes(3))
    expect(await screen.findByText('迁移数据库')).toBeInTheDocument()
  })

  it('「添加」在途时切到别的项目：提交成功后不重拉原项目的任务（面板已是别的项目的）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([of(1, '平台迁移'), of(2, '新产线')]))
    renderPage()
    await screen.findByText('平台迁移')
    fireEvent.click(screen.getAllByText('打开')[0])
    await screen.findByText('任务 — 平台迁移')
    await waitFor(() => expect(fetchProjectTasks).toHaveBeenCalledTimes(1))
    const pending = deferred<ProjectTask>()
    vi.mocked(addProjectTask).mockImplementation(() => pending.promise)
    fireEvent.change(screen.getByPlaceholderText('新任务标题'), { target: { value: '迁移数据库' } })
    fireEvent.click(screen.getByRole('button', { name: /添\s*加/ }))
    fireEvent.click(screen.getAllByText('打开')[1])   // 提交还在途：切到乙
    await screen.findByText('任务 — 新产线')
    vi.mocked(fetchProjectTasks).mockResolvedValue([task(50, '迁移数据库')])
    await act(async () => { pending.resolve(task(50, '迁移数据库')) })
    expect(fetchProjectTasks, '甲的提交回来了，不该再拉甲的任务').toHaveBeenCalledTimes(2)
    expect(screen.getByText('任务 — 新产线')).toBeInTheDocument()
    expect(screen.queryByText('迁移数据库'), '甲的新任务不能显示到乙的面板里').not.toBeInTheDocument()
  })

  it('「开始」在途时点了刷新：流转成功后照样重拉任务', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    vi.mocked(fetchProjectTasks).mockResolvedValue([task(9, '迁移数据库')])
    renderPage()
    fireEvent.click(await screen.findByText('打开'))
    await screen.findByText('迁移数据库')
    await waitFor(() => expect(fetchProjectTasks).toHaveBeenCalledTimes(1))
    const pending = deferred<ProjectTask>()
    vi.mocked(moveTask).mockImplementation(() => pending.promise)
    fireEvent.click(screen.getByRole('button', { name: /开\s*始/ }))
    fireEvent.click(screen.getByRole('button', { name: 'reload' }))   // 流转还在途：点刷新
    await waitFor(() => expect(fetchProjectTasks).toHaveBeenCalledTimes(2))
    vi.mocked(fetchProjectTasks).mockResolvedValue([task(9, '迁移数据库', 'DOING')])
    await act(async () => { pending.resolve(task(9, '迁移数据库', 'DOING')) })
    await waitFor(() => expect(fetchProjectTasks, '流转成功后的重拉不该落空').toHaveBeenCalledTimes(3))
    expect(await screen.findByRole('button', { name: /完\s*成/ })).toBeInTheDocument()   // 按钮从「开始」变成「完成」
  })

  it('「开始」在途时切到别的项目：流转成功后不重拉原项目的任务', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([of(1, '平台迁移'), of(2, '新产线')]))
    vi.mocked(fetchProjectTasks).mockImplementation((id) => Promise.resolve(id === 1 ? [task(9, '迁移数据库')] : [task(8, '乙的任务')]))
    renderPage()
    await screen.findByText('平台迁移')
    fireEvent.click(screen.getAllByText('打开')[0])
    await screen.findByText('迁移数据库')
    await waitFor(() => expect(fetchProjectTasks).toHaveBeenCalledTimes(1))
    const pending = deferred<ProjectTask>()
    vi.mocked(moveTask).mockImplementation(() => pending.promise)
    fireEvent.click(screen.getByRole('button', { name: /开\s*始/ }))
    fireEvent.click(screen.getAllByText('打开')[1])   // 流转还在途：切到乙
    await screen.findByText('任务 — 新产线')
    await waitFor(() => expect(fetchProjectTasks).toHaveBeenCalledTimes(2))
    await act(async () => { pending.resolve(task(9, '迁移数据库', 'DOING')) })
    expect(fetchProjectTasks, '甲的流转回来了，不该再拉甲的任务').toHaveBeenCalledTimes(2)
    expect(screen.getByText('乙的任务')).toBeInTheDocument()
    expect(screen.queryByText('迁移数据库'), '甲的任务不能显示到乙的面板里').not.toBeInTheDocument()
  })

  // ===== 独立审查（debug-coder，2026-12-22）补的两条 =====

  it('甲的「添加」在途时切到乙、改了标题再点「添加」：乙的照常提交，甲的成功回来不清乙刚输入的标题（此前单个在途开关吞掉乙的这一下、还把输入清了）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([of(1, '平台迁移'), of(2, '新产线')]))
    renderPage()
    await screen.findByText('平台迁移')
    fireEvent.click(screen.getAllByText('打开')[0])
    await screen.findByText('任务 — 平台迁移')
    const pendingA = deferred<ProjectTask>()
    const pendingB = deferred<ProjectTask>()
    vi.mocked(addProjectTask).mockImplementation((id) => (id === 2 ? pendingB : pendingA).promise)
    const input = screen.getByPlaceholderText('新任务标题')
    fireEvent.change(input, { target: { value: '甲的任务' } })
    fireEvent.click(screen.getByRole('button', { name: /添\s*加/ }))
    fireEvent.click(screen.getAllByText('打开')[1])   // 甲的提交还在途：切到乙
    await screen.findByText('任务 — 新产线')
    fireEvent.change(input, { target: { value: '乙的任务' } })
    fireEvent.click(screen.getByRole('button', { name: /添\s*加/ }))
    expect(addProjectTask, '甲的在途不该吞掉乙的这一下').toHaveBeenCalledTimes(2)
    expect(addProjectTask).toHaveBeenLastCalledWith(2, '乙的任务')
    await act(async () => { pendingA.resolve(task(50, '甲的任务')) })   // 甲的先回来
    expect(input, '甲的成功不该清掉乙刚输入的标题').toHaveValue('乙的任务')
    await act(async () => { pendingB.resolve(task(51, '乙的任务')) })
    expect(input, '乙的也成功了才清').toHaveValue('')
  })

  it('结项成功后、列表回来之前再点「结项」不再发第二次（此前列表没重绘的在途标记就解开了，第二下被后端以已结项拒掉）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    renderPage()
    await screen.findByText('平台迁移')
    const pendingClose = deferred<Project>()
    vi.mocked(closeProject).mockImplementation(() => pendingClose.promise)
    fireEvent.click(screen.getByText('结项'))
    const pendingList = deferred<Awaited<ReturnType<typeof fetchProjects>>>()
    vi.mocked(fetchProjects).mockImplementation(() => pendingList.promise)   // 结项成功后的列表重拉扣住
    await act(async () => { pendingClose.resolve(of(1, '平台迁移')) })
    fireEvent.click(screen.getByText('结项'))   // 列表还没回来：入口还在
    expect(closeProject, '列表重绘之前再点不应发出第二次').toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('结项'))
    expect(closeProject, '连点三下也只有第一次发出').toHaveBeenCalledTimes(1)
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    await act(async () => { pendingList.resolve(pageOf([PROJECT])) })
    fireEvent.click(screen.getByText('结项'))   // 列表回来之后入口还在（这里模拟没刷新掉）：可以再点
    expect(closeProject, '列表回来之后在途标记才解开').toHaveBeenCalledTimes(2)
  })

  it('添加任务被拒时提示原因、输入不清（此前静默：已结项的项目点「添加」没反应也不提示）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    renderPage()
    fireEvent.click(await screen.findByText('打开'))
    vi.mocked(addProjectTask).mockRejectedValueOnce(new ApiError(3007, '已结项项目不能添加任务'))
    fireEvent.change(await screen.findByPlaceholderText('新任务标题'), { target: { value: '收尾任务' } })
    fireEvent.click(screen.getByRole('button', { name: /添\s*加/ }))
    await waitFor(() => expect(error).toHaveBeenCalledWith('已结项项目不能添加任务'))
    expect(screen.getByPlaceholderText('新任务标题')).toHaveValue('收尾任务')
  })

  it('「开始」「结项」在途时再点不重复提交；被拒时提示原因（此前失败静默）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    // 打开时任务是待办；流转之后重拉回来是进行中（按钮变成「完成」）
    vi.mocked(fetchProjectTasks).mockResolvedValue([task(9, '迁移数据库', 'DOING')])
      .mockResolvedValueOnce([task(9, '迁移数据库')])
    renderPage()
    fireEvent.click(await screen.findByText('打开'))
    await screen.findByText('迁移数据库')
    const pendingMove = deferred<ProjectTask>()
    const pendingClose = deferred<Project>()
    vi.mocked(moveTask).mockImplementation(() => pendingMove.promise)
    vi.mocked(closeProject).mockImplementation(() => pendingClose.promise)
    const start = screen.getByRole('button', { name: /开\s*始/ })
    fireEvent.click(start)
    fireEvent.click(start)
    expect(moveTask, '在途时再点不应再发一次').toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('结项'))
    fireEvent.click(screen.getByText('结项'))
    expect(closeProject, '在途时再点不应再发一次').toHaveBeenCalledTimes(1)
    await act(async () => { pendingMove.resolve(task(9, '迁移数据库', 'DOING')); pendingClose.resolve(of(1, '平台迁移')) })

    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    vi.mocked(moveTask).mockRejectedValueOnce(new ApiError(3006, '任务状态只能 TODO→DOING→DONE'))
    fireEvent.click(screen.getByRole('button', { name: /完\s*成/ }))
    await waitFor(() => expect(error).toHaveBeenCalledWith('任务状态只能 TODO→DOING→DONE'))
    vi.mocked(closeProject).mockRejectedValueOnce(new ApiError(1001, '项目已结项'))
    fireEvent.click(screen.getAllByText('结项')[0])
    await waitFor(() => expect(error).toHaveBeenCalledWith('项目已结项'))
  })

  it('停在后页时新建：成功后回到第 1 页（新项目按 id 倒序排在第 1 页，此前留在原页看不到它）', { timeout: 30_000 }, async () => {
    const many = Array.from({ length: 11 }, (_, i) => of(100 - i, `项目${i}`))   // 第 1 页 10 条，第 2 页 1 条
    vi.mocked(fetchProjects).mockImplementation((page = 1) =>
      Promise.resolve(pageOf(page === 1 ? many.slice(0, 10) : many.slice(10), 11, page)))
    renderPage()
    await screen.findByText('项目9')
    fireEvent.click(screen.getByTitle('2'))   // antd 分页项的 title 是页码
    await waitFor(() => expect(fetchProjects).toHaveBeenLastCalledWith(2))
    expect(await screen.findByText('项目10')).toBeInTheDocument()
    vi.mocked(createProject).mockResolvedValueOnce(of(101, '新建的项目'))
    fireEvent.click(screen.getByRole('button', { name: /新建项目/ }))
    fireEvent.change(await screen.findByPlaceholderText('如：新型密封件研发'), { target: { value: '新建的项目' } })
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))   // 单测无中文 locale：Modal 默认按钮是 OK
    await waitFor(() => expect(createProject).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(fetchProjects).toHaveBeenLastCalledWith(1))
  })

  it('新建：名称超过 255 个字符在表单拦下、不发请求、不弹错误提示（与编辑同口径；接口按列宽拒绝，此前表单没有这道拦；校验的拒绝此前也没接住）', { timeout: 30_000 }, async () => {
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([]))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /新建项目/ }))
    fireEvent.change(await screen.findByPlaceholderText('如：新型密封件研发'), { target: { value: '长'.repeat(256) } })
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    expect(await screen.findByText('名称不超过 255 个字符')).toBeInTheDocument()
    // 校验不过时表单自己标红：拒绝在处理函数里接住，不落到「创建失败」的提示上
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(error, '校验不过不弹错误提示').not.toHaveBeenCalled()
    expect(createProject).not.toHaveBeenCalled()
  })

  // ===== 2026-12-26 批：编辑 / 删除入口 =====

  const closed = (id: number, name: string): Project => ({ ...of(id, name), status: 'CLOSED' })
  /** 列表里名称所在的那一行 */
  const itemOf = (name: string) => screen.getByText(name).closest('.ant-list-item') as HTMLElement
  /** 等列表渲染出来再取行（首次加载是异步的） */
  const rowReady = async (name: string) => { await screen.findByText(name); return itemOf(name) }
  /** 往日期框里敲一个日期并回车落定（rc-picker：change 之后 Enter 才把输入值收进去） */
  const pickDate = (input: HTMLElement, value: string) => {
    fireEvent.change(input, { target: { value } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
    fireEvent.keyUp(input, { key: 'Enter', code: 'Enter' })
  }

  it('编辑：入口只在进行中的项目上；弹窗带出原值，保存发全量字段（留空转 null、日期转 YYYY-MM-DD）；成功后列表、计划区间与任务面板标题跟着更新', { timeout: 30_000 }, async () => {
    vi.mocked(fetchUserOptions).mockResolvedValue([
      { id: 1, username: 'admin', displayName: '系统管理员' }, { id: 7, username: 'zhangsan', displayName: '张三' },
    ])
    vi.mocked(fetchProjects)
      .mockResolvedValueOnce(pageOf([{ ...PROJECT, description: '旧描述', ownerId: 7 }, closed(2, '已结项的项目')]))
      .mockResolvedValue(pageOf([{ ...PROJECT, name: '平台迁移（二期）', description: '新描述', ownerId: 1, plannedStart: '2026-12-01', plannedEnd: '2026-12-31' }]))
    vi.mocked(updateProject).mockResolvedValue({
      ...PROJECT, name: '平台迁移（二期）', description: '新描述', ownerId: 1, plannedStart: '2026-12-01', plannedEnd: '2026-12-31',
    })
    renderPage()
    await screen.findByText('平台迁移')
    expect(within(itemOf('已结项的项目')).queryByText('编辑'), '已结项的项目没有编辑入口').not.toBeInTheDocument()
    expect(within(itemOf('已结项的项目')).getByText('删除'), '已结项的项目也能删除').toBeInTheDocument()
    // 任务面板选着它：编辑后面板标题要跟着走
    fireEvent.click(within(itemOf('平台迁移')).getByText('打开'))
    await screen.findByText('任务 — 平台迁移')
    fireEvent.click(within(itemOf('平台迁移')).getByText('编辑'))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('编辑项目 PRJ-001')).toBeInTheDocument()
    expect((within(dialog).getByLabelText('项目名称') as HTMLInputElement).value).toBe('平台迁移')
    expect((within(dialog).getByLabelText('描述') as HTMLTextAreaElement).value).toBe('旧描述')
    await waitFor(() => expect(dialog.querySelector('.ant-select-selection-item')?.textContent).toBe('张三（zhangsan）'))

    fireEvent.change(within(dialog).getByLabelText('项目名称'), { target: { value: '平台迁移（二期）' } })
    fireEvent.change(within(dialog).getByLabelText('描述'), { target: { value: '新描述' } })
    fireEvent.mouseDown(dialog.querySelector('.ant-select-selector')!)
    fireEvent.click(await screen.findByText('系统管理员（admin）'))
    pickDate(within(dialog).getByLabelText('计划开始'), '2026-12-01')
    pickDate(within(dialog).getByLabelText('计划结束'), '2026-12-31')
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))

    await waitFor(() => expect(updateProject).toHaveBeenCalledWith(1, {
      name: '平台迁移（二期）', description: '新描述', ownerId: 1, plannedStart: '2026-12-01', plannedEnd: '2026-12-31',
    }))
    expect(await screen.findByText('平台迁移（二期）')).toBeInTheDocument()
    expect(screen.getByText('计划：2026-12-01 ~ 2026-12-31'), '列表项带出计划区间').toBeInTheDocument()
    expect(screen.getByText('任务 — 平台迁移（二期）'), '面板里选着的正是它：标题跟着更新').toBeInTheDocument()
    expect(fetchProjects, '保存后重拉列表').toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('编辑：不带任何可选项保存时，可选项都发 null（整体覆盖）；已有的日期原样带回', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([{ ...PROJECT, plannedStart: '2026-11-10', plannedEnd: '2026-11-20' }]))
    vi.mocked(updateProject).mockResolvedValue(PROJECT)
    renderPage()
    fireEvent.click(within(await rowReady('平台迁移')).getByText('编辑'))
    const dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByLabelText('计划开始') as HTMLInputElement).value).toBe('2026-11-10')
    expect((within(dialog).getByLabelText('计划结束') as HTMLInputElement).value).toBe('2026-11-20')
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(updateProject).toHaveBeenCalledWith(1, {
      name: '平台迁移', description: null, ownerId: null, plannedStart: '2026-11-10', plannedEnd: '2026-11-20',
    }))
  })

  it('编辑：名称留白不发请求；计划结束早于开始在表单里就拦下（不发请求）；接口拒绝时提示原因、弹窗不关', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    renderPage()
    fireEvent.click(within(await rowReady('平台迁移')).getByText('编辑'))
    const dialog = await screen.findByRole('dialog')
    const nameInput = within(dialog).getByLabelText('项目名称')
    fireEvent.change(nameInput, { target: { value: '   ' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    expect(await within(dialog).findByText('请输入名称')).toBeInTheDocument()
    expect(updateProject).not.toHaveBeenCalled()

    fireEvent.change(nameInput, { target: { value: '平台迁移' } })
    pickDate(within(dialog).getByLabelText('计划开始'), '2026-12-31')
    pickDate(within(dialog).getByLabelText('计划结束'), '2026-12-01')
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    expect(await within(dialog).findByText('计划结束日期不能早于开始日期')).toBeInTheDocument()
    expect(updateProject, '起止倒挂不发请求').not.toHaveBeenCalled()

    // 接口拒绝（如并发下项目刚被别人结项）：提示原样、弹窗不关，改了还能再提交
    vi.mocked(updateProject).mockRejectedValueOnce(new ApiError(3007, '已结项项目不能编辑'))
    pickDate(within(dialog).getByLabelText('计划结束'), '2027-01-01')
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(error).toHaveBeenCalledWith('已结项项目不能编辑'))
    expect(screen.getByRole('dialog'), '弹窗不关').toBeInTheDocument()
    expect((within(dialog).getByLabelText('项目名称') as HTMLInputElement).value).toBe('平台迁移')
  })

  it('编辑在途时连点「保存」只提交一次；在途时确定键禁点、不靠转圈（延迟出）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    renderPage()
    fireEvent.click(within(await rowReady('平台迁移')).getByText('编辑'))
    const dialog = await screen.findByRole('dialog')
    const pending = deferred<Project>()
    vi.mocked(updateProject).mockImplementation(() => pending.promise)
    const save = within(dialog).getByRole('button', { name: /^保\s*存$/ })
    fireEvent.click(save)
    fireEvent.click(save)
    // 校验是异步的：等第一下走到发请求，连点的第二下不得多发
    await waitFor(() => expect(updateProject, '在途时再点不应再发一次').toHaveBeenCalledTimes(1))
    const inFlight = within(dialog).getByRole('button', { name: /^保\s*存$/ })
    expect(inFlight).toBeDisabled()
    expect(inFlight.className).not.toMatch(/ant-btn-loading/)
    await act(async () => { pending.resolve(PROJECT) })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(updateProject, '在途标记在关闭之前不解开').toHaveBeenCalledTimes(1)
  })

  it('编辑：关掉再打开另一个项目，带出的是这一个的值（此前表单仓库留着上一个项目的值）；负责人清单的回填只认最后一次打开的那一次', { timeout: 30_000 }, async () => {
    type Users = Awaited<ReturnType<typeof fetchUserOptions>>
    const first = deferred<Users>()
    const second = deferred<Users>()
    let calls = 0
    vi.mocked(fetchUserOptions).mockImplementation(() => { calls += 1; return calls === 1 ? first.promise : second.promise })
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([
      { ...of(1, '甲项目'), description: '甲的描述', ownerId: 11 }, { ...of(2, '乙项目'), description: '乙的描述', ownerId: 22 },
    ]))
    renderPage()
    // 打开甲的编辑（清单扣住）→ 关掉 → 打开乙的编辑（清单也扣住）：乙的负责人不在清单里，靠占位项显示
    fireEvent.click(within(await rowReady('甲项目')).getByText('编辑'))
    const dialogA = await screen.findByRole('dialog')
    expect((within(dialogA).getByLabelText('项目名称') as HTMLInputElement).value).toBe('甲项目')
    fireEvent.click(within(dialogA).getByRole('button', { name: /^取\s*消$/ }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(within(itemOf('乙项目')).getByText('编辑'))
    const dialogB = await screen.findByRole('dialog')
    // 此前：标题是乙的（PRJ-2），名称 / 描述 / 负责人带出的却全是甲的——一点保存就把甲的内容写进乙
    expect((within(dialogB).getByLabelText('项目名称') as HTMLInputElement).value).toBe('乙项目')
    expect((within(dialogB).getByLabelText('描述') as HTMLTextAreaElement).value).toBe('乙的描述')
    expect(dialogB.querySelector('.ant-select-selection-item')?.textContent).toContain('#22')

    // 乙的清单先到，甲的后到
    await act(async () => { second.resolve([{ id: 1, username: 'admin', displayName: '系统管理员' }]) })
    await waitFor(() => expect(dialogB.querySelector('.ant-select-selection-item')?.textContent).toContain('#22'))
    await act(async () => { first.resolve([{ id: 1, username: 'admin', displayName: '系统管理员' }]) })
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    // 此前：甲的清单晚到把选项换成「admin + 用户 #11」，乙的弹窗里负责人显示成了甲的占位项
    const shown = dialogB.querySelector('.ant-select-selection-item')?.textContent ?? ''
    expect(shown).toContain('#22')
    expect(shown, '甲的占位项不能出现在乙的弹窗里').not.toContain('#11')
    // 下拉里的选项才是证据：rc-select 缓存着已选项的显示文字，甲的占位项混进选项时选择框照旧显示 #22
    // （无障碍清单里选项的文字在 aria-label 上，内容是选项值）
    fireEvent.mouseDown(dialogB.querySelector('.ant-select-selector')!)
    const optionLabels = (await screen.findAllByRole('option')).map((el) => el.getAttribute('aria-label') ?? el.textContent ?? '')
    expect(optionLabels).toEqual(['系统管理员（admin）', '用户 #22'])
  })

  it('删除：取消不调接口；确认后调接口、列表项消失；面板里选着的正是它时面板收起；失败时提示原因', { timeout: 30_000 }, async () => {
    const success = vi.spyOn(message, 'success').mockImplementation((() => (() => {})) as never)
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    vi.mocked(fetchProjects)
      .mockResolvedValueOnce(pageOf([PROJECT]))
      .mockResolvedValueOnce(pageOf([]))
    renderPage()
    fireEvent.click(within(await rowReady('平台迁移')).getByText('打开'))
    await screen.findByText('任务 — 平台迁移')

    // 取消
    fireEvent.click(within(itemOf('平台迁移')).getByText('删除'))
    expect(await screen.findByText('删除该项目？')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /取\s*消$/ }))
    expect(deleteProject).not.toHaveBeenCalled()
    expect(screen.getByText('平台迁移')).toBeInTheDocument()

    // 失败：提示原因，行还在
    vi.mocked(deleteProject).mockRejectedValueOnce(new ApiError(5000, '删除失败'))
    fireEvent.click(within(itemOf('平台迁移')).getByText('删除'))
    fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }))
    await waitFor(() => expect(error).toHaveBeenCalledWith('删除失败'))
    expect(deleteProject).toHaveBeenCalledTimes(1)
    expect(screen.getByText('平台迁移')).toBeInTheDocument()

    // 确认：调接口 → 列表重拉 → 行消失；面板里选着的正是它 → 收起
    fireEvent.click(within(itemOf('平台迁移')).getByText('删除'))
    fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }))
    await waitFor(() => expect(deleteProject).toHaveBeenCalledTimes(2))
    expect(deleteProject).toHaveBeenLastCalledWith(1)
    await waitFor(() => expect(success).toHaveBeenCalledWith('已删除：PRJ-001（可在回收站恢复）'))
    await waitFor(() => expect(screen.queryByText('平台迁移')).not.toBeInTheDocument())
    expect(screen.getByText('← 选择一个项目查看任务'), '面板收起').toBeInTheDocument()
    expect(screen.queryByText('任务 — 平台迁移')).not.toBeInTheDocument()
  })

  it('删的是后页最后一条：删掉后回到第 1 页（否则停在一个空页上）', { timeout: 30_000 }, async () => {
    const many = Array.from({ length: 10 }, (_, i) => of(50 - i, `首页项目${i}`))
    vi.mocked(fetchProjects).mockImplementation((page = 1) =>
      Promise.resolve(page === 1 ? pageOf(many, 11, 1) : pageOf([of(5, '末页项目')], 11, page)))
    renderPage()
    await screen.findByText('首页项目0')
    fireEvent.click(screen.getByTitle('2'))   // antd 分页项的 title 是页码
    fireEvent.click(within(await rowReady('末页项目')).getByText('删除'))
    fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }))
    await waitFor(() => expect(deleteProject).toHaveBeenCalledWith(5))
    await waitFor(() => expect(fetchProjects, '删掉后页最后一条回到第 1 页').toHaveBeenLastCalledWith(1))
    expect(await screen.findByText('首页项目0')).toBeInTheDocument()
  })

  it('没有管理权限：编辑 / 删除入口置灰、点了没反应', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    render(<PermContext.Provider value={{ ...permOf(), hasPerm: () => false }}><ProjectPage /></PermContext.Provider>)
    await screen.findByText('平台迁移')
    // 「结项」是原有的入口：置灰靠 CSS pointer-events（jsdom 不执行 CSS，这里只看样式；后端另有 403 兜底）
    expect(within(itemOf('平台迁移')).getByText('结项')).toHaveStyle({ pointerEvents: 'none' })
    for (const label of ['编辑', '删除']) {
      const entry = within(itemOf('平台迁移')).getByText(label)
      expect(entry, `${label} 置灰`).toHaveStyle({ pointerEvents: 'none' })
      expect((entry as HTMLElement).style.color, `${label} 置灰有颜色`).not.toBe('')
      fireEvent.click(entry)
    }
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText('删除该项目？')).not.toBeInTheDocument()
  })

  // ===== 2026-12-27 批：任务的编辑 / 删除入口；新建表单的负责人与计划起止 =====

  /** 任务面板里标题所在的那一行（项目列表项在左栏，不会撞） */
  const taskRowOf = (title: string) => screen.getByText(title).closest('.ant-list-item') as HTMLElement

  it('新建：表单带负责人与计划起止；计划结束早于开始在表单里就拦下、不发请求；开始改到结束之后，结束的既有值跟着重校验', { timeout: 30_000 }, async () => {
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([]))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /新建项目/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('负责人'), '新建表单带负责人').toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('项目名称'), { target: { value: '新项目' } })

    pickDate(within(dialog).getByLabelText('计划开始'), '2026-12-31')
    pickDate(within(dialog).getByLabelText('计划结束'), '2026-12-01')   // 结束早于开始
    fireEvent.click(within(dialog).getByRole('button', { name: 'OK' }))
    expect(await within(dialog).findByText('计划结束日期不能早于开始日期')).toBeInTheDocument()
    expect(createProject, '起止倒挂不发请求').not.toHaveBeenCalled()

    // 结束改到开始之后：错误消掉
    pickDate(within(dialog).getByLabelText('计划结束'), '2027-01-01')
    await waitFor(() => expect(within(dialog).queryByText('计划结束日期不能早于开始日期')).toBeNull())
    // 此前没有行内校验时只能等接口拒：开始改到结束之后，结束一个字没动也要当场标红
    pickDate(within(dialog).getByLabelText('计划开始'), '2027-02-01')
    expect(await within(dialog).findByText('计划结束日期不能早于开始日期')).toBeInTheDocument()
    expect(createProject).not.toHaveBeenCalled()
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(error, '校验不过不弹错误提示').not.toHaveBeenCalled()
  })

  it('新建：日期摆正后提交，请求体是全量字段（没填的负责人发 null、日期转 YYYY-MM-DD）；成功后列表项带出计划区间', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects)
      .mockResolvedValueOnce(pageOf([]))
      .mockResolvedValue(pageOf([{ ...PROJECT, id: 2, projectNumber: 'PRJ-002', name: '新项目', ownerId: 1, plannedStart: '2026-12-01', plannedEnd: '2026-12-31' }]))
    vi.mocked(fetchUserOptions).mockResolvedValue([{ id: 1, username: 'admin', displayName: '系统管理员' }])
    vi.mocked(createProject).mockResolvedValue({ ...PROJECT, id: 2, projectNumber: 'PRJ-002', name: '新项目', ownerId: 1, plannedStart: '2026-12-01', plannedEnd: '2026-12-31' })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /新建项目/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('项目名称'), { target: { value: '  新项目  ' } })
    // 负责人清单是打开弹窗那一刻去拉的：开下拉后等选项出来再点
    fireEvent.mouseDown(dialog.querySelector('.ant-select-selector')!)
    fireEvent.click(await screen.findByText('系统管理员（admin）'))
    pickDate(within(dialog).getByLabelText('计划开始'), '2026-12-01')
    pickDate(within(dialog).getByLabelText('计划结束'), '2026-12-31')
    fireEvent.click(within(dialog).getByRole('button', { name: 'OK' }))
    await waitFor(() => expect(createProject).toHaveBeenCalledWith({
      name: '新项目', description: null, ownerId: 1, plannedStart: '2026-12-01', plannedEnd: '2026-12-31',
    }))
    expect(await screen.findByText('计划：2026-12-01 ~ 2026-12-31')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('任务编辑：每一行都有入口；弹窗带出原值，保存发全量字段（日期转 YYYY-MM-DD）；进行中的任务也能改、状态不变；成功后任务列表刷新', { timeout: 30_000 }, async () => {
    vi.mocked(fetchUserOptions).mockResolvedValue([
      { id: 1, username: 'admin', displayName: '系统管理员' }, { id: 7, username: 'zhangsan', displayName: '张三' },
    ])
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    vi.mocked(fetchProjectTasks).mockResolvedValue([{ ...task(9, '迁移数据库', 'DOING'), assigneeId: 7, dueDate: '2026-12-31' }])
    vi.mocked(updateProjectTask).mockResolvedValue({ ...task(9, '迁移数据库（二期）', 'DOING'), assigneeId: null, dueDate: '2027-01-15' })
    renderPage()
    fireEvent.click(await screen.findByText('打开'))
    await screen.findByText('迁移数据库')
    vi.mocked(fetchProjectTasks).mockResolvedValue([{ ...task(9, '迁移数据库（二期）', 'DOING'), dueDate: '2027-01-15' }])
    fireEvent.click(within(taskRowOf('迁移数据库')).getByText('编辑'))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('编辑任务 #9')).toBeInTheDocument()
    expect((within(dialog).getByLabelText('任务标题') as HTMLInputElement).value).toBe('迁移数据库')
    expect((within(dialog).getByLabelText('截止日期') as HTMLInputElement).value).toBe('2026-12-31')
    await waitFor(() => expect(dialog.querySelector('.ant-select-selection-item')?.textContent).toBe('张三（zhangsan）'))

    fireEvent.change(within(dialog).getByLabelText('任务标题'), { target: { value: '迁移数据库（二期）' } })
    pickDate(within(dialog).getByLabelText('截止日期'), '2027-01-15')
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(updateProjectTask).toHaveBeenCalledWith(9, { title: '迁移数据库（二期）', assigneeId: 7, dueDate: '2027-01-15' }))
    expect(await screen.findByText('迁移数据库（二期）'), '保存后任务列表刷新').toBeInTheDocument()
    expect(within(taskRowOf('迁移数据库（二期）')).getByText('DOING'), '状态不变').toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('任务编辑：标题留白不发请求；接口拒绝时提示原因、弹窗不关；在途时连点「保存」只提交一次', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    vi.mocked(fetchProjectTasks).mockResolvedValue([task(9, '迁移数据库')])
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    renderPage()
    fireEvent.click(await screen.findByText('打开'))
    await screen.findByText('迁移数据库')
    fireEvent.click(within(taskRowOf('迁移数据库')).getByText('编辑'))
    const dialog = await screen.findByRole('dialog')
    const titleInput = within(dialog).getByLabelText('任务标题')
    fireEvent.change(titleInput, { target: { value: '   ' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    expect(await within(dialog).findByText('请输入标题')).toBeInTheDocument()
    expect(updateProjectTask).not.toHaveBeenCalled()

    // 接口拒绝（如并发下项目刚被结项）：提示原样、弹窗不关，改了还能再提交
    fireEvent.change(titleInput, { target: { value: '迁移数据库' } })
    vi.mocked(updateProjectTask).mockRejectedValueOnce(new ApiError(3007, '已结项项目不能编辑任务'))
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(error).toHaveBeenCalledWith('已结项项目不能编辑任务'))
    expect(screen.getByRole('dialog'), '弹窗不关').toBeInTheDocument()

    // 在途：连点只提交一次，确定键禁点、不靠转圈（延迟出）
    const pending = deferred<ProjectTask>()
    vi.mocked(updateProjectTask).mockImplementation(() => pending.promise)
    const save = within(dialog).getByRole('button', { name: /^保\s*存$/ })
    fireEvent.click(save)
    fireEvent.click(save)
    await waitFor(() => expect(updateProjectTask, '在途时再点不应再发一次').toHaveBeenCalledTimes(2))
    const inFlight = within(dialog).getByRole('button', { name: /^保\s*存$/ })
    expect(inFlight).toBeDisabled()
    expect(inFlight.className).not.toMatch(/ant-btn-loading/)
    await act(async () => { pending.resolve(task(9, '迁移数据库')) })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // 没填的可选项发 null（整体覆盖）
    expect(updateProjectTask).toHaveBeenLastCalledWith(9, { title: '迁移数据库', assigneeId: null, dueDate: null })
    expect(updateProjectTask).toHaveBeenCalledTimes(2)
  })

  it('任务编辑弹窗关掉再打开另一条：带出的是后打开那条的值（项目编辑踩过的坑：表单仓库跨弹窗留存）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    vi.mocked(fetchProjectTasks).mockResolvedValue([
      { ...task(9, '甲任务'), assigneeId: 11, dueDate: '2026-11-01' }, { ...task(10, '乙任务'), assigneeId: 22, dueDate: '2026-11-20' },
    ])
    renderPage()
    fireEvent.click(await screen.findByText('打开'))
    await screen.findByText('甲任务')
    fireEvent.click(within(taskRowOf('甲任务')).getByText('编辑'))
    let dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('编辑任务 #9')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: /^取\s*消$/ }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(within(taskRowOf('乙任务')).getByText('编辑'))
    dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('编辑任务 #10')).toBeInTheDocument()
    expect((within(dialog).getByLabelText('任务标题') as HTMLInputElement).value).toBe('乙任务')
    expect((within(dialog).getByLabelText('截止日期') as HTMLInputElement).value).toBe('2026-11-20')
    expect(dialog.querySelector('.ant-select-selection-item')?.textContent).toContain('#22')
    expect(dialog.querySelector('.ant-select-selection-item')?.textContent, '甲的占位项不能带到乙的弹窗里').not.toContain('#11')
  })

  it('任务删除：取消不调接口；确认后调接口、任务行消失、其余任务还在；失败时提示原因、行还在', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    vi.mocked(fetchProjectTasks).mockResolvedValue([task(9, '迁移数据库'), task(10, '样件试制')])
    const success = vi.spyOn(message, 'success').mockImplementation((() => (() => {})) as never)
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    renderPage()
    fireEvent.click(await screen.findByText('打开'))
    await screen.findByText('迁移数据库')

    // 取消
    fireEvent.click(within(taskRowOf('迁移数据库')).getByText('删除'))
    expect(await screen.findByText('删除该任务？')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /取\s*消$/ }))
    expect(deleteProjectTask).not.toHaveBeenCalled()
    expect(screen.getByText('迁移数据库')).toBeInTheDocument()

    // 失败：提示原因，行还在
    vi.mocked(deleteProjectTask).mockRejectedValueOnce(new ApiError(3007, '已结项项目不能删除任务'))
    fireEvent.click(within(taskRowOf('迁移数据库')).getByText('删除'))
    fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }))
    await waitFor(() => expect(error).toHaveBeenCalledWith('已结项项目不能删除任务'))
    expect(screen.getByText('迁移数据库')).toBeInTheDocument()

    // 确认：调接口 → 任务列表重拉 → 行消失
    vi.mocked(fetchProjectTasks).mockResolvedValue([task(10, '样件试制')])
    fireEvent.click(within(taskRowOf('迁移数据库')).getByText('删除'))
    fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }))
    await waitFor(() => expect(deleteProjectTask).toHaveBeenCalledTimes(2))
    expect(deleteProjectTask).toHaveBeenLastCalledWith(9)
    await waitFor(() => expect(success).toHaveBeenCalledWith('任务已删除'))
    await waitFor(() => expect(screen.queryByText('迁移数据库')).not.toBeInTheDocument())
    expect(screen.getByText('样件试制')).toBeInTheDocument()
  })

  it('任务删除 / 编辑在途时切到别的项目：成功后不重拉原项目的任务', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([of(1, '平台迁移'), of(2, '新产线')]))
    vi.mocked(fetchProjectTasks).mockImplementation((id) => Promise.resolve(id === 1 ? [task(9, '甲的任务')] : [task(8, '乙的任务')]))
    renderPage()
    await screen.findByText('平台迁移')
    fireEvent.click(screen.getAllByText('打开')[0])
    await screen.findByText('甲的任务')
    const pendingDelete = deferred<void>()
    vi.mocked(deleteProjectTask).mockImplementation(() => pendingDelete.promise)
    fireEvent.click(within(taskRowOf('甲的任务')).getByText('删除'))
    fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }))
    await waitFor(() => expect(deleteProjectTask).toHaveBeenCalledWith(9))
    fireEvent.click(screen.getAllByText('打开')[1])   // 删除还在途：切到乙
    await screen.findByText('任务 — 新产线')
    await waitFor(() => expect(fetchProjectTasks).toHaveBeenCalledTimes(2))
    await act(async () => { pendingDelete.resolve() })
    expect(fetchProjectTasks, '甲的删除回来了，不该再拉甲的任务').toHaveBeenCalledTimes(2)
    expect(screen.getByText('乙的任务')).toBeInTheDocument()

    // 回到甲：编辑在途时切到乙，同理
    vi.mocked(deleteProjectTask).mockResolvedValue(undefined)
    fireEvent.click(screen.getAllByText('打开')[0])
    await screen.findByText('甲的任务')
    fireEvent.click(within(taskRowOf('甲的任务')).getByText('编辑'))
    const dialog = await screen.findByRole('dialog')
    const pendingSave = deferred<ProjectTask>()
    vi.mocked(updateProjectTask).mockImplementation(() => pendingSave.promise)
    fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(updateProjectTask).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getAllByText('打开')[1])
    await screen.findByText('任务 — 新产线')
    const calls = vi.mocked(fetchProjectTasks).mock.calls.length
    await act(async () => { pendingSave.resolve(task(9, '甲的任务')) })
    expect(fetchProjectTasks, '甲的保存回来了，不该再拉甲的任务').toHaveBeenCalledTimes(calls)
  })

  it('没有管理权限：任务行里的编辑 / 删除置灰、点了没反应', { timeout: 30_000 }, async () => {
    vi.mocked(fetchProjects).mockResolvedValue(pageOf([PROJECT]))
    vi.mocked(fetchProjectTasks).mockResolvedValue([task(9, '迁移数据库')])
    render(<PermContext.Provider value={{ ...permOf(), hasPerm: () => false }}><ProjectPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('打开'))
    await screen.findByText('迁移数据库')
    for (const label of ['编辑', '删除']) {
      const entry = within(taskRowOf('迁移数据库')).getByText(label)
      expect(entry, `${label} 置灰`).toHaveStyle({ pointerEvents: 'none' })
      fireEvent.click(entry)
    }
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText('删除该任务？')).not.toBeInTheDocument()
  })
})
