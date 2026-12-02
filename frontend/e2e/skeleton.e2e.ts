import { expect, test, type Page } from '@playwright/test'

/**
 * 契约层 e2e 骨架路径（issue #144）：
 * 真实浏览器走「页面 → vite 代理 → 网关 → mono」全链，补三层既有测试都绕过的前端拼装面
 * （页面测试 mock API / smoke 直打后端 / 单测 mock 客户端——2026-11-24 审查 10 项高严重度
 * "前后端各自对、拼起来错"缺陷全是这个盲区漏掉的）。
 *
 * 前置（CI stack-smoke job 的 Seed 步骤，本地手动执行同款）：
 *   UPDATE sys_user SET first_login_change=0 WHERE username='admin';   -- 免首登强改密
 *   INSERT INTO part_category ... VALUES ('E2E-CAT','E2E分类',...);      -- 物料分类下拉数据源
 * admin 密码用公开默认值（与 smoke.sh 一致，见 README/部署约束）。
 */

// 每轮唯一后缀：断言只锚定本轮创建的数据，多次运行互不污染
const SUFFIX = Date.now().toString(36)

/** 登录 admin → 离开登录页、应用骨架渲染 */
async function login(page: Page) {
  await page.goto('/login')
  await page.getByPlaceholder('用户名').fill('admin')
  await page.getByPlaceholder('密码').fill('smoke-test-2026')
  await page.getByRole('button', { name: /^登\s*录$/ }).click()   // antd 两字按钮插空格：登 录
  await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 30_000 })
  // antd Layout 嵌套（外层 sider + 内层 content），取首个即可
  await expect(page.locator('.ant-layout').first()).toBeVisible()
}

test('骨架1：登录 → 首页加载', async ({ page }) => {
  await login(page)
  await expect(page).not.toHaveURL(/login/)
})

test('骨架2：物料新建走编号引擎取号并回列表', async ({ page }) => {
  const name = `E2E物料${SUFFIX}`
  await login(page)
  await page.goto('/material')
  await page.getByRole('button', { name: '新建物料' }).click()
  await page.getByLabel('物料名称').fill(name)
  // antd Select 在 Modal 内持续重排导致 actionability 不稳定——force 点开（antd 对 mousedown 响应）
  // antd Select 对 actionability 判定不稳定（元素持续重排）且 force click 落点漂移——
  // 直接派发 mousedown（rc-select 监听 mousedown 开启下拉），虚拟滚动只渲染中段选项故选 first()
  await page.getByLabel('物料类型').dispatchEvent('mousedown')
  // 点可见选项（role=option 命中的 aria 隐藏列表在屏外）
  await page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option').first().click()
  await page.getByLabel('物料分类').dispatchEvent('mousedown')
  // E2E-CAT 种子带 sort_order=-999 保序首位（陈库多分类时虚拟滚动只渲染视窗内选项）
  await page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option',
    { hasText: 'E2E分类' }).click()
  await page.getByRole('button', { name: /^确\s*定$/ }).click()
  const row = page.locator('tr', { hasText: name }).first()
  await expect(row).toBeVisible()
  // V5 出厂规则 P+yyyyMMdd+SEQ5 —— 编号引擎真实取号（不是前端拼的）
  await expect(row.getByText(/^P\d{13}$/)).toBeVisible()
})

test('骨架3：发起 ECR → 我的待办审批 → 闭环', async ({ page }) => {
  const title = `E2E变更${SUFFIX}`
  await login(page)
  // 基线必须在提交前取——提交响应返回时事务（含任务生成）已落库，提交后取会把新任务算进基线
  const token = await page.evaluate(() => localStorage.getItem('openforge_token'))
  const hdr = { headers: { Authorization: `Bearer ${token}` } }
  const listIds = async () => {
    const resp = await page.request.get('/api/v1/workflow/tasks/my', hdr)
    return ((await resp.json()).data ?? []).map((t: { id: number }) => t.id)
  }
  const baseline = Math.max(0, ...(await listIds()))
  await page.goto('/change')
  await page.getByRole('button', { name: '发起变更' }).click()
  await page.getByLabel('变更标题').fill(title)
  // 等 POST 真正落库再导航（click 即 goto 会中止在途请求——审查 P1）
  const submitResp = page.waitForResponse(
    (r) => r.url().includes('/changes/requests') && r.request().method() === 'POST')
  await page.getByRole('button', { name: '提交评审' }).click()
  const created = await submitResp
  // 非 2xx 时（如 mono 池耗尽致事务内回环 30s 超时回滚）在此给出明确失败点而非 Modal 未关
  expect(created.status(), `ECR 创建应成功: ${await created.text()}`).toBe(200)
  await expect(page.getByLabel('变更标题')).toBeHidden({ timeout: 30_000 })   // 弹窗关闭=提交流程收尾
  // 创建即启动审批流——先 API 轮询到新任务，再进待办页（页面仅挂载时 load 一次）
  let newTaskId = 0
  for (let i = 0; i < 20 && !newTaskId; i++) {
    newTaskId = (await listIds()).find((id) => id > baseline) ?? 0
    if (!newTaskId) await page.waitForTimeout(3000)
  }
  expect(newTaskId, 'ECR 审批任务应已生成').toBeTruthy()
  await page.goto('/tasks')
  const item = page.locator('.ant-list-item', { hasText: `#${newTaskId}` })
  await expect(item).toBeVisible({ timeout: 30_000 })
  await item.getByRole('button', { name: /通\s*过$/ }).click()   // icon 前缀占 accessible name 尾部锚定
  // 审批意见 Modal（可留空）——okText 是「通 过」非「确定」，锚 modal footer 防与列表按钮混淆
  await page.locator('.ant-modal-footer').getByRole('button', { name: /通\s*过$/ }).click()
  await expect(page.getByText('已通过')).toBeVisible()
  // 变更中心回读：ECR 状态走「详情惰性回流」（判停 #139）——列表先停在评审中，
  // 点行内标题链接打开详情（触发终态回流），关闭后列表刷新为已通过
  await page.goto('/change')
  const row = page.locator('tr', { hasText: title }).first()
  await expect(row).toBeVisible()
  await expect(row.getByText('评审中')).toBeVisible()
  await row.getByText(title).click()
  // Modal.info（antd 中文 locale 默认按钮=知道了）——onOk→load 刷新列表
  await page.getByRole('button', { name: '知道了' }).click()
  await expect(row.getByText('已通过')).toBeVisible({ timeout: 15_000 })
})

test('骨架4：图纸删除 → 回收站恢复往返', async ({ page }) => {
  const title = `E2E图纸${SUFFIX}`
  await login(page)
  await page.goto('/drawing')
  await page.getByRole('button', { name: '新建图纸' }).click()
  await page.getByPlaceholder('图纸标题，如 法兰盘零件图').fill(title)
  await page.getByRole('button', { name: /^确\s*定$/ }).click()
  const row = page.locator('tr', { hasText: title }).first()
  await expect(row).toBeVisible()
  await expect(row.getByText(/^DW/).first()).toBeVisible()   // 编号引擎 DW-日期-流水
  // 草稿删除（图标按钮 danger class）→ Popconfirm 确认
  await row.locator('button.ant-btn-dangerous').click()
  await page.getByRole('button', { name: /^确\s*定$/ }).click()
  await expect(page.locator('tr', { hasText: title })).toHaveCount(0)
  // 回收站 → 图纸 Tab → 恢复（icon 前缀：undo 恢复）→ 回列表
  await page.goto('/recycle')
  await page.getByRole('tab', { name: '图纸' }).click()
  const binRow = page.locator('tr', { hasText: title }).first()
  await expect(binRow).toBeVisible()
  // 等 restore 请求真正完成再导航（审查 P1 同族竞态）
  const restoreResp = page.waitForResponse(
    (r) => r.url().includes('/restore') && r.request().method() === 'POST')
  await binRow.getByRole('button', { name: /恢\s*复$/ }).click()
  await restoreResp
  await page.goto('/drawing')
  await expect(page.locator('tr', { hasText: title }).first()).toBeVisible()
})
