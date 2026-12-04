import { expect, test } from '@playwright/test'
import { apiData, authHeaders, login, okData, pickOption, runSuffix, searchAndPick } from './helpers'

/**
 * BOM e2e（v1.47 扩面，#144 模式复制）：骨架9「BOM 行管理」——
 * 加行 → 重复子件被拒 → 替代组（多行同时展开）→ 发布态只读 → 升版深拷贝 → 版本对比。
 *
 * 页面现状：BOM 页是「按 ID 查询」页，没有新建 BOM / 提交发布 / 版本对比的界面（只有加行、替代组、
 * 升版、删行有 UI）。所以 BOM 头的创建、发布流转与 compare 走 API（带登录令牌直调），界面覆盖它
 * 真正有的操作；每一步界面操作同时断言请求体/响应体与页面渲染——钉住「页面显示 = 后端真实状态」。
 *
 * 前置数据经 API 造：被 BOM 引用的物料必须已发布（决策 D7）；物料的提交/发布是轻量流转，不走变更单。
 *
 * 本路径首跑即在 v1.46 构建上翻红出三处缺陷——多行同时展开时在 A 行面板加的替代件被写进 B 行
 * （全部展开行与编辑弹窗共用一个表单实例）/ 行变更后「BOM 展开」树停在旧结构 / 升版后 BOM ID 输入框
 * 仍显示旧 id——各断言即其回归钉子。
 */

interface PartView { id: number; partNumber: string; name: string; lifecycleState: string }
interface SubstituteView { id: number; substitutePartId: number; partNumber: string; priority: number; qtyCoefficient: number }
interface LineView {
  id: number; position: number; childPartId: number; childPartNumber: string; quantity: number | string
  refDes: string | null; usageType: string; validityStatus: string; substitutes: SubstituteView[]
}
interface BomView { id: number; bomNumber: string; parentPartId: number; bomType: string; version: string; lifecycleState: string }
interface DiffEntry { type: string; position: number; childPartNumber: string }
interface DiffView { bomIdA: number; bomIdB: number; added: DiffEntry[]; removed: DiffEntry[]; changed: DiffEntry[] }
interface CategoryNode { id: number; categoryCode: string; children?: CategoryNode[] }

/** E2E 分类按 code 查（id 随环境而异：CI 全新库与本地库不同）；CI Seed 步骤/本地均已插入。 */
function findCategory(nodes: CategoryNode[], code: string): CategoryNode {
  for (const n of nodes) {
    if (n.categoryCode === code) return n
    const hit = findCategory(n.children ?? [], code)
    if (hit) return hit
  }
  throw new Error(`物料分类 ${code} 不存在（e2e 前置种子缺失）`)
}

test('骨架9：BOM 行管理——加行 → 重复子件被拒 → 替代组 → 发布态只读 → 升版深拷贝 → 版本对比', async ({ page }) => {
  const sfx = runSuffix()
  await login(page)
  const headers = await authHeaders(page)

  // ── 前置数据（API）：父件 + 两个子件 + 一个替代件，全部发布到可被引用的状态
  const categoryTree = await apiData(page, 'GET', '/api/v1/part-categories/tree', '物料分类树', headers) as CategoryNode[]
  const e2eCategory = findCategory(categoryTree, 'E2E-CAT').id
  const releasedPart = async (label: string): Promise<PartView> => {
    const created = await apiData(page, 'POST', '/api/v1/parts', `物料创建 ${label}`, headers,
      { name: `E2E${label}${sfx}`, type: 'MADE', categoryId: e2eCategory, unit: '个' }) as PartView
    expect(created.lifecycleState, '新建物料应为草稿').toBe('DRAFT')
    expect(created.partNumber, '编号引擎取号 P+yyyyMMdd+5 位流水').toMatch(/^P\d{13}$/)
    await apiData(page, 'POST', `/api/v1/parts/${created.id}/submit`, `物料提交 ${label}`, headers)
    const released = await apiData(page, 'POST', `/api/v1/parts/${created.id}/approve`, `物料发布 ${label}`, headers) as PartView
    expect(released.lifecycleState, '发布后物料应可被 BOM 引用').toBe('RELEASED')
    return released
  }
  const [parent, childA, childB, subPart] = await Promise.all(['父件', '子件A', '子件B', '替代件'].map(releasedPart))

  // ── BOM 头经 API 创建（页面无新建入口）：编号引擎 B+yyyyMMdd+4 位流水、版本 A/1、草稿
  const bom = await apiData(page, 'POST', '/api/v1/boms', 'BOM 创建', headers, { parentPartId: parent.id }) as BomView
  expect(bom.bomNumber).toMatch(/^B\d{12}$/)
  expect(bom).toMatchObject({ parentPartId: parent.id, bomType: 'EBOM', version: 'A/1', lifecycleState: 'DRAFT' })

  await page.goto('/bom')
  const bomCard = page.locator('.ant-card', { hasText: 'BOM 行管理' })
  const treeCard = page.locator('.ant-card', { hasText: 'BOM 展开' })
  const treeNodes = treeCard.locator('.ant-tree-node-content-wrapper')
  const idInput = page.getByPlaceholder('BOM ID')
  // 主表行：逐级子选择器限定（行展开区里嵌着替代件子表，它的行同样是 tr.ant-table-row）；
  // 收起后的展开行仍留在 DOM 里（隐藏），面板一律数「可见的」
  const mainTable = bomCard.locator('.ant-table').first()
  const bodyRows = mainTable.locator(':scope > .ant-table-container > .ant-table-content > table > tbody > tr.ant-table-row')
  const panels = bomCard.locator('tr.ant-table-expanded-row:visible')
  const bomLines = async (id: number) =>
    (await apiData(page, 'GET', `/api/v1/boms/${id}/lines`, 'BOM 行清单', headers)) as LineView[]
  const subsOf = (lines: LineView[]) => lines.map((l) => [l.position, l.substitutes.map((s) => s.partNumber)])

  /** 查询并等三路数据（头/行/展开树）全部落定——页面是 allSettled 并发拉取 */
  const query = async (id: number) => {
    const settled = Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/api/v1/boms/${id}`) && r.request().method() === 'GET'),
      page.waitForResponse((r) => r.url().endsWith(`/api/v1/boms/${id}/lines`)),
      page.waitForResponse((r) => r.url().includes(`/api/v1/boms/expand?bomId=${id}`)),
    ])
    await bomCard.getByRole('button', { name: /查\s*询$/ }).click()
    await settled
  }

  await idInput.fill(String(bom.id))
  await query(bom.id)
  await expect(bomCard.getByText(bom.bomNumber)).toBeVisible()
  await expect(bomCard.getByText('A/1', { exact: true })).toBeVisible()
  await expect(bomCard.locator('.ant-tag', { hasText: '草稿' })).toBeVisible()
  await expect(treeNodes.filter({ hasText: `${parent.partNumber} — ${parent.name} ×1` })).toBeVisible()   // 展开树根 = 父件

  // ── 加行（界面）：请求体原样进后端；响应是落库的行记录（行号由后端分配）
  const addLine = async (part: PartView, quantity: string, opts: { usage?: string; refDes?: string } = {}) => {
    await bomCard.getByRole('button', { name: '添加行' }).click()
    const modal = page.locator('.ant-modal:visible', { hasText: '添加 BOM 行' })
    await expect(modal).toBeVisible()
    await searchAndPick(page, modal.locator('.ant-select', { hasText: '搜索已发布物料' }), part.name, '/api/v1/parts?')
    await modal.getByLabel('数量', { exact: true }).fill(quantity)
    if (opts.refDes) await modal.getByPlaceholder('如 R1,R2,R3').fill(opts.refDes)
    if (opts.usage) await pickOption(page, modal.locator('.ant-select', { hasText: '正常' }), opts.usage)
    const resp = page.waitForResponse(
      (r) => r.url().endsWith(`/api/v1/boms/${bom.id}/lines`) && r.request().method() === 'POST')
    await modal.getByRole('button', { name: /^添\s*加$/ }).click()
    const r = await resp
    const data = await okData(r, `添加 BOM 行 ${part.name}`) as LineView
    await expect(modal).toBeHidden()
    return { data, sent: r.request().postDataJSON() as Record<string, unknown> }
  }

  const lineA = await addLine(childA, '2', { refDes: 'R1,R2' })
  expect(lineA.sent).toEqual({ childPartId: childA.id, quantity: 2, refDes: 'R1,R2', usageType: 'NORMAL' })
  expect(lineA.data).toMatchObject({ position: 1, childPartId: childA.id, usageType: 'NORMAL', refDes: 'R1,R2' })
  expect(Number(lineA.data.quantity)).toBe(2)
  await expect(page.locator('.ant-message-notice', { hasText: '行已添加' }).last()).toBeVisible()
  const rowA = bodyRows.filter({ hasText: childA.partNumber })
  // 行首是 antd 的展开图标单元格；两字按钮渲染成「删 除」
  await expect(rowA.locator('td')).toHaveText(['', '1', childA.partNumber, childA.name, '2', 'R1,R2', /— ~ —.*有效/, '正常', '-', '删 除'])

  const lineB = await addLine(childB, '1.5', { usage: '选配' })
  expect(lineB.sent).toEqual({ childPartId: childB.id, quantity: 1.5, refDes: undefined, usageType: 'OPTIONAL' })
  expect(lineB.data.position).toBe(2)
  const rowB = bodyRows.filter({ hasText: childB.partNumber })
  await expect(rowB.locator('td')).toHaveText(['', '2', childB.partNumber, childB.name, '1.5', '-', /— ~ —.*有效/, '选配', '-', '删 除'])
  // 行清单接口的完整视图（件号/有效期状态由后端加工）
  expect((await bomLines(bom.id)).map((l) => [l.position, l.childPartNumber, l.usageType, l.validityStatus, l.substitutes.length]))
    .toEqual([[1, childA.partNumber, 'NORMAL', 'VALID', 0], [2, childB.partNumber, 'OPTIONAL', 'VALID', 0]])
  // 行变更后「BOM 展开」与行清单同步：同页两块展示是同一个 BOM 的同一状态
  await expect(treeNodes.filter({ hasText: `${childA.partNumber} — ${childA.name} ×2` })).toBeVisible()
  await expect(treeNodes.filter({ hasText: `${childB.partNumber} — ${childB.name} ×1.5` })).toBeVisible()

  // ── 重复子件：后端拒绝（1000），界面必须把拒绝原因呈现给用户且弹窗保持打开
  await bomCard.getByRole('button', { name: '添加行' }).click()
  const dupModal = page.locator('.ant-modal:visible', { hasText: '添加 BOM 行' })
  await searchAndPick(page, dupModal.locator('.ant-select', { hasText: '搜索已发布物料' }), childA.name, '/api/v1/parts?')
  await dupModal.getByLabel('数量', { exact: true }).fill('3')
  const dupResp = page.waitForResponse(
    (r) => r.url().endsWith(`/api/v1/boms/${bom.id}/lines`) && r.request().method() === 'POST')
  await dupModal.getByRole('button', { name: /^添\s*加$/ }).click()
  const dup = await (await dupResp).json()
  expect(dup.code, '重复子件应被后端拒绝').toBe(1000)
  expect(dup.message).toContain('该子件已存在于 BOM 中')
  await expect(page.locator('.ant-message-notice', { hasText: '该子件已存在于 BOM 中' }).last()).toBeVisible()
  await expect(dupModal, '后端拒绝时弹窗应保持打开供用户改正').toBeVisible()
  await dupModal.getByRole('button', { name: /^取\s*消$/ }).click()
  await expect(dupModal).toBeHidden()
  expect((await bomLines(bom.id)).map((l) => l.position), '被拒的行不得落库').toEqual([1, 2])

  // ── 替代组（界面）：两行同时展开，各面板的表单互不相干——在 A 行面板里加的替代件必须落在 A 行
  await rowA.locator('.ant-table-row-expand-icon').click()
  const panelA = panels.nth(0)
  await expect(panelA).toContainText('替代组（0）')
  await rowB.locator('.ant-table-row-expand-icon').click()
  const panelB = panels.nth(1)
  await expect(panelB).toContainText('替代组（0）')
  await searchAndPick(page, panelA.locator('.ant-select', { hasText: '选择替代件（已发布）' }), subPart.name, '/api/v1/parts?')
  await panelA.getByPlaceholder('优先级（空=组尾）').fill('1')
  await panelA.getByPlaceholder('系数（默认1）').fill('1.5')
  // 在 A 面板填过的值不得串到 B 面板
  await expect(panelB.locator('.ant-select-selection-placeholder')).toHaveText('选择替代件（已发布）')
  await expect(panelB.getByPlaceholder('优先级（空=组尾）')).toHaveValue('')
  const subResp = page.waitForResponse((r) =>
    r.url().endsWith(`/api/v1/boms/${bom.id}/lines/${lineA.data.id}/substitutes`) && r.request().method() === 'POST')
  await panelA.getByRole('button', { name: '添加替代件' }).click()
  const subRaw = await subResp
  expect(subRaw.request().postDataJSON()).toEqual({ substitutePartId: subPart.id, priority: 1, qtyCoefficient: 1.5 })
  await okData(subRaw, '添加替代件')
  await expect(page.locator('.ant-message-notice', { hasText: '替代件已添加' }).last()).toBeVisible()
  await expect(panelA).toContainText('替代组（1）')
  await expect(panelB).toContainText('替代组（0）')
  const subRow = panelA.locator('.ant-table-tbody > tr.ant-table-row', { hasText: subPart.partNumber })
  await expect(subRow.locator('td')).toHaveText(['1', subPart.partNumber, subPart.name, '1.5', /编\s*辑\s*删\s*除/])
  await expect(rowA.locator('td').nth(8)).toHaveText('1 个')
  expect(subsOf(await bomLines(bom.id)), '替代件归属').toEqual([[1, [subPart.partNumber]], [2, []]])
  await expect(treeNodes.filter({ hasText: `替代#1${subPart.partNumber} — ${subPart.name} ×系数1.5` })).toBeVisible()

  // 编辑替代件：弹窗回填该替代件的值；B 面板开着也不得被串写
  await subRow.getByRole('button', { name: /编\s*辑$/ }).click()
  const editModal = page.locator('.ant-modal:visible', { hasText: `编辑替代件：${subPart.partNumber}` })
  await expect(editModal.getByLabel('优先级（小者优先）')).toHaveValue('1')
  await expect(editModal.getByLabel('替代系数')).toHaveValue('1.5')
  await expect(panelB.getByPlaceholder('优先级（空=组尾）')).toHaveValue('')
  await editModal.getByLabel('优先级（小者优先）').fill('2')
  const putResp = page.waitForResponse((r) =>
    r.url().includes(`/api/v1/boms/${bom.id}/lines/${lineA.data.id}/substitutes/`) && r.request().method() === 'PUT')
  await editModal.getByRole('button', { name: /^保\s*存$/ }).click()
  const putRaw = await putResp
  expect(putRaw.request().postDataJSON()).toEqual({ priority: 2, qtyCoefficient: 1.5 })
  await okData(putRaw, '更新替代件')
  await expect(editModal).toBeHidden()
  await expect(subRow.locator('td').nth(0)).toHaveText('2')
  await expect(treeNodes.filter({ hasText: `替代#2${subPart.partNumber} — ${subPart.name} ×系数1.5` })).toBeVisible()
  // 收起 B 行，避免后续步骤的面板歧义
  await rowB.locator('.ant-table-row-expand-icon').click()
  await expect(panels).toHaveCount(1)

  // ── 发布（页面无提交/发布入口，经 API 轻量流转）：草稿 → 评审中 → 已发布
  expect((await apiData(page, 'POST', `/api/v1/boms/${bom.id}/submit`, 'BOM 提交评审', headers)).lifecycleState).toBe('REVIEWING')
  expect((await apiData(page, 'POST', `/api/v1/boms/${bom.id}/approve`, 'BOM 发布', headers)).lifecycleState).toBe('RELEASED')
  await query(bom.id)
  await expect(bomCard.locator('.ant-tag', { hasText: '已发布' })).toBeVisible()
  // 发布版只读：无「添加行」、行内无删除；替代组的调整走变更中心入口
  await expect(bomCard.getByRole('button', { name: '添加行' })).toHaveCount(0)
  await expect(bodyRows.getByRole('button', { name: /^删\s*除$/ })).toHaveCount(0)
  await expect(bomCard.getByRole('button', { name: '发起替代变更' })).toBeVisible()
  await expect(bomCard.getByRole('button', { name: /升\s*版$/ })).toBeVisible()
  const v1Lines = await bomLines(bom.id)

  // ── 升版（界面）：深拷贝行与替代组成新草稿 A/2，页面整体切到新 BOM
  await bomCard.getByRole('button', { name: /升\s*版$/ }).click()
  const pop = page.locator('.ant-popconfirm:visible')
  await expect(pop).toContainText('升版将生成 A/2 新草稿（深拷贝行与替代组），确认？')
  const reviseResp = page.waitForResponse(
    (r) => r.url().endsWith(`/api/v1/boms/${bom.id}/revise`) && r.request().method() === 'POST')
  await pop.getByRole('button', { name: /^确\s*定$/ }).click()
  const v2 = await okData(await reviseResp, 'BOM 升版') as BomView
  expect(v2).toMatchObject({ parentPartId: parent.id, bomType: 'EBOM', version: 'A/2', lifecycleState: 'DRAFT' })
  expect(v2.id, '升版生成新 BOM').not.toBe(bom.id)
  expect(v2.bomNumber).toMatch(/^B\d{12}$/)
  await expect(page.locator('.ant-message-notice', { hasText: '已升版 A/1 → A/2，新版为草稿' }).last()).toBeVisible()
  await expect(bomCard.getByText(v2.bomNumber)).toBeVisible()
  await expect(bomCard.getByText('A/2', { exact: true })).toBeVisible()
  await expect(bomCard.locator('.ant-tag', { hasText: '草稿' })).toBeVisible()
  await expect(bodyRows).toHaveCount(2)
  await expect(rowA.locator('td').nth(8)).toHaveText('1 个')
  // 升版后页面四处是同一个 BOM：输入框显示新 id（此前非受控，仍显示旧 id，再点查询会跳回旧版本）
  await expect(idInput).toHaveValue(String(v2.id))

  const v2Lines = await bomLines(v2.id)
  expect(v2Lines.map((l) => [l.position, l.childPartNumber, Number(l.quantity), l.substitutes.length]),
    '升版深拷贝行与替代组').toEqual([[1, childA.partNumber, 2, 1], [2, childB.partNumber, 1.5, 0]])
  expect(v2Lines.every((l) => !v1Lines.some((x) => x.id === l.id)), '升版的行是新插入的记录（深拷贝而非共用）').toBe(true)
  expect(Number(v2Lines[0].substitutes[0].priority), '替代组随行深拷贝（含刚编辑的优先级）').toBe(2)
  const same = await apiData(page, 'GET', `/api/v1/boms/compare?a=${bom.id}&b=${v2.id}`, '版本对比（刚升版应无差异）', headers) as DiffView
  expect(same).toMatchObject({ bomIdA: bom.id, bomIdB: v2.id, added: [], removed: [], changed: [] })

  // ── 新版删行（界面）→ 展开树随之下掉该行；版本对比（API）报出 removed
  const delResp = page.waitForResponse(
    (r) => r.url().includes(`/api/v1/boms/${v2.id}/lines/`) && r.request().method() === 'DELETE')
  await rowB.getByRole('button', { name: /^删\s*除$/ }).click()
  await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
  await okData(await delResp, '删除 BOM 行')
  await expect(page.locator('.ant-message-notice', { hasText: '行已删除' }).last()).toBeVisible()
  await expect(bodyRows).toHaveCount(1)
  await expect(treeNodes.filter({ hasText: childB.partNumber }), '删行后展开树不得再出现该子件').toHaveCount(0)
  await expect(treeNodes.filter({ hasText: `${childA.partNumber} — ${childA.name} ×2` })).toBeVisible()
  const diff = await apiData(page, 'GET', `/api/v1/boms/compare?a=${bom.id}&b=${v2.id}`, '版本对比', headers) as DiffView
  expect(diff).toMatchObject({ bomIdA: bom.id, bomIdB: v2.id, added: [], changed: [] })
  expect(diff.removed.map((x) => [x.type, x.childPartNumber])).toEqual([['REMOVED', childB.partNumber]])
})
