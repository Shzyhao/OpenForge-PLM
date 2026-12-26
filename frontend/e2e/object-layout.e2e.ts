import { expect, test, type APIResponse, type Locator, type Page, type Request, type Response } from '@playwright/test'
import { request as pwRequest } from '@playwright/test'
import { apiData, authHeaders, login, okData, optionTexts } from './helpers'

/**
 * 界面设计器（布局设计器）e2e（#144 模式复制）——此前没有任何自动化覆盖（vitest 只有「空态 / 自动选中」两条）。
 * 钉的是设计器页、布局接口、动态数据页三者之间的契约：
 * - 下拉 = 接口最新 50 个对象（草稿也在），自动选中第一个；页头 / 定制标记 / 字段顺序都是接口返回的；
 * - 设计列表布局（上移 / 隐藏 / 自定义标签 / 列宽）→ 保存：请求体就是表里的设计，标记变「已定制」；
 *   「保存后动态数据页即刻生效」：数据页列表的列序 / 显隐 / 标签按设计来，列宽原样传给表格；
 * - 首行没有「上移」、末行没有「下移」（此前点了会把布局标成「未保存」，顺序其实没变）；
 * - 设计表单布局（顺序 / 标签 / 跨列 / 隐藏）→ 保存 → 数据页新建弹窗的字段序 / 显隐 / 标签按设计来；
 * - 切页签时列表布局的响应晚到，不盖掉表单页签里的设计（此前表单页签被换成列表布局的字段，一保存就把表单布局冲掉）。
 * 切对象的竞态（先选的对象响应晚到）只由单测钉：全新库里只有这一个对象，没得切。
 *
 * 固定对象 e2e_device 由骨架10（e2e/metadata.e2e.ts）创建并发布，没有删除 / 下线接口——**本文件的文件名让它在
 * metadata.e2e.ts 之后跑**（Playwright 按文件名排序），单独跑它之前先跑骨架10。设计改的是它的真实布局：
 * 开头兜底与 afterEach 都把两个布局写回「与默认等价」（字段按元数据顺序、全可见、不带标签 / 列宽 / 跨列；已经等价就不写，
 * 没存过的布局保持「未定制」）——布局没有「恢复默认」的接口，存过一次就永远标着「已定制」，能恢复的是内容、不是这个标记
 * （所以定制标记断言的是「页面 = 接口的 customized」，两种取值都走得通）。
 * 对象下拉是虚拟列表（只渲染看得见的那几项）：选项对账只比渲染出来的前几项，固定对象排在后面时先把列表滚到它附近再点。
 * 收尾的恢复放在 afterEach、走不依赖页面的接口会话：用例超时中断时页面上下文已回收，page.request 发不出去。
 */

const OBJECT_KEY = 'e2e_device'
/** 恢复布局用的接口登录：与 helpers.login / smoke.sh 同一个公开默认值 */
const ADMIN_PASSWORD = 'smoke-test-2026'

interface ObjectSummary { id: number; objectKey: string; displayName: string; tableName: string; status: string }
interface MetaPage<T> { items: T[]; total: number; page: number; pageSize: number }
interface MetaDetail { id: number; displayName: string; tableName: string; fields: { fieldKey: string; displayName: string }[] }
interface LayoutField { fieldKey: string; visible: boolean; label?: string | null; width?: number | null; colSpan?: number | null }
interface LayoutData { objectId: number; layoutType: 'FORM' | 'LIST'; customized: boolean; fields: LayoutField[] }
/** 不依赖页面的接口会话（带登录令牌）：用例超时、页面上下文被回收之后也发得出请求 */
interface ApiSession { get(path: string): Promise<APIResponse>; put(path: string, data: unknown): Promise<APIResponse>; dispose(): Promise<void> }
type LayoutType = 'LIST' | 'FORM'
/** antd Select 的行高（listItemHeight 默认 32）：虚拟列表滚动时按它估算位置 */
const ROW_HEIGHT = 32

const layoutsPath = (objectId: number, type: LayoutType) => `/api/v1/meta/objects/${objectId}/layouts/${type}`
const layoutMatch = (url: URL) => /\/api\/v1\/meta\/objects\/(\d+)\/layouts\/(LIST|FORM)$/.exec(url.pathname)
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const rowsOf = (page: Page) => page.locator('.ant-card .ant-table-tbody > tr.ant-table-row')
/** 设计器的字段行：只认第一列里的字段键 */
const rowOf = (page: Page, key: string) =>
  rowsOf(page).filter({ has: page.locator('td:first-child code', { hasText: new RegExp(`^${escapeRe(key)}$`) }) })
const keysOf = (page: Page) => rowsOf(page).locator('td:first-child code').allTextContents()
const objSelect = (page: Page) => page.locator('.ant-card-head .ant-select').first()
const saveBtn = (page: Page) => page.getByRole('button', { name: '保存布局' })
const tabOf = (page: Page, name: '列表布局' | '表单布局') => page.getByRole('tab', { name: new RegExp(name) })
const tagOf = (page: Page, text: '已定制' | '默认布局' | '未保存') => page.locator('.ant-card .ant-tag', { hasText: text })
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
  return { get: (path) => ctx.get(path), put: (path, data) => ctx.put(path, { data }), dispose: () => ctx.dispose() }
}

/** 对象列表没有关键字过滤（按 id 倒序）：逐页翻到底再找，固定对象排在哪一页都能找到 */
async function findObject(api: ApiSession): Promise<ObjectSummary | undefined> {
  for (let pageNo = 1; ; pageNo++) {
    const body = await (await api.get(`/api/v1/meta/objects?page=${pageNo}&pageSize=100`)).json()
    const data = body.data as MetaPage<ObjectSummary>
    const hit = data.items.find((o) => o.objectKey === OBJECT_KEY)
    if (hit) return hit
    if (data.items.length === 0 || pageNo * data.pageSize >= data.total) return undefined
  }
}

/** 布局是否「与默认等价」：字段按元数据顺序、全可见、不带标签 / 列宽 / 跨列 */
const isDefaultEquivalent = (layout: LayoutData, detail: MetaDetail) =>
  layout.fields.length === detail.fields.length
  && layout.fields.every((f, i) => f.fieldKey === detail.fields[i].fieldKey && f.visible && f.label == null && f.width == null && f.colSpan == null)

/** 把固定对象的两个布局写回「与默认等价」——已经等价的不写：没存过的布局保持「未定制」，全新库上「默认布局」那一条断言才走得到 */
async function restoreLayouts(api: ApiSession, target: ObjectSummary) {
  const detail = (await (await api.get(`/api/v1/meta/objects/${target.id}`)).json()).data as MetaDetail
  for (const type of ['LIST', 'FORM'] as LayoutType[]) {
    const current = (await (await api.get(layoutsPath(target.id, type))).json()).data as LayoutData
    if (isDefaultEquivalent(current, detail)) continue
    await okData(await api.put(layoutsPath(target.id, type), { fields: detail.fields.map((f) => ({ fieldKey: f.fieldKey, visible: true })) }),
      `恢复 ${type} 布局`)
  }
}

test.afterEach(async () => {
  // 恢复失败就让这条用例红（用例体已经通过时也一样）：不能「用例绿、固定对象的布局还停在半截设计上」——骨架10 下一轮按默认布局断言
  const api = await openApi()
  try {
    const target = await findObject(api)
    if (target) await restoreLayouts(api, target)   // 对象还没发布（骨架10 没跑到）：没有东西要恢复
  } finally {
    await api.dispose()
  }
})

test('骨架27：界面设计器——下拉与对象列表对账、自动选中 → 选固定对象与接口对账、首末行没有空移键 → 设计列表布局并保存（请求体 = 表里的设计）→ 数据页列表按设计渲染 → 设计表单布局并保存 → 数据页弹窗按设计渲染 → 切页签时列表布局晚到不盖掉表单页签', async ({ page }) => {
  test.setTimeout(150_000)

  // 开头兜底：上一轮中断时布局可能停在半截设计上——进页面之前先写回（断言「初始 = 与默认等价」才站得住）
  const boot = await openApi()
  let target: ObjectSummary | undefined
  try {
    target = await findObject(boot)   // 接口侧逐页翻到底再找
    if (target) await restoreLayouts(boot, target)
  } finally {
    await boot.dispose()
  }
  expect(target, `固定对象 ${OBJECT_KEY} 不在对象列表里——它由骨架10（e2e/metadata.e2e.ts）创建并发布，先跑它`).toBeDefined()
  expect(target!.status, '固定对象应是已发布').toBe('PUBLISHED')

  await login(page)
  const headers = await authHeaders(page)
  // 设计器只向接口取最新 50 个对象、下拉没有搜索：固定对象随新对象增加往下沉，跌出前 50 个就到不了它了
  const objects = (await apiData(page, 'GET', '/api/v1/meta/objects?page=1&pageSize=50', '对象列表', headers)).items as ObjectSummary[]
  const targetIndex = objects.findIndex((o) => o.objectKey === OBJECT_KEY)
  expect(targetIndex, `固定对象 ${OBJECT_KEY} 不在界面设计器下拉加载的最新 50 个对象之内——本地库对象过多（对象没有删除接口），请改用全新库`)
    .toBeGreaterThanOrEqual(0)
  const objectId = target!.id
  const objectLabel = `${target!.displayName}（${OBJECT_KEY}）`
  const detail = await apiData(page, 'GET', `/api/v1/meta/objects/${objectId}`, '对象详情', headers) as MetaDetail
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

  // ================= 下拉 = 对象列表；自动选中第一个 =================
  const listed = page.waitForResponse((r: Response) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/meta/objects')
  await page.goto('/meta/designer')
  await listed
  await expect(objSelect(page).locator('.ant-select-selection-item'), '自动选中对象列表的第一个（草稿也在下拉里）')
    .toHaveText(`${objects[0].displayName}（${objects[0].objectKey}）`)
  // 下拉是虚拟列表，只渲染看得见的那几项：渲染出来的选项 = 对象列表（按接口顺序）的前几项
  const shown = await optionTexts(page, objSelect(page), page.locator('.ant-card-head-title'))
  expect(shown.length).toBeGreaterThan(0)
  expect(shown, '下拉里渲染出来的选项 = 接口最新对象的前几项、顺序一致')
    .toEqual(objects.slice(0, shown.length).map((o) => `${o.displayName}（${o.objectKey}）`))
  await expect(page.getByRole('tab')).toHaveText(['列表布局（列序/可见/列宽）', '表单布局（字段序/可见/标签/跨列）'])
  await expect(page.locator('.ant-tabs-tab-active')).toContainText('列表布局')   // 默认在列表页签

  // ================= 选固定对象：各行与接口对账；首末行没有空移键；干净时保存不可点 =================
  const initial = await getLayout('LIST')
  await selectObject()
  await expect.poll(() => keysOf(page), '字段顺序 = 布局接口的顺序（开头已写回与默认等价：按元数据顺序）').toEqual(fieldKeys)
  await expect(rowsOf(page).locator('td:first-child'), '每行 = 字段键 + 字段显示名（显示名取自对象详情）')
    .toHaveText(fieldKeys.map((k) => `${k}${nameOf(k)}`))
  await expect(page.locator('.ant-card-body > .ant-typography'), '页头 = 显示名 · 物理表').toContainText(`${target!.displayName} · ${target!.tableName}`)
  await expect(tagOf(page, initial.customized ? '已定制' : '默认布局'), '定制标记 = 接口的 customized').toBeVisible()
  await expect(tagOf(page, '未保存')).toHaveCount(0)
  await expect(page.locator('.ant-card thead th')).toHaveText(['字段', '显示', '自定义标签', '列宽(px)'])
  for (const sw of await rowsOf(page).locator('.ant-switch').all()) await expect(sw, '全可见').toHaveAttribute('aria-checked', 'true')
  expect((await arrowsDisabled(rowsOf(page).first())), '首行没有「上移」（此前点了会把布局标成「未保存」）').toEqual([true, false])
  expect((await arrowsDisabled(rowsOf(page).last())), '末行没有「下移」').toEqual([false, true])
  expect((await arrowsDisabled(rowsOf(page).nth(1))), '中间行两个键都可点').toEqual([false, false])
  await expect(saveBtn(page), '干净时保存不可点').toBeDisabled()

  // ================= 设计列表布局 → 保存：请求体 = 表里的设计；标记变「已定制」 =================
  // e2e_device 的字段（骨架10 建的）：name / price / installed_at / is_critical
  expect(fieldKeys, '固定对象的字段集（骨架10 建的四个）').toEqual(['name', 'price', 'installed_at', 'is_critical'])
  await rowOf(page, 'is_critical').locator('td:first-child button').nth(0).click()      // 上移
  expect(await keysOf(page), '上移换序').toEqual(['name', 'price', 'is_critical', 'installed_at'])
  await rowOf(page, 'installed_at').locator('.ant-switch').click()                       // 隐藏
  await rowOf(page, 'name').locator('td').nth(2).locator('input').fill('设备名称')        // 自定义标签
  await rowOf(page, 'price').locator('.ant-input-number-input').fill('180')              // 列宽
  await rowOf(page, 'price').locator('.ant-input-number-input').blur()
  await expect(tagOf(page, '未保存')).toBeVisible()
  await expect(saveBtn(page)).toBeEnabled()
  const designedList: LayoutField[] = [
    { fieldKey: 'name', visible: true, label: '设备名称' },
    { fieldKey: 'price', visible: true, width: 180 },
    { fieldKey: 'is_critical', visible: true },
    { fieldKey: 'installed_at', visible: false },
  ]
  const putList = page.waitForResponse((r: Response) => r.request().method() === 'PUT' && new URL(r.url()).pathname === layoutsPath(objectId, 'LIST'))
  await saveBtn(page).click()
  const putListRaw = await putList
  expect(putListRaw.request().postDataJSON(), '保存请求体 = 表里的设计（顺序 / 显隐 / 只带填过的属性）').toEqual({ fields: designedList })
  expect(await okData(putListRaw, '保存列表布局')).toMatchObject({ layoutType: 'LIST', customized: true, fields: designedList })
  await expect(page.locator('.ant-message-notice', { hasText: '布局已保存' }).last()).toBeVisible()
  await expect(tagOf(page, '未保存')).toHaveCount(0)
  await expect(tagOf(page, '已定制')).toBeVisible()
  await expect(saveBtn(page), '保存之后干净了').toBeDisabled()
  expect(await getLayout('LIST'), '接口读回 = 刚保存的设计').toMatchObject({ customized: true, fields: designedList })

  // ================= 「保存后动态数据页即刻生效」：列表的列序 / 显隐 / 标签按设计；列宽原样传给表格 =================
  const applied = page.waitForResponse((r: Response) => layoutResp(r, 'LIST'))
  await page.goto(`/meta/data?object=${OBJECT_KEY}`)
  await applied
  await expect(page.locator('.ant-card .ant-table-thead th'), '列序 / 显隐 / 标签按设计（没设标签的用字段显示名）')
    .toHaveText(['ID', '设备名称', '价格', '关键', '创建时间', '操作'])
  // 列宽：页面把设计传给了表格的列定义。实际渲染宽度由浏览器的自动布局分配（指定 300 / 120 时实测 359 / 143）——那是观察项，不在这里断言
  await expect(page.locator('.ant-card colgroup col').nth(2), '设了列宽的列').toHaveAttribute('style', 'width: 180px;')
  await expect(page.locator('.ant-card colgroup col').nth(1), '没设列宽的列不传宽度').not.toHaveAttribute('style', /width/)
  // 表单布局此刻还是与默认等价：新建弹窗按元数据顺序、默认标签
  await page.getByRole('button', { name: '新建记录' }).click()
  const modal = page.locator('.ant-modal:visible')
  await expect(modal.locator('.ant-form-item-label'), '表单布局没设计过：按元数据顺序、默认标签')
    .toHaveText(fieldKeys.map((k) => `${nameOf(k)}（${k}）`))
  await modal.locator('.ant-modal-close').click()
  await expect(modal).toBeHidden()

  // ================= 设计表单布局 → 保存 → 数据页弹窗按设计渲染 =================
  await page.goto('/meta/designer')
  await page.locator('.ant-card-head-title').waitFor()
  await selectObject()
  await switchTab('表单布局')
  await expect.poll(() => keysOf(page)).toEqual(fieldKeys)
  await expect(page.locator('.ant-card thead th')).toHaveText(['字段', '显示', '自定义标签', '跨列(1-3)'])
  await rowOf(page, 'price').locator('td:first-child button').nth(0).click()      // 上移到第一位
  await rowOf(page, 'price').locator('td').nth(2).locator('input').fill('单价')    // 自定义标签
  await rowOf(page, 'name').locator('.ant-input-number-input').fill('3')           // 跨 3 列
  await rowOf(page, 'name').locator('.ant-input-number-input').blur()
  await rowOf(page, 'is_critical').locator('.ant-switch').click()                  // 隐藏
  const designedForm: LayoutField[] = [
    { fieldKey: 'price', visible: true, label: '单价' },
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
    .toHaveText(['单价（price）', '名称（name）', '安装日期（installed_at）'])   // is_critical 隐藏；跨列数据页没有读（观察项），不断言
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
    numbers: ['1', '3', '1', '1'], labels: ['单价', '', '', ''] }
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
