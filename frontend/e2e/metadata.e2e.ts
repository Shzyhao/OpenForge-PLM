import { expect, test } from '@playwright/test'
import { apiData, authHeaders, login, okData, pickOption, runSuffix } from './helpers'

/**
 * 低代码建模 e2e（v1.47 扩面，#144 模式复制）：骨架10「对象建模 → 发布 → 动态对象数据」——
 * 建对象（字段定义）→ DDL 预览 → 发布（真实建表 + 权限点）→ 动态数据新建/编辑/过滤/排序/软删除。
 *
 * 固定对象键 + 按状态续跑：发布会在库里真实建表（dyn_ 前缀）、创建四个权限点、往左侧菜单注册模块入口，
 * 而已发布对象没有任何删除/下线入口——若沿用「每轮唯一后缀」，本地库每跑一轮就多一份永久残留。
 * CI 每轮全新库，三个阶段都走全链；本地首轮之后从「动态数据」阶段续跑。
 *
 * 续跑不假设固定对象排在列表最前（对象列表按 id 倒序，每多一个新对象它就下沉一位）：接口侧逐页翻到底再找，
 * 页面侧翻到它所在的那一页；待发布的旧草稿先核对字段集与本用例完全一致，再动不可逆的发布。
 *
 * 记录类断言只锚定本轮创建的数据，收尾把本轮记录软删，固定对象的表回到空表。
 */

const OBJECT_KEY = 'e2e_device'
const OBJECT_NAME = 'E2E设备台账'
const TABLE_NAME = `dyn_${OBJECT_KEY}`
/** 对象建模页只向接口取最新 50 条（fetchMetaObjects 默认 pageSize），再按 15 条做客户端分页 */
const PAGE_LISTED_MAX = 50
const PAGE_SIZE = 15

interface FieldSpec { key: string; label: string; type: string; required?: boolean; maxLength?: number }
const FIELDS: FieldSpec[] = [
  { key: 'name', label: '名称', type: 'STRING', required: true, maxLength: 64 },
  { key: 'price', label: '价格', type: 'NUMBER' },
  { key: 'installed_at', label: '安装日期', type: 'DATE' },
  { key: 'is_critical', label: '关键', type: 'BOOLEAN' },
]
const TYPE_LABEL: Record<string, string> = { STRING: '字符串', NUMBER: '数值', DATE: '日期', BOOLEAN: '布尔', REFERENCE: '引用' }
const fieldRequest = (f: FieldSpec) => ({
  fieldKey: f.key, displayName: f.label, fieldType: f.type, required: !!f.required,
  maxLength: f.type === 'STRING' ? f.maxLength ?? null : null, refObject: null, refField: null,
})
interface FieldView { fieldKey: string; fieldType: string; required: boolean; maxLength: number | null }
const fieldSignature = (f: FieldView) => [f.fieldKey, f.fieldType, f.required, f.maxLength]
/** 本用例的字段集（键/类型/必填/列宽，按填写顺序）——新建断言与发布前核对共用 */
const EXPECTED_FIELDS = FIELDS.map((f) => [f.key, f.type, !!f.required, f.type === 'STRING' ? f.maxLength ?? null : null])

interface ObjectSummary { id: number; objectKey: string; displayName: string; tableName: string; status: string; version: number; fieldCount: number }
interface MetaPage<T> { items: T[]; total: number; page: number; pageSize: number }
interface RecordView {
  id: number; name?: string | null; price?: number | string; installed_at?: string | null; is_critical?: number | null
}

test('骨架10：低代码建模——建对象 → DDL 预览 → 发布 → 动态数据新建/编辑/过滤/排序/软删除', async ({ page }) => {
  const sfx = runSuffix()
  await login(page)
  const headers = await authHeaders(page)

  /** 对象列表没有关键字过滤（按 id 倒序）：逐页翻到底再找，固定对象排在哪一页都能找到 */
  const findObject = async (): Promise<ObjectSummary | undefined> => {
    for (let pageNo = 1; ; pageNo++) {
      const data = await apiData(page, 'GET', `/api/v1/meta/objects?page=${pageNo}&pageSize=100`, '对象列表', headers) as MetaPage<ObjectSummary>
      const hit = data.items.find((o) => o.objectKey === OBJECT_KEY)
      if (hit) return hit
      if (data.items.length === 0 || pageNo * data.pageSize >= data.total) return undefined
    }
  }
  const recordsPath = `/api/v1/objects/${OBJECT_KEY}/records`
  const listRecords = async (query = '') =>
    (await apiData(page, 'GET', `${recordsPath}?page=1&pageSize=50${query}`, '动态记录列表', headers)).items as RecordView[]
  const createdRecordIds: number[] = []   // 失败路径兜底清理用（见 finally）

  try {
    let summary = await findObject()
    // 精确匹配首列（hasText 是子串匹配，e2e_device_x 之类的键也会命中）
    const objectRow = page.locator('.ant-table-tbody > tr.ant-table-row')
      .filter({ has: page.locator('td:first-child', { hasText: new RegExp(`^${OBJECT_KEY}$`) }) })
    const gotoObjects = async () => {
      const listed = page.waitForResponse((r) => r.url().includes('/api/v1/meta/objects?') && r.request().method() === 'GET')
      await page.goto('/meta/objects')
      await listed
    }
    /** 页面没有搜索、没有服务端翻页：固定对象随新对象增加逐页下沉，翻到它所在的那一页 */
    const locateObjectRow = async () => {
      for (let pageNo = 1; pageNo <= Math.ceil(PAGE_LISTED_MAX / PAGE_SIZE); pageNo++) {
        if (await objectRow.isVisible()) return
        const next = page.locator('.ant-table-pagination .ant-pagination-next')
        if (!(await next.isVisible()) || (await next.getAttribute('aria-disabled')) === 'true') break
        await next.click()
        await expect(page.locator('.ant-table-pagination .ant-pagination-item-active')).toHaveText(String(pageNo + 1))
      }
      // 翻遍仍未出现：对象已跌出页面加载范围。此刻还没做任何不可逆操作，带着处置指引明确失败
      await expect(objectRow, `固定对象 ${OBJECT_KEY} 不在对象建模页已加载的最新 ${PAGE_LISTED_MAX} 条之内（页面无搜索、无服务端翻页）——本地库对象过多，请清理或改用全新库`).toBeVisible()
    }

    // ── 阶段 A：建对象（界面）——字段定义（类型/必填/列宽）按行填写，保存为草稿
    if (!summary) {
      await gotoObjects()
      await page.getByRole('button', { name: '新建对象' }).click()
      const drawer = page.locator('.ant-drawer-content')
      await expect(drawer).toBeVisible()
      await drawer.getByLabel('对象 Key（API 路径段与表名后缀）').fill(OBJECT_KEY)
      await drawer.getByLabel('显示名', { exact: true }).fill(OBJECT_NAME)
      for (let i = 1; i < FIELDS.length; i++) await drawer.getByRole('button', { name: '添加字段' }).click()
      const fieldRows = drawer.locator('.ant-table-tbody > tr.ant-table-row')
      await expect(fieldRows).toHaveCount(FIELDS.length)
      for (const [i, f] of FIELDS.entries()) {
        const row = fieldRows.nth(i)
        await row.getByPlaceholder('snake_case').fill(f.key)
        await row.locator('td').nth(1).locator('input').fill(f.label)
        if (f.type !== 'STRING') await pickOption(page, row.locator('td').nth(2).locator('.ant-select'), TYPE_LABEL[f.type])
        if (f.required) await row.locator('.ant-switch').click()
        if (f.maxLength) await row.locator('td').nth(4).locator('input').fill(String(f.maxLength))
      }
      await expect(drawer.getByText(/字段定义（4 个）/)).toBeVisible()

      const createResp = page.waitForResponse((r) => r.url().endsWith('/api/v1/meta/objects') && r.request().method() === 'POST')
      await drawer.getByRole('button', { name: '保存草稿' }).click()
      const createRaw = await createResp
      expect(createRaw.request().postDataJSON(), '字段定义请求体（列宽只随 STRING 提交）').toEqual({
        objectKey: OBJECT_KEY, displayName: OBJECT_NAME, fields: FIELDS.map(fieldRequest),
      })
      const created = await okData(createRaw, '对象创建') as { id: number; tableName: string; status: string; fields: FieldView[] }
      expect(created).toMatchObject({ objectKey: OBJECT_KEY, displayName: OBJECT_NAME, tableName: TABLE_NAME, status: 'DRAFT' })
      expect(created.fields.map(fieldSignature), '字段按填写顺序落库').toEqual(EXPECTED_FIELDS)
      await expect(drawer).toBeHidden()
      await expect(page.locator('.ant-message-notice', { hasText: '对象已创建（草稿）' }).last()).toBeVisible()
      summary = { id: created.id, objectKey: OBJECT_KEY, displayName: OBJECT_NAME, tableName: TABLE_NAME, status: 'DRAFT', version: 0, fieldCount: FIELDS.length }
      await gotoObjects()
    } else {
      await gotoObjects()
    }
    const objectId = summary.id
    await locateObjectRow()

    if (summary.status === 'DRAFT') {
      // 续跑接手的可能是本地库里字段集不同的旧草稿（手工改过/旧版用例留下）。发布不可逆——真实建表、建权限点、
      // 注册菜单，且没有下线入口；下面的 DDL 预览只断言「包含预期列」，多出来的列发现不了，所以发布前核对字段集完全一致
      const draft = await apiData(page, 'GET', `/api/v1/meta/objects/${objectId}`, '待发布草稿详情', headers) as { objectKey: string; displayName: string; tableName: string; fields: FieldView[] }
      expect(draft, '待发布的固定对象草稿').toMatchObject({ objectKey: OBJECT_KEY, displayName: OBJECT_NAME, tableName: TABLE_NAME })
      expect(draft.fields.map(fieldSignature), `本地已有草稿 ${OBJECT_KEY} 的字段集与本用例不一致——已在不可逆的发布之前中止；请在对象建模页把它改回用例字段，或改用全新库`).toEqual(EXPECTED_FIELDS)
    }

    // ── 阶段 B：DDL 预览——页面展示的就是后端生成的建表语句（真实发布时执行的同一段）
    const ddlResp = page.waitForResponse((r) => r.url().endsWith(`/api/v1/meta/objects/${objectId}/ddl`))
    await objectRow.getByRole('button', { name: 'DDL' }).click()
    const ddl = await okData(await ddlResp, 'DDL 预览') as { tableName: string; ddl: string }
    expect(ddl.tableName).toBe(TABLE_NAME)
    expect(ddl.ddl).toContain(`CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (`)
    expect(ddl.ddl).toMatch(/\bname VARCHAR\(64\) NOT NULL/)
    expect(ddl.ddl).toMatch(/\bprice NUMERIC\(18,4\)/)
    expect(ddl.ddl).toMatch(/\binstalled_at TIMESTAMP/)
    expect(ddl.ddl).toMatch(/\bis_critical SMALLINT/)
    expect(ddl.ddl).toMatch(/\btenant_id BIGINT NOT NULL DEFAULT 0/)   // 标准列自动追加
    const ddlModal = page.locator('.ant-modal:visible', { hasText: 'DDL 预览' })
    await expect(ddlModal.locator('pre')).toHaveText(ddl.ddl)
    await ddlModal.locator('.ant-modal-close').click()
    await expect(ddlModal).toBeHidden()

    // ── 阶段 C：发布（界面）——真实建表 + 权限点 + 模块注册；发布后模型只读
    if (summary.status === 'DRAFT') {
      await objectRow.getByRole('button', { name: '发布' }).click()
      const pop = page.locator('.ant-popconfirm:visible')
      await expect(pop).toContainText('发布该对象？')
      const publishResp = page.waitForResponse((r) => r.url().endsWith(`/api/v1/meta/objects/${objectId}/publish`) && r.request().method() === 'POST')
      await pop.getByRole('button', { name: /^确\s*定$/ }).click()
      const published = await okData(await publishResp, '对象发布') as { objectKey: string; tableName: string; status: string; version: number }
      expect(published).toMatchObject({ objectKey: OBJECT_KEY, tableName: TABLE_NAME, status: 'PUBLISHED' })
      expect(published.version).toBe(1)
      await expect(page.locator('.ant-message-notice', { hasText: `已发布 ${TABLE_NAME}（版本 v1）：CRUD API 与权限点已就绪` }).last())
        .toBeVisible()
      await expect(objectRow.locator('.ant-tag', { hasText: '已发布' })).toBeVisible()
      // 已发布对象不可再改：编辑/发布入口消失，仅剩 DDL
      await expect(objectRow.getByRole('button', { name: '编辑' })).toHaveCount(0)
      await expect(objectRow.getByRole('button', { name: '发布' })).toHaveCount(0)
    } else {
      await expect(objectRow.locator('.ant-tag', { hasText: '已发布' })).toBeVisible()
    }
    // 提示里的「版本」取发布响应（快照版本）；列表/数据页显示的是对象版本（发布后 +1，见 F2 设计 §5）
    summary = (await findObject())!
    expect(summary.status).toBe('PUBLISHED')

    // ── 阶段 D：动态数据（界面）——表格列与表单控件按元数据生成
    // 上次运行若在收尾前失败会留下可见记录：先清场，本轮断言才能按「空表起步」锚定
    for (const stale of await listRecords()) {
      await apiData(page, 'DELETE', `${recordsPath}/${stale.id}`, '清场上次残留记录', headers)
    }
    const listed = page.waitForResponse((r) => r.url().includes('/api/v1/meta/objects?') && r.request().method() === 'GET')
    await page.goto(`/meta/data?object=${OBJECT_KEY}`)
    await listed
    await expect(page.locator('.ant-card', { hasText: '动态对象数据' })).toContainText(
      `${OBJECT_NAME} → 物理表 ${TABLE_NAME}（v${summary.version}，${FIELDS.length} 个字段）`)
    await expect(page.locator('.ant-select-selection-item', { hasText: `${OBJECT_NAME}（${OBJECT_KEY}）` })).toBeVisible()   // 深链预选

    const bodyRows = page.locator('.ant-card .ant-table-tbody > tr.ant-table-row')
    const name1 = `空压机-${sfx}`
    const name1Edited = `空压机改-${sfx}`
    const name2 = `车床-${sfx}`

    const createRecord = async (values: { name: string; price: string; installedAt?: string; critical?: boolean }) => {
      await page.getByRole('button', { name: '新建记录' }).click()
      const modal = page.locator('.ant-modal:visible', { hasText: '新建记录' })
      await expect(modal).toBeVisible()
      await modal.getByLabel('名称（name）').fill(values.name)
      await modal.getByLabel('价格（price）').fill(values.price)
      if (values.installedAt) {
        await modal.getByLabel('安装日期（installed_at）').fill(values.installedAt)
        await modal.getByLabel('安装日期（installed_at）').press('Enter')
      }
      if (values.critical) await modal.getByRole('switch').click()
      const resp = page.waitForResponse((r) => r.url().endsWith(recordsPath) && r.request().method() === 'POST')
      await modal.getByRole('button', { name: /^确\s*定$/ }).click()
      const raw = await resp
      const record = await okData(raw, '新建记录') as RecordView
      createdRecordIds.push(record.id)
      return { record, sent: raw.request().postDataJSON() as Record<string, unknown> }
    }

    const rec1 = await createRecord({ name: name1, price: '125000.5', installedAt: '2026-01-15 08:30:00', critical: true })
    expect(rec1.sent, '控件值 → 记录字段（布尔转 1/0，日期转 ISO 本地时间）')
      .toEqual({ name: name1, price: 125000.5, installed_at: '2026-01-15T08:30:00', is_critical: 1 })
    // 响应即落库记录：日期本地时间往返不偏移、布尔落 1/0、数值 NUMERIC(18,4) 原值
    expect(rec1.record).toMatchObject({ name: name1, price: 125000.5, installed_at: '2026-01-15T08:30:00', is_critical: 1 })
    await expect(page.locator('.ant-message-notice', { hasText: '已创建' }).last()).toBeVisible()
    const row1 = bodyRows.filter({ hasText: name1 })
    // 列表渲染：数值原样、日期按本地时间显示、布尔显示是/否
    await expect(row1.locator('td')).toHaveText([String(rec1.record.id), name1, '125000.5', '2026-01-15 08:30:00', '是', /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/, /编\s*辑\s*删\s*除/])

    const rec2 = await createRecord({ name: name2, price: '98000' })
    expect(rec2.sent).toEqual({ name: name2, price: 98000 })   // 未填的字段不出现在请求体里
    expect(rec2.record).toMatchObject({ name: name2, price: 98000, installed_at: null, is_critical: null })
    const row2 = bodyRows.filter({ hasText: name2 })
    await expect(row2.locator('td')).toHaveText([String(rec2.record.id), name2, '98000', '-', '-', /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/, /编\s*辑\s*删\s*除/])

    // 编辑：弹窗回填该记录的值，保存走 PATCH
    await row1.getByRole('button', { name: /编\s*辑$/ }).click()
    const editModal = page.locator('.ant-modal:visible', { hasText: `编辑记录 #${rec1.record.id}` })
    await expect(editModal.getByLabel('名称（name）')).toHaveValue(name1)
    await expect(editModal.getByLabel('价格（price）')).toHaveValue('125000.5')
    await expect(editModal.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
    await editModal.getByLabel('名称（name）').fill(name1Edited)
    const patchResp = page.waitForResponse((r) => r.url().endsWith(`${recordsPath}/${rec1.record.id}`) && r.request().method() === 'PATCH')
    await editModal.getByRole('button', { name: /^确\s*定$/ }).click()
    const patchRaw = await patchResp
    expect(patchRaw.request().postDataJSON()).toEqual({ name: name1Edited, price: 125000.5, installed_at: '2026-01-15T08:30:00', is_critical: 1 })
    await okData(patchRaw, '更新记录')
    await expect(editModal).toBeHidden()
    await expect(page.locator('.ant-message-notice', { hasText: '已更新' }).last()).toBeVisible()
    await expect(bodyRows.filter({ hasText: name1Edited })).toHaveCount(1)
    await expect(bodyRows.filter({ hasText: name2 })).toHaveCount(1)

    // 过滤：字段 → 操作符 → 值，拼成 filter=field:op:value 查询参数
    await pickOption(page, page.locator('.ant-select', { hasText: '过滤字段' }), '名称')
    await page.getByPlaceholder('值（in 用逗号分隔）').fill(name2)
    const filteredResp = page.waitForResponse((r) => r.url().includes(recordsPath) && decodeURIComponent(r.url()).includes(`filter=name:eq:${name2}`))
    await page.getByRole('button', { name: '过滤' }).click()
    await filteredResp
    await expect(bodyRows).toHaveCount(1)
    await expect(bodyRows.filter({ hasText: name2 })).toHaveCount(1)
    await expect(page.locator('.ant-tag', { hasText: `name:eq:${name2}` })).toBeVisible()
    await page.locator('.ant-tag', { hasText: `name:eq:${name2}` }).locator('.ant-tag-close-icon').click()
    await expect(bodyRows).toHaveCount(2)

    // 排序：点「价格」表头升序（便宜的在前），再点降序
    const sortedAsc = page.waitForResponse((r) => r.url().includes(recordsPath) && /[?&]sort=price(&|$)/.test(r.url()))
    await page.getByRole('columnheader', { name: '价格' }).click()
    await sortedAsc
    await expect(bodyRows.first()).toContainText(name2)
    const sortedDesc = page.waitForResponse((r) => r.url().includes(recordsPath) && /[?&]sort=-price(&|$)/.test(r.url()))
    await page.getByRole('columnheader', { name: '价格' }).click()
    await sortedDesc
    await expect(bodyRows.first()).toContainText(name1Edited)

    // 软删除（界面）：行从列表消失，按 id 读取应 404
    const deleteResp = page.waitForResponse((r) => r.url().endsWith(`${recordsPath}/${rec2.record.id}`) && r.request().method() === 'DELETE')
    await row2.getByRole('button', { name: /删\s*除$/ }).click()
    await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
    await okData(await deleteResp, '删除记录')
    await expect(page.locator('.ant-message-notice', { hasText: '已删除' }).last()).toBeVisible()
    await expect(bodyRows.filter({ hasText: name2 })).toHaveCount(0)

    // 接口交叉核对：列表只剩改名的记录 1；记录 2 按 id 读不到
    const visible = await listRecords()
    expect(visible.map((r) => r.id)).toEqual([rec1.record.id])
    expect(visible[0]).toMatchObject({ name: name1Edited, price: 125000.5, is_critical: 1 })
    const gone = await page.request.get(`${recordsPath}/${rec2.record.id}`, { headers })
    expect(gone.status(), '软删记录按 id 读取应 404').toBe(404)
    expect((await gone.json()).code).toBe(4012)
  } finally {
    // 失败路径兜底：本轮建的记录软删，固定对象的表不留可见行（成功路径只剩记录 1）
    for (const id of createdRecordIds) {
      await page.request.delete(`${recordsPath}/${id}`, { headers, timeout: 5000 }).catch(() => null)
    }
  }
})
