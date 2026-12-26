import { expect, test, type Locator, type Page } from '@playwright/test'
import { apiData, authHeaders, formItem, login, okData, pageToRow, runSuffix } from './helpers'

/**
 * 项目管理 e2e（#144 模式复制）——此前没有任何自动化覆盖（vitest 只有「列表渲染 / 任务面板 / 空态」三条）。
 * 钉的是项目页与项目 / 任务接口之间的契约。页面没有编辑、删除入口（接口也没有更新端点），删除与回收站经接口走：
 * - 空名称被表单拦下、不发请求；
 * - 新建 → 项目编号由后端取号（提示与列表里显示的就是接口返回的那个）、初始为进行中；
 * - 「打开」只拉一次任务，不连带重拉项目列表（此前每次打开都重拉列表：左侧列表闪加载态并被遮住，任务请求发两次）；
 * - 空标题不发请求；慢响应下连点「添加」只建一条任务（创建不幂等，靠在途判断），连点「开始」「结项」只发一次请求；
 * - 任务三态流转 待办 → 进行中 → 已完成，页面与接口同步；接口侧逆向与跨态都被拒；
 * - 先点甲再点丙：甲的任务响应晚到，不盖掉丙的任务面板（用 page.route 把甲的响应扣住造这个窗口）；
 * - 结项 → 列表项换成「已结项」、不再有「打开 / 结项」；接口侧重复结项被拒；
 * - 已结项的项目还留在任务面板里：加任务被接口拒，页面提示原因（此前静默）；
 * - 停在第 2 页新建：成功后回到第 1 页，看得到新建的项目（此前留在原页）——项目不足两页时经接口建垫底的；
 * - 经接口软删 → 页面「刷新」后不再列出 → 回收站「项目」Tab 出现 → 回收站页恢复 → 回到列表（状态与任务都还在）。
 * 项目与任务都带本轮前缀；开头兜底与 finally 都经接口清理（先软删、再到回收站里彻底删除——任务行随之清掉）。
 */

const PREFIX = 'e2e项目'
const TASK_PREFIX = 'e2e任务'

interface Project { id: number; projectNumber: string; name: string; status: string }
interface Task { id: number; title: string; status: string }

const modalTitled = (page: Page, title: string | RegExp) =>
  page.locator('.ant-modal:visible').filter({ has: page.locator('.ant-modal-title', { hasText: title }) })

const notice = (page: Page, text: string) =>
  page.locator('.ant-message-notice').filter({ hasText: text })

/** 左侧项目列表里的一条（任务面板的条目标题是任务名，不会撞）。 */
const projectItem = (page: Page, name: string) =>
  page.locator('.ant-list-item').filter({ hasText: name })

/** 右侧任务面板：嵌在外层卡片里的小卡片（size="small"），标题是「任务 — <项目名>」——按 ant-card-small 认，外层卡片不含它。 */
const taskCard = (page: Page, name: string) =>
  page.locator('.ant-card.ant-card-small').filter({ has: page.locator('.ant-card-head-title', { hasText: `任务 — ${name}` }) })

const taskRow = (card: Locator, title: string) =>
  card.locator('.ant-list-item').filter({ hasText: title })

test('骨架23：项目管理——空名称不发请求 → 新建（编号由接口取号）→ 打开只拉任务 → 连点「添加」只建一条 → 待办 → 进行中 → 已完成 → 晚到的任务响应不串台 → 结项后入口收起、加任务有提示 → 第 2 页新建回到第 1 页 → 接口软删进回收站、恢复后回到列表', async ({ page }) => {
  test.setTimeout(180_000)
  const sfx = runSuffix()
  const name = `${PREFIX}${sfx}`
  const desc = `${PREFIX}描述${sfx}`
  const nameC = `${PREFIX}丙${sfx}`   // 「晚到的响应不串台」里后点的那个项目（没有任务）
  const nameB = `${PREFIX}翻页${sfx}`   // 停在第 2 页时新建的那个
  const taskA = `${TASK_PREFIX}甲${sfx}`
  const taskB = `${TASK_PREFIX}乙${sfx}`
  await login(page)
  const headers = await authHeaders(page)

  const listAll = async () => {
    const out: Project[] = []
    for (let p = 1; ; p++) {
      const data = await apiData(page, 'GET', `/api/v1/projects?page=${p}&pageSize=100`, '查项目列表', headers)
      out.push(...(data.list as Project[]))
      if (p * data.pageSize >= data.total) return out
    }
  }
  const trashed = async () =>
    (await apiData(page, 'GET', '/api/v1/projects/recycle', '查项目回收站', headers).catch(() => [])) as Project[]
  const detail = () => apiData(page, 'GET', `/api/v1/projects/${ID}`, '查项目详情', headers) as Promise<Project>
  const tasks = () =>
    apiData(page, 'GET', `/api/v1/projects/${ID}/tasks`, '查项目任务', headers) as Promise<Task[]>
  let ID = 0   // 本轮项目的 id：软删之后列表 / 详情 / 任务接口都查不到它（软删行按逻辑删除过滤），回收列表 / 恢复 / 彻底删除按它认

  // 页面发出的项目相关请求都记下来：按「从哪个刻度起、匹配几条」数（钉「不发请求」「只发一次」）
  const reqLog: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('/api/v1/projects')) reqLog.push(`${r.method()} ${new URL(r.url()).pathname}${new URL(r.url()).search}`)
  })
  const since = (mark: number, pattern: RegExp) => reqLog.slice(mark).filter((x) => pattern.test(x)).length

  // 开头兜底：清掉历史失败轮次的残留——还在列表里的先软删，回收站里的彻底删除
  const sweep = async () => {
    for (const p of (await listAll().catch(() => [] as Project[])).filter((x) => x.name.startsWith(PREFIX))) {
      await page.request.delete(`/api/v1/projects/${p.id}`, { headers, timeout: 5000 }).catch(() => null)
    }
    for (const t of (await trashed()).filter((x) => x.name.startsWith(PREFIX))) {
      await page.request.post(`/api/v1/projects/${t.id}/purge`, { headers, timeout: 5000 }).catch(() => null)
    }
  }
  await sweep()

  try {
    await apiData(page, 'POST', '/api/v1/projects', '建项目丙', headers, { name: nameC })   // 「不串台」里后点的那个（没有任务）
    await page.goto('/project')
    await expect(page.getByText('← 选择一个项目查看任务')).toBeVisible()   // 没选中项目：右侧是引导文案

    // ================= 空名称：表单拦下、不发请求 =================
    await page.getByRole('button', { name: '新建项目' }).click()
    const modal = modalTitled(page, '新建项目')
    let mark = reqLog.length
    await modal.locator('.ant-btn-primary').click()
    await expect(modal.locator('.ant-form-item-explain-error')).toHaveText('请输入名称')
    await expect(modal).toBeVisible()
    expect(since(mark, /^POST \/api\/v1\/projects$/), '名称为空时不应发出创建请求').toBe(0)

    // ================= 新建：编号由后端取号 =================
    await formItem(modal, '项目名称').locator('input').fill(name)
    await formItem(modal, '描述').locator('textarea').fill(desc)
    mark = reqLog.length
    const creating = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/projects'))   // 先挂监听再点，免得响应抢在监听前回来
    await modal.locator('.ant-btn-primary').click()
    const created = await okData(await creating, '新建项目') as Project
    ID = created.id
    await expect(modal).toBeHidden()
    expect(created.projectNumber, '接口应返回项目编号').not.toBe('')
    await expect(notice(page, `创建成功：${created.projectNumber}`)).toBeVisible()
    const item = projectItem(page, name)
    await expect(item).toContainText(created.projectNumber)
    await expect(item).toContainText(desc)
    const listed = (await listAll()).find((p) => p.id === ID)
    expect(listed, '接口侧：新建的项目应出现在列表里').toMatchObject({ name, status: 'ACTIVE', projectNumber: created.projectNumber })

    // ================= 打开 → 任务面板：只拉一次任务，不重拉项目列表 =================
    mark = reqLog.length
    await item.getByText('打开', { exact: true }).click()
    const card = taskCard(page, name)
    await expect(card).toBeVisible()
    await expect(card.getByText('暂无任务')).toBeVisible()
    await page.waitForTimeout(500)   // 多余的请求（若有）会在这段里落定
    expect(since(mark, /^GET \/api\/v1\/projects\?/), '打开项目不应重拉项目列表').toBe(0)
    expect(since(mark, new RegExp(`^GET /api/v1/projects/${ID}/tasks$`)), '任务只拉一次').toBe(1)

    // 空标题：不发请求
    mark = reqLog.length
    await card.getByRole('button', { name: /添\s*加$/ }).click()
    expect(since(mark, /^POST /), '标题为空时不应发出添加任务请求').toBe(0)
    await expect(card.getByText('暂无任务')).toBeVisible()

    // ================= 添加任务：正常一条；慢响应下连点「添加」也只建一条 =================
    const taskInput = card.getByPlaceholder('新任务标题')
    const addBtn = card.getByRole('button', { name: /添\s*加$/ })
    await taskInput.fill(taskA)
    const addingA = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/api/v1/projects/${ID}/tasks`))
    await addBtn.click()
    const a = await okData(await addingA, '添加任务甲') as Task
    await expect(taskRow(card, taskA).locator('.ant-tag')).toHaveText('TODO')
    await expect(taskInput).toHaveValue('')

    // 把添加请求扣 1.5 秒：第一下还没回来时再点一下
    await page.route(`**/api/v1/projects/${ID}/tasks`, async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 1500))
      await route.continue()
    })
    await taskInput.fill(taskB)
    mark = reqLog.length
    const addingB = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/api/v1/projects/${ID}/tasks`))
    await addBtn.click()
    await page.waitForTimeout(300)
    await addBtn.click()
    const b = await okData(await addingB, '添加任务乙') as Task
    await expect(taskRow(card, taskB)).toHaveCount(1)
    await page.waitForTimeout(1200)   // 第二下若真发了请求，这时也该落库了
    expect(since(mark, /^POST /), '在途时再点「添加」不应再发一次请求').toBe(1)
    expect((await tasks()).filter((t) => t.title === taskB).length, '接口侧：同名任务只有一条').toBe(1)
    await page.unroute(`**/api/v1/projects/${ID}/tasks`)
    expect([a.status, b.status], '接口侧：新任务都是待办').toEqual(['TODO', 'TODO'])
    expect((await tasks()).map((t) => [t.title, t.status]), '接口侧：任务的顺序与状态').toEqual([[taskA, 'TODO'], [taskB, 'TODO']])

    // ================= 待办 → 进行中 → 已完成 =================
    const rowA = taskRow(card, taskA)
    // 把流转请求扣 1.5 秒：第一下还没回来时再点一下，只发一次（第二下会被后端以状态不合法拒掉）
    await page.route(`**/api/v1/projects/tasks/*/move`, async (route) => {
      await new Promise((r) => setTimeout(r, 1500))
      await route.continue()
    })
    mark = reqLog.length
    const movingA = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/api/v1/projects/tasks/${a.id}/move`))
    const startBtn = rowA.getByRole('button', { name: /开\s*始$/ })
    await startBtn.click()
    await page.waitForTimeout(300)
    await startBtn.click()
    await okData(await movingA, '任务甲开始')
    await page.waitForTimeout(1200)
    expect(since(mark, new RegExp(`^POST /api/v1/projects/tasks/${a.id}/move$`)), '在途时再点「开始」不应再发一次请求').toBe(1)
    await page.unroute(`**/api/v1/projects/tasks/*/move`)
    await expect(rowA.locator('.ant-tag')).toHaveText('DOING')
    await expect(rowA.getByRole('button', { name: /完\s*成$/ })).toBeVisible()
    expect((await tasks()).find((t) => t.id === a.id)?.status, '接口侧：甲应为进行中').toBe('DOING')
    expect((await tasks()).find((t) => t.id === b.id)?.status, '接口侧：乙不受影响').toBe('TODO')
    const backToTodo = await page.request.post(`/api/v1/projects/tasks/${a.id}/move`, { headers, data: { status: 'TODO' } })
    expect((await backToTodo.json()).code, '进行中 → 待办不合法，接口应拒绝').not.toBe(0)

    await rowA.getByRole('button', { name: /完\s*成$/ }).click()
    await expect(rowA.locator('.ant-tag')).toHaveText(['DONE', '已完成'])
    await expect(rowA.getByRole('button')).toHaveCount(0)   // 已完成的任务没有流转按钮
    await expect(taskRow(card, taskB).locator('.ant-tag')).toHaveText('TODO')
    expect((await tasks()).map((t) => t.status), '接口侧：甲已完成、乙仍是待办').toEqual(['DONE', 'TODO'])
    const redo = await page.request.post(`/api/v1/projects/tasks/${a.id}/move`, { headers, data: { status: 'DOING' } })
    expect((await redo.json()).code, '已完成 → 进行中不合法，接口应拒绝').not.toBe(0)

    // ================= 先点甲再点丙：甲的任务响应晚到，不盖掉丙的 =================
    // 把本项目（甲）的任务响应扣住：点开它之后再点开丙，丙的面板要立刻出来；放行之后丙的面板仍是丙的（没有任务）
    let release = () => {}
    const gate = new Promise<void>((r) => { release = r })
    await page.route(`**/api/v1/projects/${ID}/tasks`, async (route) => {
      if (route.request().method() === 'GET') await gate
      await route.continue()
    })
    await item.getByText('打开', { exact: true }).click()
    await expect(card).toBeVisible()
    await page.waitForTimeout(300)
    await projectItem(page, nameC).getByText('打开', { exact: true }).click()
    const cardC = taskCard(page, nameC)
    await expect(cardC).toBeVisible({ timeout: 5000 })   // 此前左侧列表被加载态遮住，第二下点不进去
    await expect(cardC.getByText('暂无任务')).toBeVisible()
    release()
    await page.waitForTimeout(1000)   // 给被扣住的那两个请求时间回来
    await expect(cardC).toBeVisible()
    await expect(cardC.locator('.ant-list-item'), '晚到的甲的任务不能显示到丙的面板里').toHaveCount(0)
    await page.unroute(`**/api/v1/projects/${ID}/tasks`)

    // ================= 重新打开：任务与状态都在 =================
    await item.getByText('打开', { exact: true }).click()
    await expect(taskRow(card, taskA)).toContainText('已完成')
    await expect(taskRow(card, taskB).locator('.ant-tag')).toHaveText('TODO')

    // ================= 结项：列表项换成「已结项」、入口收起；面板里加任务被拒时有提示 =================
    // 结项请求同样扣 1.5 秒：连点两下只发一次
    await page.route(`**/api/v1/projects/${ID}/close`, async (route) => {
      await new Promise((r) => setTimeout(r, 1500))
      await route.continue()
    })
    mark = reqLog.length
    const closing = page.waitForResponse((r) => r.url().includes(`/api/v1/projects/${ID}/close`) && r.request().method() === 'POST')
    const closeLink = item.getByText('结项', { exact: true })
    await closeLink.click()
    await page.waitForTimeout(300)
    await closeLink.click()
    const closed = await okData(await closing, '结项') as Project
    await page.waitForTimeout(1200)
    expect(since(mark, new RegExp(`^POST /api/v1/projects/${ID}/close$`)), '在途时再点「结项」不应再发一次请求').toBe(1)
    await page.unroute(`**/api/v1/projects/${ID}/close`)
    expect(closed.status, '接口返回的结项后状态').toBe('CLOSED')
    await expect(notice(page, '已结项')).toBeVisible()
    const closedItem = projectItem(page, name)
    await expect(closedItem.locator('.ant-tag')).toHaveText('已结项')
    await expect(closedItem.getByText('打开', { exact: true })).toHaveCount(0)
    await expect(closedItem.getByText('结项', { exact: true })).toHaveCount(0)
    const closeAgain = await page.request.post(`/api/v1/projects/${ID}/close`, { headers })
    expect((await closeAgain.json()).code, '已结项项目不能重复结项').not.toBe(0)

    // 结项时它正选着：任务面板还留着，「添加」照常可点——接口会拒，页面要把原因说出来（此前没任何提示）
    await expect(card).toBeVisible()
    const taskC = `${TASK_PREFIX}丙${sfx}`
    await card.getByPlaceholder('新任务标题').fill(taskC)
    const rejected = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/api/v1/projects/${ID}/tasks`))
    await addBtn.click()
    expect((await (await rejected).json()).code, '接口侧：已结项项目不能添加任务').not.toBe(0)
    await expect(notice(page, '已结项项目不能添加任务')).toBeVisible()
    await expect(card.locator('.ant-list-item'), '被拒的任务不出现').toHaveCount(2)
    await expect(card.getByPlaceholder('新任务标题')).toHaveValue(taskC)   // 失败不清输入
    expect((await tasks()).length, '接口侧：任务数不变').toBe(2)

    // ================= 停在第 2 页新建：成功后回到第 1 页 =================
    const total = (await apiData(page, 'GET', '/api/v1/projects?page=1&pageSize=10', '查项目总数', headers)).total as number
    const fillers: number[] = []
    for (let i = total; i < 11; i++) {   // 项目不足两页时经接口垫到 11 条（每页 10 条）
      const f = await apiData(page, 'POST', '/api/v1/projects', '建垫底项目', headers, { name: `${PREFIX}垫底${i}${sfx}` }) as Project
      fillers.push(f.id)
    }
    await page.goto('/project')
    await page.locator('.ant-pagination-item-2').click()
    await expect(page.locator('.ant-pagination-item-active')).toHaveText('2')
    await page.getByRole('button', { name: '新建项目' }).click()
    const modal2 = modalTitled(page, '新建项目')
    await formItem(modal2, '项目名称').locator('input').fill(nameB)
    await modal2.locator('.ant-btn-primary').click()
    await expect(modal2).toBeHidden()
    await expect(notice(page, '创建成功：')).toBeVisible()
    await expect(page.locator('.ant-pagination-item-active'), '新建后应回到第 1 页（新项目排在第 1 页）').toHaveText('1')
    await expect(projectItem(page, nameB)).toBeVisible()
    // 垫底的用完就清（不留给下面的步骤：本轮项目要回到第 1 页）
    for (const id of fillers) await page.request.delete(`/api/v1/projects/${id}`, { headers, timeout: 5000 }).catch(() => null)
    for (const id of fillers) await page.request.post(`/api/v1/projects/${id}/purge`, { headers, timeout: 5000 }).catch(() => null)

    // ================= 接口软删 → 页面刷新后不再列出 → 回收站恢复 =================
    await page.goto('/project')
    await expect(projectItem(page, name)).toBeVisible()
    await apiData(page, 'DELETE', `/api/v1/projects/${ID}`, '软删项目', headers)
    const reloaded = page.waitForResponse((r) => r.url().includes('/api/v1/projects?') && r.request().method() === 'GET')
    await page.getByRole('button', { name: 'reload' }).click()   // 卡片右上角的刷新（只有图标）
    await reloaded
    await expect(projectItem(page, name)).toHaveCount(0)
    expect((await trashed()).some((t) => t.id === ID), '接口侧：软删后应出现在回收列表').toBe(true)

    await page.goto('/recycle')
    const projectTab = page.getByRole('tab', { name: /^项目（\d+）$/ })
    await projectTab.click()
    const row = await pageToRow(page, created.projectNumber)
    await expect(row).toContainText(name)
    await expect(row.locator('.ant-tag')).toHaveText('CLOSED')
    const restoring = page.waitForResponse((r) => r.url().includes(`/api/v1/projects/${ID}/restore`) && r.request().method() === 'POST')
    await row.getByRole('button', { name: /恢\s*复$/ }).click()
    await okData(await restoring, '恢复项目')
    await expect(page.getByText('恢复项目成功')).toBeVisible()
    await expect(row).toBeHidden()
    expect((await trashed()).some((t) => t.id === ID), '恢复后不应再出现在回收列表').toBe(false)
    expect(await detail(), '恢复后回到主档，状态还是已结项').toMatchObject({ id: ID, name, status: 'CLOSED' })
    expect((await tasks()).map((t) => t.title), '恢复后任务行还在').toEqual([taskA, taskB])

    await page.goto('/project')
    await expect(projectItem(page, name).locator('.ant-tag')).toHaveText('已结项')
  } finally {
    // 用例超时中断时页面上下文已回收、请求发不出去：清理自己失败不能盖掉原始失败，残留由下一轮开头的兜底扫掉
    await sweep().catch(() => null)
  }
})
