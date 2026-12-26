import { expect, test, type APIResponse, type Page, type Request, type Response } from '@playwright/test'
import { request as pwRequest } from '@playwright/test'
import { apiData, authHeaders, login, okData } from './helpers'

/**
 * 模块管理 e2e（#144 模式复制）——此前没有任何自动化覆盖（vitest 只有「列表渲染 / 空态」两条）。
 * 钉的是模块管理页与模块注册表接口之间的契约。启停是真实的状态变更（停用即摘除网关路由），只拿没有依赖方的
 * 「项目」模块练手，「流程」（有启用中的依赖方「变更」）用来钉「被拒」：
 * - 列表各行与 /modules/admin 一致（显示名 / 类型 / 状态 / 版本 / 路由前缀 / 依赖 / 服务地址 / 心跳）；KERNEL 行没有启停键，
 *   接口侧也不许停；
 * - 有启用中依赖方的模块停用被拒：提示点名依赖方，状态不变；
 * - 停用 → 状态换成「停用」、按钮换成「启用」，接口同步、留一行 MODULE_DISABLE 审计（记下操作人）；
 * - 慢响应下连点「启用」只发一次请求（此前连点发两次：两条提示、两行 MODULE_ENABLE 审计——接口对已启用的模块再启用也放行）；
 * - 停用请求在途时点了刷新：那次刷新的响应（停用之前发出的）晚到，不盖掉停用之后的列表（此前列表被换回旧状态）；
 * - 留痕：安全日志页「操作审计」按动作筛得到本轮的停用记录；
 * - 收尾把模块恢复成启用，并等网关侧路由确认恢复（网关 30 秒一轮重同步：停用窗口内赶上那一轮的话，路由要到下一轮才回来）。
 * 开头兜底先把上一轮可能留下的停用态恢复（进页面之前做）；收尾的恢复放在 afterEach、走不依赖页面的接口会话——
 * 用例超时中断时页面上下文已回收、page.request 发不出去，留在 finally 里的恢复会静默落空（模块停在停用态，后面的用例全 404）。
 */

/** 启停的练手对象：没有依赖方的业务模块；被拒那一步用「流程」（「变更」依赖它） */
const LEAF = 'project'
const WITH_DEPENDENT = 'workflow'
/** 恢复模块状态用的接口登录：与 helpers.login / smoke.sh 同一个公开默认值 */
const ADMIN_PASSWORD = 'smoke-test-2026'

interface ModuleInfo {
  id: number; moduleKey: string; moduleType: string; displayName: string; version: string; status: string
  routes: string; dependencies: string; serviceUri: string | null; heartbeatAt: string | null
}
interface AuditLog { id: number; operatorId: number | null; operatorName?: string | null; operatorDisplayName?: string | null; action: string; targetType: string; targetId: string | null; detail: string | null; createdAt: string }

/** 页面「操作人」列的写法（2026-12-26 批起）：姓名（用户名）#id——姓名与用户名相同时不重复写，都没有只剩 id */
const operatorCell = (a: AuditLog) => {
  const idPart = a.operatorId == null ? '-' : `#${a.operatorId}`
  const name = a.operatorDisplayName || a.operatorName
  if (!name) return idPart
  return `${name}${a.operatorName && a.operatorName !== name ? `（${a.operatorName}）` : ''}${idPart}`
}
/** 不依赖页面的接口会话（带登录令牌）：用例超时、页面上下文被回收之后也发得出请求 */
interface ApiSession { get(path: string): Promise<APIResponse>; post(path: string): Promise<APIResponse>; dispose(): Promise<void> }

const TYPE_LABELS: Record<string, string> = { KERNEL: '内核', BUSINESS: '业务', AI: 'AI', EXTENSION: '动态对象' }
const STATUS_LABELS: Record<string, string> = { ENABLED: '启用', DISABLED: '停用', BROKEN: '损坏' }
/** 页面时间列的显示格式（去掉 T 与毫秒） */
const fmt = (iso: string) => iso.replace('T', ' ').slice(0, 19)
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const rows = (page: Page) => page.locator('.ant-table-tbody tr.ant-table-row')

/** 模块行：只认第一列（模块键）的精确文字——'auth' 还出现在别的行的「依赖」列里 */
const moduleRow = (page: Page, key: string) =>
  page.locator('tr.ant-table-row').filter({ has: page.locator('td:first-child', { hasText: new RegExp(`^${escapeRe(key)}$`) }) })
const statusCell = (page: Page, key: string) => moduleRow(page, key).locator('td').nth(3)
const enableBtn = (page: Page, key: string) => moduleRow(page, key).getByRole('button', { name: /启\s*用$/ })
const disableBtn = (page: Page, key: string) => moduleRow(page, key).getByRole('button', { name: /停\s*用$/ })
/** 连着两个确认气泡按文案区分（上一个淡出期间仍是可见的） */
const popconfirmTitled = (page: Page, text: string) => page.locator('.ant-popconfirm:visible').filter({ hasText: text })
const notice = (page: Page, text: string | RegExp) => page.locator('.ant-message-notice').filter({ hasText: text })

/** 等渲染稳定（两帧）之后再断言：晚到的响应刚落地时状态可能还没提交 */
const settled = (page: Page) =>
  page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))

async function openApi(): Promise<ApiSession> {
  // 与 playwright.config.ts 的 baseURL 同源：经 vite 代理到网关，与页面同一条路
  const base = process.env.E2E_BASE_URL || 'http://localhost:5173'
  const anon = await pwRequest.newContext({ baseURL: base })
  let token = ''
  try {
    const r = await anon.post('/api/v1/auth/login', { data: { username: 'admin', password: ADMIN_PASSWORD } })
    token = (await r.json()).data?.accessToken ?? ''
  } finally {
    await anon.dispose()
  }
  expect(token, '恢复模块状态用的接口登录应成功').not.toBe('')
  const ctx = await pwRequest.newContext({ baseURL: base, extraHTTPHeaders: { Authorization: `Bearer ${token}` } })
  return { get: (path) => ctx.get(path), post: (path) => ctx.post(path), dispose: () => ctx.dispose() }
}

async function restoreLeaf(api: ApiSession) {
  const modules = (await (await api.get('/api/v1/modules/admin')).json()).data as ModuleInfo[]
  if (modules.find((m) => m.moduleKey === LEAF)?.status !== 'ENABLED') await api.post(`/api/v1/modules/${LEAF}/enable`)
}

/** 网关 30 秒一轮重同步：停用窗口内赶上那一轮的话，路由要到下一轮才回来——后面的用例还要用项目接口，等到它通为止 */
async function waitRouteBack(api: ApiSession) {
  await expect.poll(async () => {
    const body = await (await api.get('/api/v1/projects?page=1&pageSize=1')).json().catch(() => null)
    return (body?.code ?? null) as number | null
  }, { message: '网关侧项目路由应恢复', timeout: 60_000, intervals: [1000, 2000, 3000] }).toBe(0)
}

test.afterEach(async () => {
  // 恢复失败就让这条用例红（用例体已经通过时也一样）：不能「用例绿、模块停着」
  const api = await openApi()
  try {
    await restoreLeaf(api)
    await waitRouteBack(api)
  } finally {
    await api.dispose()
  }
})

test('骨架26：模块管理——列表与注册表对账、KERNEL 没有启停键 → 有依赖方的停用被拒 → 停用叶子模块（状态 / 按钮 / 接口 / 审计）→ 连点「启用」只发一次 → 停用在途时点刷新、晚到的响应不盖掉新状态 → 启用后等网关路由恢复 → 安全日志页筛得到停用记录', async ({ page }) => {
  test.setTimeout(180_000)
  await login(page)
  const headers = await authHeaders(page)

  const listModules = async () => (await apiData(page, 'GET', '/api/v1/modules/admin', '查模块注册表', headers)) as ModuleInfo[]
  const statusOf = async (key: string) => (await listModules()).find((m) => m.moduleKey === key)?.status
  const auditRows = async (action: string) =>
    (await apiData(page, 'GET', `/api/v1/security/audit-logs?page=1&pageSize=50&action=${action}`, `查 ${action} 审计`, headers) as { list: AuditLog[] }).list

  // 开头兜底：上一轮中断时可能停在停用态——进页面之前先恢复（进了页面再改状态，页面自己的列表请求可能先落库）
  if (await statusOf(LEAF) !== 'ENABLED') await apiData(page, 'POST', `/api/v1/modules/${LEAF}/enable`, '恢复启用项目模块', headers)

  // ================= 列表各行与注册表一致；KERNEL 行没有启停键 =================
  const listed = page.waitForResponse((r) => r.url().includes('/api/v1/modules/admin'))
  await page.goto('/system/modules')
  const modules = await okData(await listed, '模块列表') as ModuleInfo[]
  expect(modules.length).toBeGreaterThan(0)
  await expect(rows(page)).toHaveCount(modules.length)
  await expect(page.locator('thead')).toHaveText(/模块.*显示名.*类型.*状态.*版本.*路由前缀.*依赖.*服务地址.*心跳.*操作/)
  for (const m of modules) {
    const canEnable = m.moduleType !== 'KERNEL' && m.status !== 'ENABLED'
    const canDisable = m.moduleType !== 'KERNEL' && m.status !== 'DISABLED'
    const cells = (await moduleRow(page, m.moduleKey).locator('td').allTextContents()).map((t) => t.trim())
    expect(cells, `模块 ${m.moduleKey} 的各行`).toEqual([
      m.moduleKey, m.displayName, TYPE_LABELS[m.moduleType] ?? m.moduleType, STATUS_LABELS[m.status] ?? m.status, m.version,
      (JSON.parse(m.routes) as string[]).join(''), (JSON.parse(m.dependencies) as string[]).join(', ') || '-',
      m.serviceUri ?? '-', fmt(m.heartbeatAt ?? ''),
      [canEnable && '启 用', canDisable && '停 用'].filter(Boolean).join(''),
    ])
  }
  const leaf = modules.find((m) => m.moduleKey === LEAF)!
  expect(leaf, '练手用的项目模块应在注册表里').toBeDefined()
  const kernel = modules.find((m) => m.moduleType === 'KERNEL')
  expect(kernel, '至少有一个内核模块').toBeDefined()
  const kernelDisable = await page.request.post(`/api/v1/modules/${kernel!.moduleKey}/disable`, { headers })
  expect((await kernelDisable.json()).code, '接口侧：内核模块禁止停用（页面上本来就没有入口）').not.toBe(0)
  expect(await statusOf(kernel!.moduleKey), '内核模块照常启用').toBe('ENABLED')

  // ================= 有启用中依赖方的模块：停用被拒，提示点名依赖方，状态不变 =================
  const guarded = modules.find((m) => m.moduleKey === WITH_DEPENDENT)!
  const dependents = modules.filter((m) => m.status !== 'DISABLED' && (JSON.parse(m.dependencies) as string[]).includes(WITH_DEPENDENT))
  expect(dependents.map((m) => m.moduleKey), '「流程」应有启用中的依赖方（这一步的前提）').toContain('change')
  expect(guarded.status).toBe('ENABLED')
  await disableBtn(page, WITH_DEPENDENT).click()
  await expect(popconfirmTitled(page, `停用 ${guarded.displayName}？`)).toBeVisible()
  const rejecting = page.waitForResponse((r) => r.url().includes(`/modules/${WITH_DEPENDENT}/disable`))
  await popconfirmTitled(page, `停用 ${guarded.displayName}？`).getByRole('button', { name: /确\s*定$/ }).click()
  expect((await (await rejecting).json()).code, '接口侧：存在启用中的依赖方时应拒绝').not.toBe(0)
  await expect(notice(page, '存在启用中的依赖方')).toBeVisible()
  await expect(statusCell(page, WITH_DEPENDENT)).toHaveText('启用')
  await expect(disableBtn(page, WITH_DEPENDENT)).toBeVisible()
  expect(await statusOf(WITH_DEPENDENT)).toBe('ENABLED')
  const disableMark = (await auditRows('MODULE_DISABLE'))[0]?.id ?? 0
  const enableMark = (await auditRows('MODULE_ENABLE'))[0]?.id ?? 0

  // ================= 停用叶子模块：状态换成「停用」、按钮换成「启用」；接口同步、留审计 =================
  await disableBtn(page, LEAF).click()
  const leafPop = popconfirmTitled(page, `停用 ${leaf.displayName}？`)
  await expect(leafPop).toBeVisible()
  const disabling = page.waitForResponse((r) => r.url().includes(`/modules/${LEAF}/disable`))
  await leafPop.getByRole('button', { name: /确\s*定$/ }).click()
  await okData(await disabling, '停用项目模块')
  await expect(notice(page, `${leaf.displayName} 已停用（路由与菜单将在 30s 内摘除）`)).toBeVisible()
  await expect(statusCell(page, LEAF)).toHaveText('停用')
  await expect(enableBtn(page, LEAF)).toBeVisible()
  await expect(disableBtn(page, LEAF)).toHaveCount(0)
  expect(await statusOf(LEAF), '接口侧：应已停用').toBe('DISABLED')
  const newestDisable = (await auditRows('MODULE_DISABLE'))[0]
  expect(newestDisable, '停用留一行审计').toMatchObject({ action: 'MODULE_DISABLE', targetType: 'MODULE', targetId: LEAF })
  expect(newestDisable.id).toBeGreaterThan(disableMark)
  // 启停审计记下操作人（此前 operatorId 为空）：就是当前登录的 admin，接口顺带带出用户名
  const me = await apiData(page, 'GET', '/api/v1/users/me', '查当前用户', headers) as { id: number; username: string; displayName: string | null }
  expect(newestDisable, '停用审计记下操作人').toMatchObject({ operatorId: me.id, operatorName: me.username })

  // ================= 慢响应下连点「启用」只发一次请求 =================
  // 把启用请求扣 1.5 秒：第一下还没回来时再点一下（接口对已启用的模块再启用也放行、每次多一行审计，连点不会被后端拦）
  let enables = 0
  const countEnable = (r: Request) => { if (r.method() === 'POST' && r.url().includes(`/modules/${LEAF}/enable`)) enables++ }
  page.on('request', countEnable)
  await page.route(`**/api/v1/modules/${LEAF}/enable`, async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue() })
  const enabling = page.waitForResponse((r) => r.url().includes(`/modules/${LEAF}/enable`))
  await enableBtn(page, LEAF).click()
  await page.waitForTimeout(300)
  await enableBtn(page, LEAF).dispatchEvent('click')   // 第二下落在在途的按钮上（此时它禁点，真实点击进不去——派发事件模拟连点）
  await okData(await enabling, '启用项目模块')
  await page.waitForTimeout(1500)   // 第二下若真发了请求，这时也该落库了
  page.off('request', countEnable)
  await page.unroute(`**/api/v1/modules/${LEAF}/enable`)
  expect(enables, '在途时再点「启用」不应再发一次请求').toBe(1)
  await expect(notice(page, `${leaf.displayName} 已启用`)).toBeVisible()
  await expect(statusCell(page, LEAF)).toHaveText('启用')
  await expect(enableBtn(page, LEAF)).toHaveCount(0)
  expect(await statusOf(LEAF), '接口侧：应已启用').toBe('ENABLED')
  const newEnables = (await auditRows('MODULE_ENABLE')).filter((a) => a.id > enableMark && a.targetId === LEAF)
  expect(newEnables, '接口侧：连点只留一行启用审计').toHaveLength(1)

  // ================= 停用请求在途时点了刷新：刷新的响应（停用之前发出的）晚到，不盖掉停用之后的列表 =================
  // 扣的是「响应」而不是「请求」：请求照常打到服务端（此刻项目模块还是启用的），响应等停用落库、页面重拉之后才交给页面。
  // 只扣请求的话，放行时服务端按当时的状态应答，拿到的并不是旧状态（撤钉时这一步不红，才发现的）
  let release = () => {}
  const gate = new Promise<void>((r) => { release = r })
  let holdNext = true
  const adminList = (url: URL) => url.pathname.endsWith('/api/v1/modules/admin')
  await page.route(adminList, async (route) => {
    if (!holdNext) return route.continue()
    holdNext = false
    const response = await route.fetch()
    await gate
    await route.fulfill({ response })
  })
  await page.route(`**/api/v1/modules/${LEAF}/disable`, async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue() })
  await disableBtn(page, LEAF).click()
  const leafPop2 = popconfirmTitled(page, `停用 ${leaf.displayName}？`)
  await expect(leafPop2).toBeVisible()
  const disabling2 = page.waitForResponse((r) => r.url().includes(`/modules/${LEAF}/disable`))
  await leafPop2.getByRole('button', { name: /确\s*定$/ }).click()
  await page.waitForTimeout(300)
  const staleIssued = page.waitForRequest((r: Request) => adminList(new URL(r.url())))   // 停用落库之前发出的刷新：被扣住
  await page.getByRole('button', { name: 'reload' }).click()
  const heldRequest = await staleIssued
  await okData(await disabling2, '停用项目模块（在途时点了刷新）')
  await expect(statusCell(page, LEAF), '停用成功后的重拉先回来').toHaveText('停用')
  release()
  await page.waitForResponse((r: Response) => r.request() === heldRequest)   // 等晚到的那次响应真的回到页面
  await settled(page)
  await expect(statusCell(page, LEAF), '停用之前发出的刷新响应晚到，列表不能换回旧状态').toHaveText('停用')
  await expect(enableBtn(page, LEAF)).toBeVisible()
  await expect(disableBtn(page, LEAF)).toHaveCount(0)
  await page.unroute(adminList)
  await page.unroute(`**/api/v1/modules/${LEAF}/disable`)

  // ================= 恢复：经页面启用；等网关侧路由确认恢复 =================
  const enabling2 = page.waitForResponse((r) => r.url().includes(`/modules/${LEAF}/enable`))
  await enableBtn(page, LEAF).click()
  await okData(await enabling2, '启用项目模块')
  await expect(statusCell(page, LEAF)).toHaveText('启用')
  const api = await openApi()
  try {
    await waitRouteBack(api)
  } finally {
    await api.dispose()
  }

  // ================= 留痕：安全日志页「操作审计」按动作筛得到本轮的停用记录 =================
  const newestAgain = (await auditRows('MODULE_DISABLE'))[0]
  expect(newestAgain).toMatchObject({ targetId: LEAF })
  expect(newestAgain.id).toBeGreaterThan(disableMark)
  await page.goto('/system/logs')
  const auditLoaded = page.waitForResponse((r) => r.url().includes('/api/v1/security/audit-logs?'))
  await page.getByRole('button', { name: /操\s*作\s*审\s*计/ }).click()
  await okData(await auditLoaded, '操作审计首页')
  const box = page.getByPlaceholder('按动作筛选（如 USER_）')
  const filtering = page.waitForResponse((r) => r.url().includes('/api/v1/security/audit-logs?') && new URL(r.url()).searchParams.get('action') === 'MODULE_DISABLE')
  await box.fill('MODULE_DISABLE')
  await box.press('Enter')
  const shown = await okData(await filtering, '按动作筛操作审计') as { list: AuditLog[]; total: number }
  expect(shown.list[0]).toMatchObject({ action: 'MODULE_DISABLE', targetType: 'MODULE', targetId: LEAF })
  await expect(rows(page).first().locator('td'), '操作审计第一行就是本轮的停用记录').toHaveText([
    fmt(shown.list[0].createdAt), operatorCell(shown.list[0]), 'MODULE_DISABLE', `MODULE#${LEAF}`, shown.list[0].detail ?? ''])
  const meLabel = `${me.displayName || me.username}${me.displayName && me.displayName !== me.username ? `（${me.username}）` : ''}#${me.id}`
  await expect(rows(page).first().locator('td:nth-child(2)'), '「操作人」列显示用户名称 + id（此前只显示 id）').toHaveText(meLabel)
  await expect(page.locator('.ant-pagination-total-text')).toHaveText(`共 ${shown.total} 条`)
})
