import { expect, test, type Locator, type Page, type Request, type Response } from '@playwright/test'
import { login, okData } from './helpers'

/**
 * 安全日志 e2e（#144 模式复制）——此前没有任何自动化覆盖（vitest 只有「两个视图各渲染一行」两条）。
 * 钉的是安全日志页与登录日志 / 审计日志接口之间的契约。日志只增不删（接口没有删除入口）：
 * - 默认视图是登录日志，首页各行与「共 N 条」就是接口返回的（时间 / 用户名 / 结果 / IP）；
 * - 按用户名筛选：接口造一次失败登录，页面「刷新」后它排在第一行（失败 / 凭证错误）；
 * - 翻页：不足两页时经接口垫到 16 条（每页 15 条），第 2 页的行数与接口同页对账；同一个词再搜一次回到第 1 页；
 * - 切到操作审计：带回到第 1 页，各行与接口一致（操作人 / 动作 / 对象 / 详情）；按动作筛选；
 * - 先发的筛选响应晚到，不盖掉后一次的结果（此前会把列表换成先搜的那个词的结果）；
 * - 切换视图后，上一个视图晚到的响应不盖掉当前视图的总数（此前审计表格下面显示的是登录日志的总数）。
 * 失败登录用固定用户名 e2e_seclog_bad（不存在的账号：不计失败次数、不会触发锁定）；每轮往登录日志里留 1 行，
 * 库里不足 16 行时补到 16 行——没有清理入口，交给保留期清理。
 */

/** 失败登录的固定用户名——不存在的账号：不计失败次数、不会触发锁定 */
const BAD_USER = 'e2e_seclog_bad'

interface LogPage<T> { list: T[]; total: number; page: number; pageSize: number }
interface LoginLog { id: number; username: string | null; success: number; reason: string | null; ip: string | null; createdAt: string }
interface AuditLog { id: number; operatorId: number | null; operatorName?: string | null; operatorDisplayName?: string | null; action: string; targetType: string; targetId: string | null; detail: string | null; createdAt: string }

/** 页面「操作人」列的写法（2026-12-26 批起）：姓名（用户名）#id——姓名与用户名相同时不重复写，都没有只剩 id */
const operatorCell = (a: AuditLog) => {
  const idPart = a.operatorId == null ? '-' : `#${a.operatorId}`
  const name = a.operatorDisplayName || a.operatorName
  if (!name) return idPart
  return `${name}${a.operatorName && a.operatorName !== name ? `（${a.operatorName}）` : ''}${idPart}`
}

/** 页面时间列的显示格式（去掉 T 与毫秒） */
const fmt = (iso: string) => iso.replace('T', ' ').slice(0, 19)
const rows = (page: Page) => page.locator('.ant-table-tbody tr.ant-table-row')
const totalText = (page: Page) => page.locator('.ant-pagination-total-text')
const activePage = (page: Page) => page.locator('.ant-pagination-item-active')
/** 被扣住的审计响应里写进去的总数：晚到的响应要是盖掉了页面，分页条上出现的就是它 */
const SENTINEL_TOTAL = 987_654_321
/** 等渲染稳定（两帧）之后再断言：晚到的响应刚落地时状态可能还没提交 */
const settled = (page: Page) =>
  page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
const param = (r: Response, name: string) => new URL(r.url()).searchParams.get(name) ?? ''
const isLoginList = (r: Response) => r.request().method() === 'GET' && r.url().includes('/api/v1/security/login-logs?')
const isAuditList = (r: Response) => r.request().method() === 'GET' && r.url().includes('/api/v1/security/audit-logs?')

/** 分页条上的总数；总数为 0 时表格没有分页条，只断言行数 */
async function expectTotal(page: Page, n: number, what?: string) {
  if (n > 0) await expect(totalText(page), what).toHaveText(`共 ${n} 条`)
  else await expect(page.locator('.ant-pagination'), what).toHaveCount(0)
}

/** 在筛选框里输入并回车，等「带这个关键字的列表请求」落定后返回响应体（搜索是服务端过滤的，不等这次响应断言会落在上一次列表上） */
async function search(box: Locator, keyword: string, param_name: 'username' | 'action', what: string): Promise<LogPage<LoginLog & AuditLog>> {
  const matched = (r: Response) => (param_name === 'username' ? isLoginList(r) : isAuditList(r)) && param(r, param_name) === keyword
  const waited = box.page().waitForResponse(matched)
  await box.fill(keyword)
  await box.press('Enter')
  return okData(await waited, what)
}

test('骨架25：安全日志——登录日志首页与接口对账 → 按用户名筛选、接口造一次失败登录后刷新排在第一行 → 第 2 页对账、再搜索回到第 1 页 → 操作审计对账、按动作筛选 → 先发的筛选响应晚到不串台 → 切视图后晚到的响应不盖掉总数', async ({ page }) => {
  test.setTimeout(120_000)
  await login(page)

  const failLogin = async () => {
    const r = await page.request.post('/api/v1/auth/login', { data: { username: BAD_USER, password: 'wrong-password' } })
    expect(r.status(), '不存在的账号登录应被拒（401）').toBe(401)
  }

  // ================= 登录日志：首页各行与总数就是接口返回的 =================
  const firstLoad = page.waitForResponse(isLoginList)
  await page.goto('/system/logs')
  const home = await okData(await firstLoad, '登录日志首页') as LogPage<LoginLog>
  await expect(page.getByRole('button', { name: /登\s*录\s*日\s*志$/ }), '默认视图是登录日志').toHaveClass(/ant-btn-primary/)
  expect(home.list.length, '刚登录过，登录日志不应为空').toBeGreaterThan(0)
  await expect(rows(page)).toHaveCount(home.list.length)
  await expectTotal(page, home.total, '登录日志总数')
  await expect(rows(page).locator('td:nth-child(2)'), '用户名列就是接口返回的').toHaveText(home.list.map((r) => r.username ?? ''))
  await expect(rows(page).locator('td:nth-child(3)'), '结果列按 success 显示').toHaveText(home.list.map((r) => (r.success === 1 ? '成功' : '失败')))
  const firstCells = rows(page).first().locator('td')
  await expect(firstCells.nth(0)).toHaveText(fmt(home.list[0].createdAt))
  await expect(firstCells.nth(4)).toHaveText(home.list[0].ip ?? '')   // 原因列的文案按枚举映射，只对下面本轮造的那一行断言

  // ================= 按用户名筛选：接口造一次失败登录，页面「刷新」后它排在第一行 =================
  const box = page.getByPlaceholder('按用户名筛选')
  const before = await search(box, BAD_USER, 'username', '按用户名筛选') as LogPage<LoginLog>
  await expect(rows(page)).toHaveCount(before.list.length)
  await expectTotal(page, before.total, '筛选后的总数')   // 全新库首跑前这里是 0 行
  await failLogin()
  const refreshing = page.waitForResponse((r) => isLoginList(r) && param(r, 'username') === BAD_USER)
  await page.getByRole('button', { name: 'reload' }).click()
  const after = await okData(await refreshing, '刷新登录日志') as LogPage<LoginLog>
  expect(after.total, '刷新后多一行').toBe(before.total + 1)
  const newest = after.list[0]
  expect(newest, '最新一行就是刚才那次失败登录').toMatchObject({ username: BAD_USER, success: 0, reason: 'BAD_CREDENTIALS' })
  await expect(rows(page)).toHaveCount(after.list.length)
  await expect(rows(page).first().locator('td'), '时间 / 失败 / 凭证错误 / IP 都是接口返回的').toHaveText([
    fmt(newest.createdAt), BAD_USER, '失败', '凭证错误', newest.ip ?? ''])
  await expectTotal(page, after.total, '刷新后的总数')

  // ================= 翻页：不足两页时经接口垫到 16 条；第 2 页与接口同页对账；再搜索回到第 1 页 =================
  for (let i = after.total; i < 16; i++) await failLogin()   // 每页 15 条
  const paddedLoad = page.waitForResponse((r) => isLoginList(r) && param(r, 'username') === BAD_USER && param(r, 'page') === '1')
  await page.getByRole('button', { name: 'reload' }).click()
  const padded = await okData(await paddedLoad, '垫底后刷新') as LogPage<LoginLog>
  expect(padded.total).toBeGreaterThanOrEqual(16)
  const toPage2 = page.waitForResponse((r) => isLoginList(r) && param(r, 'page') === '2')
  await page.locator('.ant-pagination-item-2').click()
  const second = await okData(await toPage2, '登录日志第 2 页') as LogPage<LoginLog>
  await expect(activePage(page)).toHaveText('2')
  await expect(rows(page)).toHaveCount(second.list.length)
  // 本地长寿库每轮多一行：总数超过 30 之后第 2 页也是满页
  expect(second.list.length, '第 2 页的行数').toBe(Math.min(15, padded.total - 15))
  expect(second.list[0].id, '第 2 页接着第 1 页往后（按 id 倒序）').toBeLessThan(padded.list[14].id)
  await expectTotal(page, padded.total, '翻页不改变总数')
  const again = await search(box, BAD_USER, 'username', '同一个词再搜一次') as LogPage<LoginLog>
  expect(again.page, '再搜索应请求第 1 页').toBe(1)
  await expect(activePage(page), '停在后面的页再搜索：回到第 1 页').toHaveText('1')

  // ================= 清掉筛选 → 切到操作审计：回到第 1 页，各行与接口一致 =================
  const toPage2Again = page.waitForResponse((r) => isLoginList(r) && param(r, 'page') === '2')
  await page.locator('.ant-pagination-item-2').click()
  await okData(await toPage2Again, '登录日志第 2 页')
  await expect(activePage(page)).toHaveText('2')
  const cleared = page.waitForResponse((r) => isLoginList(r) && param(r, 'username') === '')
  await box.fill('')
  await box.press('Enter')
  await okData(await cleared, '清掉用户名筛选')
  const auditLoaded = page.waitForResponse(isAuditList)
  await page.getByRole('button', { name: /操\s*作\s*审\s*计/ }).click()
  const audit = await okData(await auditLoaded, '操作审计首页') as LogPage<AuditLog>
  expect(audit.page, '切视图带 page=1').toBe(1)
  await expect(activePage(page)).toHaveText('1')
  await expect(page.locator('thead')).toHaveText(/时间.*操作人.*动作.*对象.*详情/)
  expect(audit.list.length, '审计日志不应为空（模块首次注册就会留痕）').toBeGreaterThan(0)
  await expect(rows(page)).toHaveCount(audit.list.length)
  await expectTotal(page, audit.total, '操作审计总数')
  await expect(rows(page).locator('td:nth-child(3)'), '动作列就是接口返回的').toHaveText(audit.list.map((r) => r.action))
  await expect(rows(page).first().locator('td'), '操作人 / 动作 / 对象 / 详情').toHaveText([
    fmt(audit.list[0].createdAt), operatorCell(audit.list[0]), audit.list[0].action,
    `${audit.list[0].targetType}#${audit.list[0].targetId ?? '-'}`, audit.list[0].detail ?? ''])

  // ================= 按动作筛选 =================
  const auditBox = page.getByPlaceholder('按动作筛选（如 USER_）')
  const registers = await search(auditBox, 'MODULE_REGISTER', 'action', '按动作筛选') as LogPage<AuditLog>
  expect(registers.list.length, '每个模块首次注册时各留一行（库建好之后就在）').toBeGreaterThan(0)
  for (const row of registers.list) expect(row.action).toBe('MODULE_REGISTER')
  await expect(rows(page)).toHaveCount(registers.list.length)
  await expect(rows(page).locator('td:nth-child(3)'), '动作列就是接口返回的').toHaveText(registers.list.map((r) => r.action))
  await expectTotal(page, registers.total, '按动作筛选后的总数')

  // ================= 先发的筛选响应晚到，不盖掉后一次的结果 =================
  // 把第一次搜索（没有结果的词）的响应整个扣住：第二次搜索的结果先落定，再放行第一次——列表不能被换成第一次的结果
  let release = () => {}
  const gate = new Promise<void>((r) => { release = r })
  const heldList = (url: URL) => url.pathname.endsWith('/api/v1/security/audit-logs') && url.searchParams.get('action') === 'ZZNOMATCH'
  await page.route(heldList, async (route) => { await gate; await route.continue() })
  const issued = page.waitForRequest((r: Request) => heldList(new URL(r.url())))
  await auditBox.fill('ZZNOMATCH')
  await auditBox.press('Enter')
  const heldRequest = await issued
  const kept = await search(auditBox, 'MODULE_REGISTER', 'action', '被扣住的那次之后发起的搜索') as LogPage<AuditLog>
  await expect(rows(page)).toHaveCount(kept.list.length)
  release()
  await page.waitForResponse((r: Response) => r.request() === heldRequest)   // 等晚到的那次响应真的回到页面
  await settled(page)
  await expect(rows(page), '晚到的「没有结果的词」不能把列表清空').toHaveCount(kept.list.length)
  await expect(rows(page).locator('td:nth-child(3)')).toHaveText(kept.list.map((r) => r.action))
  await expectTotal(page, kept.total, '总数仍是后一次的')
  await page.unroute(heldList)

  // ================= 切换视图后，上一个视图晚到的响应不盖掉当前视图的总数 =================
  // 先清掉动作筛选（筛选值会原样带给另一个视图：username=MODULE_REGISTER 一行都搜不到）
  const clearedAudit = page.waitForResponse((r) => isAuditList(r) && param(r, 'action') === '')
  await auditBox.fill('')
  await auditBox.press('Enter')
  await okData(await clearedAudit, '清掉动作筛选')
  let releaseStale = () => {}
  const staleGate = new Promise<void>((r) => { releaseStale = r })
  let holdNext = true
  await page.route('**/api/v1/security/audit-logs?*', async (route) => {
    if (!holdNext) return route.continue()
    holdNext = false
    // 请求照常打到服务端，响应里的总数改成一个认得出来的值再扣住：区分力不靠「两个视图的总数碰巧不同」
    const response = await route.fetch()
    const body = await response.json()
    body.data.total = SENTINEL_TOTAL
    await staleGate
    await route.fulfill({ response, json: body })
  })
  const staleIssued = page.waitForRequest((r: Request) => r.method() === 'GET' && r.url().includes('/api/v1/security/audit-logs?'))
  await page.getByRole('button', { name: 'reload' }).click()   // 审计视图的刷新：响应被扣住
  const heldStale = await staleIssued
  const backLoaded = page.waitForResponse(isLoginList)
  await page.getByRole('button', { name: /登\s*录\s*日\s*志$/ }).click()
  const back = await okData(await backLoaded, '切回登录日志') as LogPage<LoginLog>
  await expect(activePage(page)).toHaveText('1')
  await expect(rows(page)).toHaveCount(back.list.length)
  await expectTotal(page, back.total, '切回后的登录日志总数')
  releaseStale()
  await page.waitForResponse((r: Response) => r.request() === heldStale)   // 等晚到的那次响应真的回到页面
  await settled(page)
  await expectTotal(page, back.total, '审计视图晚到的响应不能盖掉登录日志的总数')
  await expect(rows(page).first().locator('td').nth(1), '列表仍是登录日志的').toHaveText(back.list[0].username ?? '')
  await page.unroute('**/api/v1/security/audit-logs?*')
})
