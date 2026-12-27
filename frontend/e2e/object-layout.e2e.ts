import { expect, test, type APIResponse, type Locator, type Page, type Request, type Response } from '@playwright/test'
import { request as pwRequest } from '@playwright/test'
import { apiData, authHeaders, login, okData, optionTexts } from './helpers'

/**
 * 界面设计器（布局设计器）e2e（#144 模式复制）——此前没有任何自动化覆盖（vitest 只有「空态 / 自动选中」两条）。
 * 钉的是设计器页、布局接口、动态数据页三者之间的契约：
 * - 下拉 = 接口最新 50 个对象里的已发布对象（草稿不在下拉里：没有数据页，给它设计布局没有落点），自动选中第一个；
 *   页头 / 定制标记 / 字段顺序都是接口返回的；
 * - 有未保存修改时切页签先确认：「留在本页」修改还在，「放弃并切换」才切（此前直接切走，改了一半的布局说没就没）；
 * - 设计列表布局（上移 / 隐藏 / 自定义标签 / 列宽）→ 保存：请求体就是表里的设计，标记变「已定制」；
 *   保存在途时表格罩住、控件锁住（2026-12-27 批：此前保存期间还能改，在途时改的行被标成已保存、实际没存进去）；
 *   「保存后动态数据页即刻生效」：数据页列表的列序 / 显隐 / 标签按设计来，列宽是定值（固定布局：设了 180 就渲染成 180，
 *   合计超出卡片宽度时横向滚动——此前自动布局只把列宽当提示）；
 * - 「恢复默认」：确认后删掉这类布局的设计制品，回到默认派生（此前没有入口、也没有接口，存过一次就永远标着「已定制」）；
 * - 首行没有「上移」、末行没有「下移」（此前点了会把布局标成「未保存」，顺序其实没变）；
 * - 设计表单布局（顺序 / 标签 / 跨列 / 隐藏）→ 保存 → 数据页新建弹窗的字段序 / 显隐 / 标签 / 跨列按设计来
 *   （一行三格，跨 1 / 2 / 3 = 占 8 / 16 / 24 栅格；此前数据页不读跨列，一律一行一个）；
 * - 切页签时列表布局的响应晚到，不盖掉表单页签里的设计（此前表单页签被换成列表布局的字段，一保存就把表单布局冲掉）。
 * 切对象的竞态（先选的对象响应晚到）、切对象时的未保存确认只由单测钉：全新库里已发布的只有这一个对象，没得切。
 *
 * 固定对象 e2e_device 由骨架10（e2e/metadata.e2e.ts）创建并发布，没有删除 / 下线接口——**本文件的文件名让它在
 * metadata.e2e.ts 之后跑**（Playwright 按文件名排序），单独跑它之前先跑骨架10。设计改的是它的真实布局：
 * 开头兜底与 afterEach 都把它的两个布局恢复默认（已定制的经「恢复默认」接口删掉设计制品；没存过的不动）——
 * 恢复之后定制标记回到「默认布局」。
 * 固定草稿 e2e_layout_draft 给「下拉不列草稿」当对照：同样没有删除接口，按对象键认、不在才建，绝不发布。
 * 对象下拉是虚拟列表（只渲染看得见的那几项）：选项对账只比渲染出来的前几项，固定对象排在后面时先把列表滚到它附近再点。
 * 收尾的恢复放在 afterEach、走不依赖页面的接口会话：用例超时中断时页面上下文已回收，page.request 发不出去。
 */

const OBJECT_KEY = 'e2e_device'
/** 「下拉只列已发布对象」的对照：一个永远是草稿的固定对象 */
const DRAFT_KEY = 'e2e_layout_draft'
/** 恢复布局 / 建对照草稿用的接口登录：与 helpers.login / smoke.sh 同一个公开默认值 */
const ADMIN_PASSWORD = 'smoke-test-2026'

interface ObjectSummary { id: number; objectKey: string; displayName: string; tableName: string; status: string }
interface MetaPage<T> { items: T[]; total: number; page: number; pageSize: number }
interface LayoutField { fieldKey: string; visible: boolean; label?: string | null; width?: number | null; colSpan?: number | null }
interface LayoutData { objectId: number; layoutType: 'FORM' | 'LIST'; customized: boolean; fields: LayoutField[] }
/** 不依赖页面的接口会话（带登录令牌）：用例超时、页面上下文被回收之后也发得出请求 */
interface ApiSession {
  get(path: string): Promise<APIResponse>
  post(path: string, data: unknown): Promise<APIResponse>
  del(path: string): Promise<APIResponse>
  dispose(): Promise<void>
}
type LayoutType = 'LIST' | 'FORM'
/** antd Select 的行高（listItemHeight 默认 32）：虚拟列表滚动时按它估算位置 */
const ROW_HEIGHT = 32

const layoutsPath = (objectId: number, type: LayoutType) => `/api/v1/meta/objects/${objectId}/layouts/${type}`
const layoutMatch = (url: URL) => /\/api\/v1\/meta\/objects\/(\d+)\/layouts\/(LIST|FORM)$/.exec(url.pathname)
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const labelOf = (o: ObjectSummary) => `${o.displayName}（${o.objectKey}）`

const rowsOf = (page: Page) => page.locator('.ant-card .ant-table-tbody > tr.ant-table-row')
/** 设计器的字段行：只认第一列里的字段键 */
const rowOf = (page: Page, key: string) =>
  rowsOf(page).filter({ has: page.locator('td:first-child code', { hasText: new RegExp(`^${escapeRe(key)}$`) }) })
const keysOf = (page: Page) => rowsOf(page).locator('td:first-child code').allTextContents()
const objSelect = (page: Page) => page.locator('.ant-card-head .ant-select').first()
const saveBtn = (page: Page) => page.getByRole('button', { name: '保存布局' })
const resetBtn = (page: Page) => page.getByRole('button', { name: '恢复默认' })
const tabOf = (page: Page, name: '列表布局' | '表单布局') => page.getByRole('tab', { name: new RegExp(name) })
const tagOf = (page: Page, text: '已定制' | '默认布局' | '未保存') => page.locator('.ant-card .ant-tag', { hasText: text })
/** 「有未保存修改」确认框 / 「恢复默认」确认气泡 */
const dirtyModal = (page: Page) => page.locator('.ant-modal:visible').filter({ hasText: '布局有未保存的修改' })
const resetPop = (page: Page) => page.locator('.ant-popconfirm:visible').filter({ hasText: '恢复默认布局？' })
/** 行上两个移动键的禁用情况：[上移, 下移] */
const arrowsDisabled = (row: Locator) =>
  row.locator('td:first-child button').evaluateAll((els) => els.map((b) => (b as HTMLButtonElement).disabled))
/** 表格此刻的内容：字段顺序 / 显隐 / 末列数字框（列宽或跨列）/ 自定义标签 */
const gridOf = async (page: Page) => ({
  keys: await keysOf(page),
  switches: await rowsOf(page).locator('.ant-switch').evaluateAll((els) => els.map((e) => e.getAttribute('aria-checked'))),
  numbers: await rowsOf(page).locator('.ant-input-number-input').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value)),
  labels: await rowsOf(page).locator('td:nth-child(3) input').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value)),
})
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
  expect(token, '恢复布局用的接口登录应成功').not.toBe('')
  const ctx = await pwRequest.newContext({ baseURL: base, extraHTTPHeaders: { Authorization: `Bearer ${token}` } })
  return {
    get: (path) => ctx.get(path),
    post: (path, data) => ctx.post(path, { data }),
    del: (path) => ctx.delete(path),
    dispose: () => ctx.dispose(),
  }
}

/** 对象列表没有关键字过滤（按 id 倒序）：逐页翻到底再找，固定对象排在哪一页都能找到 */
async function listObjects(api: ApiSession): Promise<ObjectSummary[]> {
  const out: ObjectSummary[] = []
  for (let pageNo = 1; ; pageNo++) {
    const body = await (await api.get(`/api/v1/meta/objects?page=${pageNo}&pageSize=100`)).json()
    const data = body.data as MetaPage<ObjectSummary>
    out.push(...data.items)
    if (data.items.length === 0 || pageNo * data.pageSize >= data.total) return out
  }
}

/** 把固定对象已定制的布局恢复默认（经「恢复默认」接口删掉设计制品）；没定制的不动——全新库上「默认布局」那几条断言才走得到 */
async function restoreLayouts(api: ApiSession, target: ObjectSummary) {
  for (const type of ['LIST', 'FORM'] as LayoutType[]) {
    const current = (await (await api.get(layoutsPath(target.id, type))).json()).data as LayoutData
    if (!current.customized) continue
    await okData(await api.del(layoutsPath(target.id, type)), `恢复 ${type} 布局`)
  }
}

test.afterEach(async () => {
  // 恢复失败就让这条用例红（用例体已经通过时也一样）：不能「用例绿、固定对象的布局还停在半截设计上」——骨架10 下一轮按默认布局断言
  const api = await openApi()
  try {
    const target = (await listObjects(api)).find((o) => o.objectKey === OBJECT_KEY)
    if (target) await restoreLayouts(api, target)   // 对象还没发布（骨架10 没跑到）：没有东西要恢复
  } finally {
    await api.dispose()
  }
})

test('骨架27：界面设计器——下拉只列已发布对象、自动选中第一个 → 选固定对象与接口对账、首末行没有空移键 → 有未保存修改切页签先确认 → 设计列表布局并保存（请求体 = 表里的设计；在途表格罩住）→ 数据页列表按设计渲染、列宽是定值 → 恢复默认 → 设计表单布局并保存 → 数据页弹窗按设计渲染（含跨列）→ 切页签时列表布局晚到不盖掉表单页签', async ({ page }) => {
  test.setTimeout(150_000)

  // 开头兜底：上一轮中断时布局可能停在半截设计上——进页面之前先恢复默认（断言「初始 = 默认布局」才站得住）
  const boot = await openApi()
  let target: ObjectSummary | undefined
  try {
    const objects = await listObjects(boot)
    target = objects.find((o) => o.objectKey === OBJECT_KEY)
    if (target) await restoreLayouts(boot, target)
    // 对照草稿不在才建（没有删除接口，建了就一直在）
    if (!objects.some((o) => o.objectKey === DRAFT_KEY)) {
      await okData(await boot.post('/api/v1/meta/objects', {
        objectKey: DRAFT_KEY, displayName: '设计器对照草稿', fields: [{ fieldKey: 'name', displayName: '名称', fieldType: 'STRING', required: true }],
      }), '建对照草稿对象')
    }
  } finally {
    await boot.dispose()
  }
  expect(target, `固定对象 ${OBJECT_KEY} 不在对象列表里——它由骨架10（e2e/metadata.e2e.ts）创建并发布，先跑它`).toBeDefined()
  expect(target!.status, '固定对象应是已发布').toBe('PUBLISHED')

  await login(page)
  const headers = await authHeaders(page)
  // 设计器只向接口取最新 50 个对象、下拉没有搜索：固定对象随新对象增加往下沉，跌出前 50 个就到不了它了
  const latest = (await apiData(page, 'GET', '/api/v1/meta/objects?page=1&pageSize=50', '对象列表', headers)).items as ObjectSummary[]
  const published = latest.filter((o) => o.status === 'PUBLISHED')
  const drafts = latest.filter((o) => o.status !== 'PUBLISHED')
  const targetIndex = published.findIndex((o) => o.objectKey === OBJECT_KEY)
  expect(targetIndex, `固定对象 ${OBJECT_KEY} 不在界面设计器下拉加载的最新 50 个对象之内——本地库对象过多（对象没有删除接口），请改用全新库`)
    .toBeGreaterThanOrEqual(0)
  const objectId = target!.id
  const objectLabel = labelOf(target!)
  const detail = await apiData(page, 'GET', `/api/v1/meta/objects/${objectId}`, '对象详情', headers) as { fields: { fieldKey: string; displayName: string }[] }
  const fieldKeys = detail.fields.map((f) => f.fieldKey)
  const nameOf = (key: string) => detail.fields.find((f) => f.fieldKey === key)!.displayName
  const getLayout = (type: LayoutType) =>
    apiData(page, 'GET', layoutsPath(objectId, type), `读回 ${type} 布局`, headers) as Promise<LayoutData>

  /** 布局列表的响应：指定对象 / 类型就只认它 */
  const layoutResp = (r: Response, type?: LayoutType, id = objectId) => {
    if (r.request().method() !== 'GET') return false
    const m = layoutMatch(new URL(r.url()))
    return !!m && Number(m[1]) === id && (!type || m[2] === type)
  }
  /** 在下拉里点到固定对象：下拉是虚拟列表，它排在后面时先把列表滚到它附近（让它在第 4 行上下） */
  const pickTarget = async () => {
    const select = objSelect(page)
    await select.locator('.ant-select-selector').dispatchEvent('mousedown')
    // 与 helpers.pickOption 同一个办法认准这一个下拉：输入框的 aria-controls 指向下拉里的无障碍列表节点
    const listId = await select.locator('input').getAttribute('aria-controls')
    const dropdown = listId
      ? page.locator('.ant-select-dropdown').filter({ has: page.locator(`[id="${listId}"]`) })
      : page.locator('.ant-select-dropdown').last()
    await dropdown.locator('.ant-select-item-option').first().waitFor()   // 对象列表落定、选项渲染出来再滚
    await dropdown.locator('.rc-virtual-list-holder').evaluate((el, top) => { el.scrollTop = top }, Math.max(0, (targetIndex - 3) * ROW_HEIGHT))
    await dropdown.locator('.ant-select-item-option', { hasText: new RegExp(`^${escapeRe(objectLabel)}$`) }).click()
  }
  /** 选中固定对象（已经是它就不动），等它当前页签的布局落定 */
  const selectObject = async () => {
    if ((await objSelect(page).locator('.ant-select-selection-item').textContent())?.trim() === objectLabel) return
    const loaded = page.waitForResponse((r: Response) => layoutResp(r))
    await pickTarget()
    await loaded
  }
  /** 切到某个页签并等它的布局落定（点的就是当前页签时没有 onChange、不发请求——这种情况下调用方自己等） */
  const switchTab = async (name: '列表布局' | '表单布局') => {
    const type: LayoutType = name === '列表布局' ? 'LIST' : 'FORM'
    if ((await page.locator('.ant-tabs-tab-active').textContent())?.includes(name)) return
    const loaded = page.waitForResponse((r: Response) => layoutResp(r, type))
    await tabOf(page, name).click()
    await loaded
  }

  // ================= 下拉只列已发布对象；自动选中第一个已发布的 =================
  const listed = page.waitForResponse((r: Response) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/meta/objects')
  await page.goto('/meta/designer')
  await listed
  expect(drafts.length, `对照草稿 ${DRAFT_KEY} 应在最新 50 个对象之内——本地库对象过多（对象没有删除接口），请改用全新库`).toBeGreaterThan(0)
  await expect(objSelect(page).locator('.ant-select-selection-item'), '自动选中已发布对象里的第一个（草稿排在它前面也不选）')
    .toHaveText(labelOf(published[0]))
  // 下拉是虚拟列表，只渲染看得见的那几项：渲染出来的选项 = 已发布对象（按接口顺序）的前几项——草稿夹在中间也轮不到它
  const shown = await optionTexts(page, objSelect(page), page.locator('.ant-card-head-title'))
  expect(shown.length).toBeGreaterThan(0)
  expect(shown, '下拉里渲染出来的选项 = 接口最新对象里已发布的前几项、顺序一致')
    .toEqual(published.slice(0, shown.length).map(labelOf))
  expect(shown, '此前：草稿对象也在下拉里').not.toContain(labelOf(drafts[0]))
  await expect(page.getByRole('tab')).toHaveText(['列表布局（列序/可见/列宽）', '表单布局（字段序/可见/标签/跨列）'])
  await expect(page.locator('.ant-tabs-tab-active')).toContainText('列表布局')   // 默认在列表页签

  // ================= 选固定对象：各行与接口对账；首末行没有空移键；干净时保存与恢复默认都不可点 =================
  const initial = await getLayout('LIST')
  expect(initial.customized, '开头已恢复默认').toBe(false)
  await selectObject()
  await expect.poll(() => keysOf(page), '字段顺序 = 布局接口的顺序（开头已恢复默认：按元数据顺序）').toEqual(fieldKeys)
  await expect(rowsOf(page).locator('td:first-child'), '每行 = 字段键 + 字段显示名（显示名取自对象详情）')
    .toHaveText(fieldKeys.map((k) => `${k}${nameOf(k)}`))
  await expect(page.locator('.ant-card-body > .ant-typography'), '页头 = 显示名 · 物理表').toContainText(`${target!.displayName} · ${target!.tableName}`)
  await expect(tagOf(page, '默认布局'), '恢复默认之后定制标记回到默认布局').toBeVisible()
  await expect(tagOf(page, '未保存')).toHaveCount(0)
  await expect(page.locator('.ant-card thead th')).toHaveText(['字段', '显示', '自定义标签', '列宽(px)'])
  for (const sw of await rowsOf(page).locator('.ant-switch').all()) await expect(sw, '全可见').toHaveAttribute('aria-checked', 'true')
  expect((await arrowsDisabled(rowsOf(page).first())), '首行没有「上移」（此前点了会把布局标成「未保存」）').toEqual([true, false])
  expect((await arrowsDisabled(rowsOf(page).last())), '末行没有「下移」').toEqual([false, true])
  expect((await arrowsDisabled(rowsOf(page).nth(1))), '中间行两个键都可点').toEqual([false, false])
  await expect(saveBtn(page), '干净时保存不可点').toBeDisabled()
  await expect(resetBtn(page), '默认布局、没有未保存的修改：恢复默认不可点').toBeDisabled()

  // ================= 有未保存修改时切页签：先确认（此前直接切走，修改说没就没） =================
  await rowOf(page, 'installed_at').locator('td:first-child button').nth(0).click()      // 上移 → 未保存
  await expect(tagOf(page, '未保存')).toBeVisible()
  await expect(resetBtn(page), '有未保存的修改时可用来放弃修改').toBeEnabled()
  await tabOf(page, '表单布局').click()
  await expect(dirtyModal(page)).toBeVisible()
  await expect(page.locator('.ant-tabs-tab-active'), '确认之前仍停在列表页签').toContainText('列表布局')
  await dirtyModal(page).getByRole('button', { name: '留在本页' }).click()
  await expect(dirtyModal(page)).toBeHidden()
  await expect(tagOf(page, '未保存'), '留在本页：修改还在').toBeVisible()
  expect(await keysOf(page), '上移后的顺序还在（installed_at 从第 3 位上移到第 2 位）').toEqual(['name', 'installed_at', 'price', 'is_critical'])
  await tabOf(page, '表单布局').click()
  const formLoaded = page.waitForResponse((r: Response) => layoutResp(r, 'FORM'))
  await dirtyModal(page).getByRole('button', { name: '放弃并切换' }).click()
  await okData(await formLoaded, '放弃之后才切到表单页签')
  await expect(page.locator('.ant-tabs-tab-active')).toContainText('表单布局')
  await expect(tagOf(page, '未保存')).toHaveCount(0)
  // 切回列表页签：干净时直接切，读回来的是落库的那份（上移没有保存，不在里面）
  await switchTab('列表布局')
  await expect.poll(() => keysOf(page)).toEqual(fieldKeys)

  // ================= 设计列表布局 → 保存：请求体 = 表里的设计；标记变「已定制」 =================
  // e2e_device 的字段（骨架10 建的）：name / price / installed_at / is_critical
  expect(fieldKeys, '固定对象的字段集（骨架10 建的四个）').toEqual(['name', 'price', 'installed_at', 'is_critical'])
  await rowOf(page, 'is_critical').locator('td:first-child button').nth(0).click()      // 上移
  expect(await keysOf(page), '上移换序').toEqual(['name', 'price', 'is_critical', 'installed_at'])
  await rowOf(page, 'installed_at').locator('.ant-switch').click()                       // 隐藏
  await rowOf(page, 'name').locator('td').nth(2).locator('input').fill('设备名称')        // 自定义标签
  await rowOf(page, 'name').locator('.ant-input-number-input').fill('600')               // 列宽（设计器允许的上限）
  await rowOf(page, 'name').locator('.ant-input-number-input').blur()
  await rowOf(page, 'price').locator('.ant-input-number-input').fill('180')              // 列宽
  await rowOf(page, 'price').locator('.ant-input-number-input').blur()
  await expect(tagOf(page, '未保存')).toBeVisible()
  await expect(saveBtn(page)).toBeEnabled()
  const designedList: LayoutField[] = [
    { fieldKey: 'name', visible: true, label: '设备名称', width: 600 },
    { fieldKey: 'price', visible: true, width: 180 },
    { fieldKey: 'is_critical', visible: true },
    { fieldKey: 'installed_at', visible: false },
  ]
  // 把保存请求扣 1.5 秒：在途期间表格罩住、控件锁住（2026-12-27 批；此前保存期间还能改——在途时改的行被响应回来的「已保存」标成已保存、实际没存进去）
  const listUrlGlob = `**${layoutsPath(objectId, 'LIST')}`
  await page.route(listUrlGlob, async (route) => {
    if (route.request().method() === 'PUT') await new Promise((r) => setTimeout(r, 1500))
    await route.continue()
  })
  const putList = page.waitForResponse((r: Response) => r.request().method() === 'PUT' && new URL(r.url()).pathname === layoutsPath(objectId, 'LIST'))
  await saveBtn(page).click()
  await expect(page.locator('.ant-card .ant-spin-container.ant-spin-blur'), '保存在途：表格罩住').toBeVisible()
  await expect(rowOf(page, 'price').locator('td').nth(2).locator('input'), '在途时表格里的输入框锁住').toBeDisabled()
  await expect(rowOf(page, 'price').locator('.ant-switch'), '在途时开关锁住').toBeDisabled()
  await expect(saveBtn(page), '在途时保存键不可点').toBeDisabled()
  const putListRaw = await putList
  await page.unroute(listUrlGlob)
  expect(putListRaw.request().postDataJSON(), '保存请求体 = 表里的设计（顺序 / 显隐 / 只带填过的属性）').toEqual({ fields: designedList })
  expect(await okData(putListRaw, '保存列表布局')).toMatchObject({ layoutType: 'LIST', customized: true, fields: designedList })
  await expect(page.locator('.ant-message-notice', { hasText: '布局已保存' }).last()).toBeVisible()
  await expect(tagOf(page, '未保存')).toHaveCount(0)
  await expect(tagOf(page, '已定制')).toBeVisible()
  await expect(saveBtn(page), '保存之后干净了').toBeDisabled()
  await expect(resetBtn(page), '已定制：恢复默认可点').toBeEnabled()
  expect(await getLayout('LIST'), '接口读回 = 刚保存的设计').toMatchObject({ customized: true, fields: designedList })

  // ================= 「保存后动态数据页即刻生效」：列序 / 显隐 / 标签按设计；列宽是定值 =================
  const applied = page.waitForResponse((r: Response) => layoutResp(r, 'LIST'))
  await page.goto(`/meta/data?object=${OBJECT_KEY}`)
  await applied
  const heads = page.locator('.ant-card .ant-table-thead th')
  await expect(heads, '列序 / 显隐 / 标签按设计（没设标签的用字段显示名）')
    .toHaveText(['ID', '设备名称', '价格', '关键', '创建时间', '操作'])
  // 固定布局：设了多宽就渲染多宽（600 + 180 加上 ID / 创建时间的定宽已超过卡片宽度 → 横向滚动，没有多余宽度可分）。
  // 此前自动布局只把列宽当提示（指定 300 / 120 时实测 359 / 143）
  const content = page.locator('.ant-card .ant-table-content')
  const extent = await content.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }))
  expect(extent.scroll, '列宽合计超出卡片宽度：表格可横向滚动').toBeGreaterThan(extent.client)
  const rendered = await heads.evaluateAll((els) => els.map((th) => Math.round(th.getBoundingClientRect().width)))
  expect(rendered[1], '设了 600 的列渲染成 600').toBe(600)
  expect(rendered[2], '设了 180 的列渲染成 180').toBe(180)
  // 表单布局此刻还是默认：新建弹窗按元数据顺序、默认标签、每个字段占一格
  await page.getByRole('button', { name: '新建记录' }).click()
  const modal = page.locator('.ant-modal:visible')
  await expect(modal.locator('.ant-form-item-label'), '表单布局没设计过：按元数据顺序、默认标签')
    .toHaveText(fieldKeys.map((k) => `${nameOf(k)}（${k}）`))
  // 只取直接包着表单项的外层栅格：表单项内部还自带一行（label / 控件两个栅格），不带 span 数字
  const gridCols = modal.locator('.ant-row > .ant-col:has(> .ant-form-item)')
  // toHaveClass 配正则是对整个 class 字符串匹配：认「ant-col-8 后面是空白或结尾」，别写 $（真实 class 末尾还有 antd 的样式哈希）
  await expect(gridCols, '没设计跨列：每个字段占一格（8 / 24）')
    .toHaveClass(fieldKeys.map(() => /(?:^|\s)ant-col-8(?:\s|$)/))
  await modal.locator('.ant-modal-close').click()
  await expect(modal).toBeHidden()

  // ================= 恢复默认：取消不动；确认后删掉设计制品，回到默认派生 =================
  await page.goto('/meta/designer')
  await page.locator('.ant-card-head-title').waitFor()
  await selectObject()
  await expect(tagOf(page, '已定制')).toBeVisible()
  await resetBtn(page).click()
  await expect(resetPop(page)).toBeVisible()
  await expect(resetPop(page)).toContainText('已保存的定制和未保存的修改都会清除')
  await resetPop(page).getByRole('button', { name: /取\s*消$/ }).click()
  await expect(resetPop(page)).toBeHidden()
  expect((await getLayout('LIST')).customized, '取消：接口侧没动').toBe(true)
  await expect(tagOf(page, '已定制'), '取消：页面照旧').toBeVisible()
  await resetBtn(page).click()
  const resetting = page.waitForResponse((r: Response) => r.request().method() === 'DELETE' && new URL(r.url()).pathname === layoutsPath(objectId, 'LIST'))
  await resetPop(page).getByRole('button', { name: /^恢\s*复$/ }).click()
  expect(await okData(await resetting, '恢复默认'), '接口返回的就是恢复后的默认布局')
    .toMatchObject({ layoutType: 'LIST', customized: false, fields: fieldKeys.map((fieldKey) => ({ fieldKey, visible: true })) })
  await expect(page.locator('.ant-message-notice', { hasText: '已恢复默认布局' }).last()).toBeVisible()
  await expect(tagOf(page, '默认布局'), '定制标记回到默认布局（此前存过一次就永远标着已定制）').toBeVisible()
  await expect.poll(() => keysOf(page), '字段回到建模顺序').toEqual(fieldKeys)
  for (const sw of await rowsOf(page).locator('.ant-switch').all()) await expect(sw, '全部恢复可见').toHaveAttribute('aria-checked', 'true')
  await expect(rowsOf(page).locator('td:nth-child(3) input').first(), '自定义标签清掉').toHaveValue('')
  await expect(rowsOf(page).locator('.ant-input-number-input').first(), '列宽清掉').toHaveValue('')
  await expect(resetBtn(page), '回到默认后无物可恢复').toBeDisabled()
  expect(await getLayout('LIST'), '接口读回：默认布局').toMatchObject({ customized: false })
  // 另一类布局不受影响（表单布局此刻没定制，恢复列表之后它还是没定制）
  expect((await getLayout('FORM')).customized).toBe(false)

  // ================= 设计表单布局 → 保存 → 数据页弹窗按设计渲染（含跨列） =================
  await page.goto('/meta/designer')
  await page.locator('.ant-card-head-title').waitFor()
  await selectObject()
  await switchTab('表单布局')
  await expect.poll(() => keysOf(page)).toEqual(fieldKeys)
  await expect(page.locator('.ant-card thead th')).toHaveText(['字段', '显示', '自定义标签', '跨列(1-3)'])
  await rowOf(page, 'price').locator('td:first-child button').nth(0).click()      // 上移到第一位
  await rowOf(page, 'price').locator('td').nth(2).locator('input').fill('单价')    // 自定义标签
  await rowOf(page, 'price').locator('.ant-input-number-input').fill('2')          // 跨 2 列
  await rowOf(page, 'price').locator('.ant-input-number-input').blur()
  await rowOf(page, 'name').locator('.ant-input-number-input').fill('3')           // 跨 3 列（整行）
  await rowOf(page, 'name').locator('.ant-input-number-input').blur()
  await rowOf(page, 'is_critical').locator('.ant-switch').click()                  // 隐藏
  const designedForm: LayoutField[] = [
    { fieldKey: 'price', visible: true, label: '单价', colSpan: 2 },
    { fieldKey: 'name', visible: true, colSpan: 3 },
    { fieldKey: 'installed_at', visible: true },
    { fieldKey: 'is_critical', visible: false },
  ]
  const putForm = page.waitForResponse((r: Response) => r.request().method() === 'PUT' && new URL(r.url()).pathname === layoutsPath(objectId, 'FORM'))
  await saveBtn(page).click()
  const putFormRaw = await putForm
  expect(putFormRaw.request().postDataJSON(), '保存请求体 = 表里的设计').toEqual({ fields: designedForm })
  expect(await okData(putFormRaw, '保存表单布局')).toMatchObject({ layoutType: 'FORM', customized: true, fields: designedForm })
  await expect(tagOf(page, '未保存')).toHaveCount(0)
  await expect(tagOf(page, '已定制')).toBeVisible()
  const appliedForm = page.waitForResponse((r: Response) => layoutResp(r, 'FORM'))
  await page.goto(`/meta/data?object=${OBJECT_KEY}`)
  await appliedForm
  await page.getByRole('button', { name: '新建记录' }).click()
  await expect(modal.locator('.ant-form-item-label'), '弹窗的字段序 / 显隐 / 标签按设计（自定义标签后面仍带字段键）')
    .toHaveText(['单价（price）', '名称（name）', '安装日期（installed_at）'])   // is_critical 隐藏
  // 跨列：一行三格，跨 2 / 3 / 1 = 占 16 / 24 / 8 栅格（此前数据页不读跨列，一律一行一个）
  const spans = await gridCols.evaluateAll((els) =>
    els.map((col) => /(?:^|\s)ant-col-(\d+)(?:\s|$)/.exec(col.className)?.[1] ?? ''))
  expect(spans, '各字段占的栅格').toEqual(['16', '24', '8'])
  await modal.locator('.ant-modal-close').click()
  await expect(modal).toBeHidden()

  // ================= 切页签时列表布局的响应晚到，不盖掉表单页签里的设计 =================
  // 停在表单页签（已定制）→ 切到列表页签、它的响应整个扣住 → 马上切回表单页签 → 放行列表的那次
  await page.goto('/meta/designer')
  await page.locator('.ant-card-head-title').waitFor()
  await selectObject()
  await switchTab('表单布局')
  await expect.poll(() => keysOf(page)).toEqual(designedForm.map((f) => f.fieldKey))
  const formGrid = { keys: ['price', 'name', 'installed_at', 'is_critical'], switches: ['true', 'true', 'true', 'false'],
    numbers: ['2', '3', '1', '1'], labels: ['单价', '', '', ''] }
  expect(await gridOf(page), '表单页签此刻的设计').toEqual(formGrid)
  let release = () => {}
  const gate = new Promise<void>((r) => { release = r })
  const listPath = layoutsPath(objectId, 'LIST')
  const listUrl = (u: URL) => u.pathname === listPath
  // 请求照常打到服务端、拿到响应之后压住不交付：扣请求的话放行那一刻才到服务端，拿不到「晚到」
  const issued = page.waitForRequest((r: Request) => new URL(r.url()).pathname === listPath && r.method() === 'GET')
  await page.route(listUrl, async (route) => {
    const response = await route.fetch()
    await gate
    await route.fulfill({ response })
  })
  await tabOf(page, '列表布局').click()
  const held = await issued
  await switchTab('表单布局')
  await expect.poll(() => keysOf(page), '表单页签的字段先落定，再放行列表的那次——「晚到」才是确定的').toEqual(formGrid.keys)
  release()
  await page.waitForResponse((r: Response) => r.request() === held)   // 等晚到的那次响应真的回到页面
  await settled(page)
  await expect(page.locator('.ant-spin-spinning'), '加载结束后转圈收起').toHaveCount(0)
  // 此前：表单页签被换成列表布局的字段（顺序变、隐藏的字段又出来、跨列全成 1、标签换成列表的），一保存就把表单布局冲掉
  expect(await gridOf(page), '表单页签不能被列表布局的字段盖掉').toEqual(formGrid)
  await expect(tagOf(page, '已定制')).toBeVisible()
  await expect(tagOf(page, '未保存')).toHaveCount(0)
  await page.unroute(listUrl)
  // 落库的表单布局也没被动过
  expect(await getLayout('FORM')).toMatchObject({ fields: designedForm })
})
