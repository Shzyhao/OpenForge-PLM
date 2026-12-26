import { act, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { message } from 'antd'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  addProjectTask, closeProject, createProject, fetchProjectTasks, fetchProjects, moveTask,
  type Project, type ProjectTask,
} from '../api/project'
import { ApiError } from '../api/client'
import ProjectPage from './ProjectPage'

// R14 第三批（v1.28）：项目页列表/任务面板/空态
// 2026-12-22：契约层 e2e（e2e/project.e2e.ts 骨架23）首跑前后翻出的七处——打开项目连带重拉列表、
// 晚到的任务响应、连点「添加」重复建任务、写操作失败静默、后页新建看不到新项目、
// 连点「开始」「结项」重复提交、刷新按钮不刷任务；另钉自查补的四条（添加 / 流转在途时点刷新、切项目）
// 与独立审查补的两条（在途时切到别的项目照样能提交且不清它刚输入的标题、结项后等列表回来才解在途标记）
vi.mock('../api/project', () => ({
  fetchProjects: vi.fn(),
  fetchProjectTasks: vi.fn(),
  createProject: vi.fn(),
  addProjectTask: vi.fn(),
  closeProject: vi.fn(),
  moveTask: vi.fn(),
}))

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
})
