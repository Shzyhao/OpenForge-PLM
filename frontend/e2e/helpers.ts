import { expect, type APIResponse, type Locator, type Page, type Response } from '@playwright/test'

/**
 * 契约层 e2e 公共助手（frontend/e2e/，CI stack-smoke 回归）。
 * testMatch 只收 *.e2e.ts——本文件不被当作用例执行。
 */

/**
 * 每次调用取一个新的唯一后缀：断言只锚定本轮创建的数据，多次运行/CI retries 重试互不污染。
 * 在用例体内调用——不依赖模块加载时机，同文件多用例与重试各自取新值，带唯一键的数据（connCode）不撞车。
 */
export function runSuffix(): string {
  return Date.now().toString(36)
}

/**
 * 登录 → 离开登录页、应用骨架渲染。
 * admin 密码用公开默认值（与 smoke.sh 一致，见 README/部署约束）；Seed 步骤已把 admin / e2e-agent
 * 置为免首登强改密（first_login_change=0）。
 */
export async function login(page: Page, username = 'admin', password = 'smoke-test-2026') {
  await page.goto('/login')
  await page.getByPlaceholder('用户名').fill(username)
  await page.getByPlaceholder('密码').fill(password)
  await page.getByRole('button', { name: /^登\s*录$/ }).click()   // antd 两字按钮插空格：登 录
  await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 30_000 })
  // antd Layout 嵌套（外层 sider + 内层 content），取首个即可
  await expect(page.locator('.ant-layout').first()).toBeVisible()
}

/** 登录后的 Bearer 请求头（page.request 直调 API 造数据/交叉核对用）。 */
export async function authHeaders(page: Page): Promise<Record<string, string>> {
  const token = (await page.evaluate(() => localStorage.getItem('openforge_token'))) ?? ''
  expect(token, '登录后 localStorage 应有令牌').not.toBe('')
  return { Authorization: `Bearer ${token}` }
}

type JsonResp = Response | APIResponse

/**
 * 断言 JSON 端点 HTTP 200 且业务码为 0，返回 data（非 0/非 2xx 在此给出明确失败点而非 Modal 未关）。
 * 页面响应（waitForResponse）与 page.request 直调的响应都收。
 */
export async function okData(r: JsonResp, what: string): Promise<any> {
  const text = await r.text()
  expect(r.status(), `${what} HTTP 应 200: ${text}`).toBe(200)
  const json = JSON.parse(text)
  expect(json.code, `${what} 业务码应为 0: ${text}`).toBe(0)
  return json.data
}

/** 带登录令牌直调 JSON 端点并断言成功，返回 data（前置数据与交叉核对）。 */
export async function apiData(
  page: Page, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, what: string,
  headers: Record<string, string>, data?: unknown,
): Promise<any> {
  return okData(await page.request.fetch(path, { method, headers, data, timeout: 30_000 }), what)
}

/**
 * 定位某 Select 本次打开的下拉：页面里别的 Select 的下拉可能还在收起动画中（选项文字相同时会误中），
 * 用输入框的 aria-controls 认准这一个。rc-select 的 aria-controls 指向下拉里的无障碍列表节点
 * （空的 role=listbox），真正的选项在它所在的 .ant-select-dropdown 容器下。
 */
async function dropdownOf(page: Page, selector: Locator): Promise<Locator> {
  const listId = await selector.locator('input').getAttribute('aria-controls')
  return listId
    ? page.locator('.ant-select-dropdown').filter({ has: page.locator(`[id="${listId}"]`) })
    : page.locator('.ant-select-dropdown').last()
}

/** antd Select：mousedown 开下拉后点可见选项（actionability 不稳定；role=option 是屏外 aria 列表）。 */
export async function pickOption(page: Page, selector: Locator, optionText: string | RegExp) {
  await selector.locator('.ant-select-selector').dispatchEvent('mousedown')
  const dropdown = await dropdownOf(page, selector)
  await dropdown.locator('.ant-select-item-option', { hasText: optionText }).first().click()
}

/**
 * antd Select 当前可选的选项文字（按展示顺序）——钉住「下拉里到底给了哪些选项」这类契约
 * （如选项须与后端接受的集合一致）。收起用点抽屉标题而非 Esc：Esc 会连带关掉所在抽屉。
 */
export async function optionTexts(page: Page, selector: Locator, closeTarget: Locator): Promise<string[]> {
  await selector.locator('.ant-select-selector').dispatchEvent('mousedown')
  const dropdown = await dropdownOf(page, selector)
  await dropdown.locator('.ant-select-item-option').first().waitFor()
  const texts = await dropdown.locator('.ant-select-item-option').allTextContents()
  await closeTarget.click()
  return texts
}

/**
 * 远程搜索型 Select（showSearch + filterOption=false，onSearch 拉选项）：开下拉 → 键入关键字 →
 * 等这次搜索的响应落定（选项是异步到的，不等会点到空列表/上一轮结果）→ 点首个匹配选项。
 * searchUrlPart 用于从并发请求里认出搜索请求（如 '/api/v1/parts?'）。
 */
export async function searchAndPick(page: Page, selector: Locator, keyword: string, searchUrlPart: string) {
  await selector.locator('.ant-select-selector').dispatchEvent('mousedown')
  const searched = page.waitForResponse((r) => r.request().method() === 'GET'
    && r.url().includes(searchUrlPart) && decodeURIComponent(r.url()).includes(keyword))
  await selector.locator('input').fill(keyword)
  await searched
  const dropdown = await dropdownOf(page, selector)
  await dropdown.locator('.ant-select-item-option', { hasText: keyword }).first().click()
}
