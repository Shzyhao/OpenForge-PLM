import { expect, test, type Page } from '@playwright/test'

/**
 * 协作文批 e2e（v1.43 扩面，#144 模式复制）：
 * 骨架5 审批通知闭环（task.created/task.completed 双通知 + 已读）；
 * 骨架6 审批委托 CRUD 与跨用户待办语义（candidate 任务不进委托收件箱——委托仅覆盖已领取任务，现状语义钉住）。
 *
 * Seed 前置（CI Seed 步骤 / 本地同款）：e2e-agent 用户（NORMAL/租户0/免首登强改密，
 * 密码=拷贝 admin 哈希即 smoke-test-2026 可登录）+ 绑 ENGINEER 角色。
 */

const SUFFIX = Date.now().toString(36)

async function login(page: Page, username = 'admin', password = 'smoke-test-2026') {
  await page.goto('/login')
  await page.getByPlaceholder('用户名').fill(username)
  await page.getByPlaceholder('密码').fill(password)
  await page.getByRole('button', { name: /^登\s*录$/ }).click()
  await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 30_000 })
  await expect(page.locator('.ant-layout').first()).toBeVisible()
}

test('骨架5：发起变更 → 待办通知 → 办理 → 进展通知 → 已读', async ({ page }) => {
  const title = `E2E通知${SUFFIX}`
  await login(page)
  const token = await page.evaluate(() => localStorage.getItem('openforge_token'))
  const hdr = { headers: { Authorization: `Bearer ${token}` } }
  const listTasks = async () => {
    const resp = await page.request.get('/api/v1/workflow/tasks/my', hdr)
    return ((await resp.json()).data ?? []) as Array<{ id: number; instanceId: number }>
  }
  const baseline = Math.max(0, ...(await listTasks()).map((t) => t.id))

  await page.goto('/change')
  await page.getByRole('button', { name: '发起变更' }).click()
  const submitResp = page.waitForResponse(
    (r) => r.url().includes('/changes/requests') && r.request().method() === 'POST')
  await page.getByLabel('变更标题').fill(title)
  await page.getByRole('button', { name: '提交评审' }).click()
  const created = await submitResp
  expect(created.status(), `ECR 创建应成功: ${await created.text()}`).toBe(200)
  await expect(page.getByLabel('变更标题')).toBeHidden({ timeout: 30_000 })

  // 轮询新任务并取 instanceId（通知行以「流程实例 #instanceId」锚定本轮，防历史同名通知掩盖）
  let newTaskId = 0
  let instanceId = 0
  for (let i = 0; i < 20 && !newTaskId; i++) {
    const t = (await listTasks()).find((x) => x.id > baseline)
    if (t) { newTaskId = t.id; instanceId = t.instanceId }
    else await page.waitForTimeout(3000)
  }
  expect(newTaskId, '审批任务应已生成').toBeTruthy()
  expect(instanceId, '任务应携带流程实例 id（通知锚定用）').toBeTruthy()

  // 待办通知：task.created 发给候选角色全员（admin ∈ ADMINS），title=「待办审批：+节点名」，
  // content 含「流程实例 #N」——行锚 instanceId 防历史同名通知掩盖（审查 P2）
  await page.goto('/notifications')
  const noticeRow = page.locator('tr', { hasText: `流程实例 #${instanceId}` })
    .filter({ hasText: '待办审批：变更评审' }).first()
  await expect(noticeRow).toBeVisible({ timeout: 60_000 })

  // 办理
  await page.goto('/tasks')
  const item = page.locator('.ant-list-item', { hasText: `#${newTaskId}` })
  await expect(item).toBeVisible({ timeout: 30_000 })
  await item.getByRole('button', { name: /通\s*过$/ }).click()
  await page.locator('.ant-modal-footer').getByRole('button', { name: /通\s*过$/ }).click()
  await expect(page.getByText('已通过')).toBeVisible()

  // 进展通知：task.completed 发给发起人（initiator=admin）——先切到通知中心再轮询
  // （此前实纱：忘跳页在 /tasks 上轮询 + isVisible 瞬查打在 fetch 窗口上，双双假失败）
  await page.goto('/notifications')
  const progressRow = page.locator('tr', { hasText: `流程实例 #${instanceId}` })
    .filter({ hasText: '已通过' }).first()
  let progressSeen = false
  for (let i = 0; i < 6 && !progressSeen; i++) {
    await page.reload()
    try {
      await progressRow.waitFor({ state: 'visible', timeout: 8000 })
      progressSeen = true
    } catch {
      // 通知链路可能仍在途，继续下一轮
    }
  }
  expect(progressSeen, 'task.completed 通知应到达发起人').toBeTruthy()

  // 已读：待办通知标记已读（行内按钮消失）
  await noticeRow.getByRole('button', { name: /已\s*读$/ }).click()
  await expect(noticeRow.getByRole('button', { name: /已\s*读$/ })).toHaveCount(0)
})

test('骨架6：审批委托 CRUD 与跨用户待办语义', async ({ page }) => {
  await login(page)   // admin = 委托人
  await page.goto('/workflow/delegates')
  // 计数锚「（我）」后缀（principal cell 因库而异：陈库 Admin（我）/新库 Administrator（我））；
  // 只断言本轮建撤对称（count 回 baseline）——陈库历史规则不强制清零（运维层面处理）
  const countRules = () => page.locator('tr')
    .filter({ hasText: /E2E代理|用户 #\d+/ })
    .filter({ hasText: '（我）' }).count()
  // 等列表数据行渲染完成再采样（刚挂载时 rules fetch 未回，计数恒 0——实纱）
  await page.locator('tr').filter({ hasText: '（我）' }).first()
    .waitFor({ state: 'visible', timeout: 15_000 }).catch(() => { })
  const beforeCount = await countRules()
  await page.getByRole('button', { name: '新建委托' }).click()
  // 被委托人：本地过滤下拉（label 含 username 与 #id）
  await page.getByLabel('被委托人').dispatchEvent('mousedown')
  await page.keyboard.type('E2E')   // label=「E2E代理 (#id)」不含 username——按 displayName 过滤
  const agentOption = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option',
    { hasText: 'E2E代理' })
  await agentOption.first().click()
  // 生效期：今天起 7 天（RangePicker 双 input，fill+Enter）
  const fmt = (offsetDays: number) => {
    const t = new Date(Date.now() + offsetDays * 86_400_000)
    const p = (n: number) => String(n).padStart(2, '0')
    return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} 00:00:00`
  }
  const range = page.locator('.ant-picker-range')
  await range.locator('input').first().click()
  await range.locator('input').first().fill(fmt(0))
  await page.keyboard.press('Enter')
  await range.locator('input').nth(1).fill(fmt(7))
  await page.keyboard.press('Enter')
  // 等 POST 落库+Modal 关闭再断言列表（提交后立即查会打在请求在途/列表刷新前——同骨架3 实纱）
  const createResp = page.waitForResponse(
    (r) => r.url().includes('/delegates') && r.request().method() === 'POST')
  await page.getByRole('button', { name: /创\s*建$/ }).click()   // Modal okText=创建（两字按钮插空格）
  const resp = await createResp
  expect(resp.status(), `委托规则创建应成功: ${await resp.text()}`).toBe(200)
  await expect(page.getByLabel('被委托人')).toBeHidden({ timeout: 30_000 })

  // 确定性行锚：被委托人 cell 双形态（users 加载后「E2E代理」/未加载窗口「用户 #N」）——
  // 正则锚覆盖两形态叠加 principal 稳定列（实纱：陈库 users fetch 慢时 #agentId 锚失配）
  // principal cell 文本因库而异（陈库 displayName=Admin → Admin（我）；新库=Administrator（我））——
  // 锚用户无关的「（我）」后缀
  const ourRow = page.locator('tr')
    .filter({ hasText: /E2E代理|用户 #\d+/ })
    .filter({ hasText: '（我）' })
  await expect(ourRow.first()).toBeVisible({ timeout: 15_000 })

  // 跨用户语义（现状钉住，审查 P1）：造一条「在办的 ADMINS 候选任务」作对照——
  // candidate 任务（无 assignee）不进委托收件箱（委托仅覆盖已领取任务）。
  // 断言锚定对照任务的 instanceId（陈库可能有其他 admin 在办任务被正确并入，不能断言全空——
  // 语义若改为 candidate 并入/规则未生效/agent 被拒，此处翻红）。
  await page.evaluate(() => localStorage.clear())
  await login(page)
  await page.goto('/change')
  await page.getByRole('button', { name: '发起变更' }).click()
  const ctrlResp = page.waitForResponse(
    (r) => r.url().includes('/changes/requests') && r.request().method() === 'POST')
  await page.getByLabel('变更标题').fill(`E2E委托对照${SUFFIX}`)
  await page.getByRole('button', { name: '提交评审' }).click()
  const ctrl = await ctrlResp
  expect(ctrl.status(), '对照任务创建应成功').toBe(200)
  await expect(page.getByLabel('变更标题')).toBeHidden({ timeout: 30_000 })
  const adminToken = await page.evaluate(() => localStorage.getItem('openforge_token'))
  let ctrlInstanceId = 0
  for (let i = 0; i < 10 && !ctrlInstanceId; i++) {
    const list = await (await page.request.get('/api/v1/workflow/tasks/my',
      { headers: { Authorization: `Bearer ${adminToken}` } })).json()
    const t = (list.data ?? []).find((x: { nodeName: string }) => x.nodeName === '变更评审')
    if (t) ctrlInstanceId = t.instanceId
    else await page.waitForTimeout(3000)
  }
  expect(ctrlInstanceId, '对照任务应已生成（变更评审节点）').toBeTruthy()

  await page.evaluate(() => localStorage.clear())
  await login(page, 'e2e-agent')
  const agentToken = await page.evaluate(() => localStorage.getItem('openforge_token'))
  const agentList = await page.request.get('/api/v1/workflow/tasks/my',
    { headers: { Authorization: `Bearer ${agentToken}` } })
  expect(agentList.status(), 'agent my-tasks 请求应成功（排除 403/失败空态假真）').toBe(200)
  const agentTasks = (await agentList.json()).data ?? []
  const ctrlInAgent = agentTasks.some((t: { instanceId: number }) => t.instanceId === ctrlInstanceId)
  expect(ctrlInAgent, '对照 candidate 任务不应进委托收件箱（现状语义，语义变更时翻红）').toBe(false)
  await page.goto('/tasks')
  await expect(page.getByText('暂无待办任务').or(page.locator('.ant-list-item').first()))
    .toBeVisible({ timeout: 30_000 })

  // admin 清理：撤销委托规则——断言本轮建撤对称（count 回 baseline）；
  // 陈库历史规则不强制清零（运维层面处理），对本轮行锚无干扰（列表倒序，本轮规则在最前）
  await login(page)
  await page.goto('/workflow/delegates')
  await page.locator('tr')
    .filter({ hasText: /E2E代理|用户 #\d+/ })
    .filter({ hasText: '（我）' }).first()
    .getByRole('button', { name: /撤\s*销$/ }).click()
  await expect(page.getByText('已撤销')).toBeVisible()
  await expect(countRules()).resolves.toBe(beforeCount)
})
