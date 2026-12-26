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
 * 带搜索框、选项在页面里过滤的 antd Select（showSearch，不发请求）：开下拉 → 在搜索框里键入关键字把目标筛出来 → 点它。
 * 下拉是虚拟列表，只渲染前几项：排在渲染窗口之外的选项不进 DOM，直接按文字点不到（库里已有十来个用户时，
 * 刚建的那个就排在窗口之外——选项多寡随环境变，全新库上反而点得到）。
 */
export async function pickOptionBySearch(page: Page, selector: Locator, keyword: string, optionText: string | RegExp) {
  await selector.locator('.ant-select-selector').dispatchEvent('mousedown')
  await selector.locator('input').fill(keyword)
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

// ===== SVG 流程画布（FlowDesigner：流程定义设计器 / 编排画布共用）驱动 =====
// 弹窗关闭后画布 DOM 仍留在页面里（antd Modal 不销毁）——同一页面先后打开两个画布时页面级选择器会命中两个，
// 一律以所在弹窗为根：designerIn(弹窗)。

/** 画布根节点（传入所在弹窗或页面区域）。 */
export const designerIn = (root: Locator) => root.locator('[data-testid="flow-designer"]')

/** 节点本体矩形：data-node-id 在 g/rect/text 上各有一份，rect 才是可点的节点主体 */
export const nodeRect = (canvas: Locator, id: string) => canvas.locator(`rect[data-node-id="${id}"]`)

/** 主线连线（key = e-<序号>-<from>-<to>，序号随连线增删变化，只认两端） */
export const edgePath = (canvas: Locator, from: string, to: string) =>
  canvas.locator(`path[data-edge-key$="-${from}-${to}"]`)

/** 标题精确匹配的抽屉内容区 */
export const drawerTitled = (page: Page, title: string) =>
  page.locator('.ant-drawer-content').filter({
    has: page.locator('.ant-drawer-title', { hasText: new RegExp(`^${title}$`) }),
  })

export const nodeDrawer = (page: Page) => drawerTitled(page, '节点属性')

export async function center(locator: Locator): Promise<{ x: number; y: number }> {
  const box = await locator.boundingBox()
  expect(box, '元素应可见且有包围盒').not.toBeNull()
  return { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 }
}

/**
 * 等弹窗/抽屉的开合动画结束：动画期间节点包围盒被缩放，此刻算出的拖拽坐标会落空；
 * 关抽屉后遮罩的淡出动画期间，指针事件也会被遮罩吃掉。
 * antd 动作类形如 ant-zoom-enter / ant-fade-leave / ant-drawer-mask-motion-leave，动画结束移除。
 * 已关闭弹窗里的元素（不再排版）不算：弹窗关闭与按钮 loading 复位同批发生时，加载图标的过渡事件永远不会触发，
 * 动画类名会一直挂在这个看不见的元素上——重新打开时按钮是干净的（探针实测），对坐标也没有影响。
 */
export async function waitMotionDone(page: Page) {
  await page.waitForFunction(() => [...document.querySelectorAll('[class*="-leave"],[class*="-enter"],[class*="-appear"]')]
    .filter((el) => el.getClientRects().length > 0)
    .every((el) => !/\bant-[a-z-]+-(enter|leave|appear)\b/.test(el.getAttribute('class') ?? '')))
}

/** 从节点的连线锚点拖到目标节点本体：蓝色锚点 = 主线出边，橙色锚点 = 条件分支。 */
export async function dragConnect(page: Page, canvas: Locator, from: string, to: string,
  via: 'main' | 'branch' = 'main') {
  const attr = via === 'branch' ? 'data-branch-handle-id' : 'data-handle-id'
  const handle = await center(canvas.locator(`circle[${attr}="${from}"]`))
  const target = await center(nodeRect(canvas, to))
  await page.mouse.move(handle.x, handle.y)
  await page.mouse.down()
  await page.mouse.move(target.x, target.y, { steps: 8 })
  await page.mouse.up()
}

/** 在画布上拖动节点：只改布局坐标——坐标随定义/规格落库的页面里同样算未保存修改。 */
export async function dragNode(page: Page, canvas: Locator, id: string, dx: number, dy: number) {
  const at = await center(nodeRect(canvas, id))
  await page.mouse.move(at.x, at.y)
  await page.mouse.down()
  await page.mouse.move(at.x + dx, at.y + dy, { steps: 6 })
  await page.mouse.up()
}

/** 关属性抽屉：内容隐藏后遮罩还在淡出——等到动画结束，否则下一次指针操作落在遮罩上。 */
export async function closeDrawer(drawer: Locator) {
  await drawer.locator('.ant-drawer-close').click()
  await expect(drawer).toBeHidden()
  await waitMotionDone(drawer.page())
}

/** antd Form.Item 按标签文字定位（Select 的 label 指向内部 input，按 item 容器定位最稳）。 */
export const formItem = (scope: Locator, label: string | RegExp) =>
  scope.locator('.ant-form-item').filter({ has: scope.page().locator('.ant-form-item-label', { hasText: label }) })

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

/**
 * 没有搜索框的表格（每页 10 条）里定位目标行：目标不一定在当前页——先回到首页，再在 scope 内的表格里
 * 逐页向后翻到它所在的页（上限 80 页，防死循环）。行按文本认，text 须能唯一标识这一行。
 * 翻到底也没有就原样返回空定位器，交给调用方的 toBeVisible 报出清晰失败。
 * scope 默认取当前激活的 Tab 面板：antd 切走的面板仍挂载，页面级选择器会同时命中各 Tab 的表。
 */
export async function pageToRow(
  page: Page, text: string | RegExp, scope: Locator = page.locator('.ant-tabs-tabpane-active'),
): Promise<Locator> {
  const row = scope.locator('tbody tr', { hasText: text }).first()
  const active = scope.locator('.ant-pagination-item-active')
  const first = scope.locator('.ant-pagination-item-1')
  if (await first.count() > 0 && await first.evaluate((el) => !el.classList.contains('ant-pagination-item-active'))) {
    await first.click()
    await expect(active).toHaveText('1')   // 首页渲染完成再找
  }
  const next = scope.locator('.ant-pagination-next')
  for (let i = 0; i < 80 && await row.count() === 0; i++) {
    if (await next.count() === 0 || await next.getAttribute('aria-disabled') === 'true') break
    const before = (await active.textContent()) ?? ''
    await next.click()
    await expect(active).not.toHaveText(before)   // 翻页渲染完成再找
  }
  return row
}
