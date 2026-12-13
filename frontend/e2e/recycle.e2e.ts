import { expect, test, type Page } from '@playwright/test'
import { apiData, authHeaders, login, okData, pageToRow, runSuffix } from './helpers'

/**
 * 回收站 e2e（#144 模式复制）：骨架4 只走了「图纸删除 → 恢复」一条往返；通用回收站页「七域 Tab + 计数 + 分页 +
 * 恢复 / 彻底删除（二次确认）+ 刷新」这条面没有自动化覆盖。
 *
 * 数据约定：七个域里前端只有图纸有删除入口，其余域的回收行只能经接口造——本路径用接口在各域建一条并软删
 * （BOM 的父件须先发布：固定名称、按状态复用，不逐轮多留一个已发布物料；变更单创建即审批在途、在途不可删，
 * 须先驳回并打开详情触发终态回流），页面只驱动回收站本身。
 * 名称带固定前缀 + 唯一后缀；开头按完整前缀扫掉历史失败残留，收尾逐条彻底删除，不留回收行。
 */

interface CategoryNode { id: number; categoryCode: string; children?: CategoryNode[] }
interface Trashed { id: number; [k: string]: unknown }
interface Task { id: number; instanceId: number; action: string | null }
/** 一条待收尾的数据：所在域的回收列表 + 主键；finalize = 让它变成可删（变更单要先走完审批）。 */
interface Tracked { list: string; id: number; finalize?: (() => Promise<unknown>) | undefined }

const PREFIX = 'E2E回收站'

/** 七域：Tab 文案 / 回收列表（恢复与彻底删除的路径由它推出）/ 行内认人的字段 / 名称字段（兜底清理按前缀过滤用） */
const DOMAINS = [
  { tab: '物料', list: '/api/v1/parts/recycle', key: (t: Trashed) => String(t.partNumber), name: (t: Trashed) => String(t.name) },
  { tab: 'BOM', list: '/api/v1/boms/recycle', key: (t: Trashed) => String(t.bomNumber), name: () => '' },
  { tab: '文档', list: '/api/v1/docs/recycle', key: (t: Trashed) => String(t.docNumber), name: (t: Trashed) => String(t.title) },
  { tab: '图纸', list: '/api/v1/drawings/recycle', key: (t: Trashed) => String(t.drawingNumber), name: (t: Trashed) => String(t.title) },
  { tab: '知识', list: '/api/v1/knowledge/recycle', key: (t: Trashed) => String(t.title), name: (t: Trashed) => String(t.title) },
  { tab: '变更', list: '/api/v1/changes/requests/recycle', key: (t: Trashed) => String(t.ecrNumber), name: (t: Trashed) => String(t.title) },
  { tab: '项目', list: '/api/v1/projects/recycle', key: (t: Trashed) => String(t.projectNumber), name: (t: Trashed) => String(t.name) },
]
const baseOf = (list: string) => list.replace(/\/recycle$/, '')

/** E2E 分类按 code 查（id 随环境而异：CI 全新库与本地库不同）；CI Seed 步骤/本地均已插入。 */
function findCategory(nodes: CategoryNode[], code: string): CategoryNode {
  for (const n of nodes) {
    if (n.categoryCode === code) return n
    const hit = findCategory(n.children ?? [], code)
    if (hit) return hit
  }
  throw new Error(`物料分类 ${code} 不存在（e2e 前置种子缺失）`)
}

const tabOf = (page: Page, label: string) =>
  page.getByRole('tab', { name: new RegExp(`^${label}（\\d+）$`) })

test('骨架17：回收站——七域软删入站（Tab 计数 / 翻页定位）→ 彻底删除的二次确认与取消 → 恢复回主档 → 刷新同步接口侧的变更', async ({ page }) => {
  test.setTimeout(180_000)
  const sfx = runSuffix()
  await login(page)
  const headers = await authHeaders(page)
  const trash = (list: string) => apiData(page, 'GET', list, '回收列表', headers) as Promise<Trashed[]>
  const created: Tracked[] = []

  /** 变更单创建即审批在途（在途不可删）。审批终态靠打开详情惰性回流：先打开详情看它是否已离开在途
   *  （流程已结束的不必再等它的待办——残留单的待办早已不在，空等一轮要 60 秒）；仍在途的按流程实例认出
   *  它的待办并驳回，再打开详情触发回流。返回回流后的状态。 */
  const ecrState = async (id: number) =>
    String((await apiData(page, 'GET', `/api/v1/changes/requests/${id}`, '变更单详情（终态回流）', headers) as Trashed).state)
  const finishEcr = async (ecr: Trashed): Promise<string> => {
    let state = await ecrState(ecr.id)
    if (state !== 'SUBMITTED') return state
    let task = 0
    for (let i = 0; i < 20 && !task; i++) {
      const tasks = await apiData(page, 'GET', '/api/v1/workflow/tasks/my', '我的待办', headers) as Task[]
      task = tasks.find((t) => t.instanceId === ecr.workflowInstanceId && !t.action)?.id ?? 0
      if (!task) await page.waitForTimeout(3000)
    }
    if (task) {
      await apiData(page, 'POST', `/api/v1/workflow/tasks/${task}/act`, '驳回变更单', headers,
        { action: 'REJECT', comment: '契约层 e2e 造数' })
    }
    return ecrState(ecr.id)
  }
  /** 彻底删除一条数据：不在回收站的先删过去（已彻底删除的，删除会被拒——忽略）。 */
  const purge = async (t: Tracked) => {
    const inTrash = ((await trash(t.list).catch(() => [])) as Trashed[]).some((r) => r.id === t.id)
    if (!inTrash) {
      if (t.finalize) await t.finalize().catch(() => null)
      await page.request.delete(`${baseOf(t.list)}/${t.id}`, { headers, timeout: 5000 }).catch(() => null)
    }
    await page.request.post(`${baseOf(t.list)}/${t.id}/purge`, { headers, timeout: 5000 }).catch(() => null)
  }

  // 开头兜底：清掉历史失败轮次留下的同前缀数据——各域回收行（BOM 行没有名称字段，不参与清扫），
  // 以及卡在审批在途、没能软删的同前缀变更单
  for (const d of DOMAINS) {
    for (const t of (await trash(d.list)).filter((x) => d.name(x).startsWith(PREFIX))) await purge({ list: d.list, id: t.id })
  }
  const stale = await apiData(page, 'GET',
    `/api/v1/changes/requests?title=${encodeURIComponent(PREFIX)}&page=1&pageSize=100`, '查残留变更单', headers)
  for (const ecr of (stale.list as Trashed[]).filter((x) => String(x.title).startsWith(PREFIX))) {
    await purge({ list: DOMAINS[5].list, id: ecr.id, finalize: () => finishEcr(ecr) })
  }

  try {
    // ---- 接口造数：各域建一条并软删 ----
    const categoryTree = await apiData(page, 'GET', '/api/v1/part-categories/tree', '物料分类树', headers) as CategoryNode[]
    const categoryId = findCategory(categoryTree, 'E2E-CAT').id
    // 先登记再软删：软删被拒时收尾仍能找到这条数据
    const softDelete = async (t: Tracked, what: string) => {
      created.push(t)
      await apiData(page, 'DELETE', `${baseOf(t.list)}/${t.id}`, `软删${what}`, headers)
    }

    const part = await apiData(page, 'POST', '/api/v1/parts', '建物料', headers,
      { name: `${PREFIX}物料${sfx}`, type: 'MADE', categoryId, unit: '个' }) as Trashed
    await softDelete({ list: DOMAINS[0].list, id: part.id }, '物料')

    // BOM 的父件须为已发布：固定名称，已有就复用（已发布物料没有删除入口，不逐轮新增）
    const parentName = `${PREFIX}BOM父件`
    const candidates = await apiData(page, 'GET',
      `/api/v1/parts?name=${encodeURIComponent(parentName)}&lifecycleState=RELEASED&page=1&pageSize=5`, '查已发布的 BOM 父件', headers)
    let parent = (candidates.list as Trashed[]).find((p) => p.name === parentName)
    if (!parent) {
      const fresh = await apiData(page, 'POST', '/api/v1/parts', '建 BOM 父件', headers,
        { name: parentName, type: 'MADE', categoryId, unit: '个' }) as Trashed
      // 没走到发布就失败时，收尾把这个父件清掉（已提交、停在评审中的先驳回回草稿——评审中的不可删）；
      // 不清的话开发库里会累积同名的评审中物料（物料名没有唯一约束，不影响下一轮重建，只是垃圾）
      const draft: Tracked = {
        list: DOMAINS[0].list, id: fresh.id,
        finalize: () => page.request.post(`/api/v1/parts/${fresh.id}/reject`, { headers, timeout: 5000 }),
      }
      created.push(draft)
      await apiData(page, 'POST', `/api/v1/parts/${fresh.id}/submit`, 'BOM 父件提交', headers)
      parent = await apiData(page, 'POST', `/api/v1/parts/${fresh.id}/approve`, 'BOM 父件发布', headers) as Trashed
      created.splice(created.indexOf(draft), 1)   // 已发布：没有删除入口，留给后续轮次复用
    }
    expect(parent.lifecycleState, 'BOM 父件应为已发布').toBe('RELEASED')
    const bom = await apiData(page, 'POST', '/api/v1/boms', '建 BOM 草稿', headers, { parentPartId: parent.id }) as Trashed
    await softDelete({ list: DOMAINS[1].list, id: bom.id }, 'BOM 草稿')

    const doc = await apiData(page, 'POST', '/api/v1/docs', '建文档', headers,
      { title: `${PREFIX}文档${sfx}`, docType: 'SPEC' }) as Trashed
    await softDelete({ list: DOMAINS[2].list, id: doc.id }, '文档')

    const drawing = await apiData(page, 'POST', '/api/v1/drawings', '建图纸', headers,
      { title: `${PREFIX}图纸${sfx}` }) as Trashed
    await softDelete({ list: DOMAINS[3].list, id: drawing.id }, '图纸')

    const knowledge = await apiData(page, 'POST', '/api/v1/knowledge/items', '建知识条目', headers,
      { title: `${PREFIX}知识${sfx}`, content: '契约层 e2e 造数' }) as Trashed
    await softDelete({ list: DOMAINS[4].list, id: knowledge.id }, '知识条目')

    // 变更单：创建即审批在途——驳回并回流到终态后才删得进回收站
    const ecr = await apiData(page, 'POST', '/api/v1/changes/requests', '建变更单', headers,
      { title: `${PREFIX}变更${sfx}`, reason: '契约层 e2e 造数' }) as Trashed
    expect(await finishEcr(ecr), '变更单驳回并回流后应离开在途').toBe('REJECTED')
    await softDelete({ list: DOMAINS[5].list, id: ecr.id, finalize: () => finishEcr(ecr) }, '变更单')

    const project = await apiData(page, 'POST', '/api/v1/projects', '建项目', headers,
      { name: `${PREFIX}项目${sfx}` }) as Trashed
    await softDelete({ list: DOMAINS[6].list, id: project.id }, '项目')

    // ---- 回收站：七个 Tab 的计数与接口一致，新建的行都找得到（不在首页就翻页）----
    const keys = new Map<string, string>()
    const totals = new Map<string, number>()
    for (const d of DOMAINS) {
      const rows = await trash(d.list)
      const mine = rows.find((r) => r.id === created.find((c) => c.list === d.list)!.id)
      expect(mine, `${d.tab}：软删后应出现在回收列表`).toBeTruthy()
      keys.set(d.tab, d.key(mine!))
      totals.set(d.tab, rows.length)
    }
    await page.goto('/recycle')
    for (const d of DOMAINS) {
      await expect(tabOf(page, d.tab)).toHaveText(`${d.tab}（${totals.get(d.tab)}）`)
      await tabOf(page, d.tab).click()
      await expect(await pageToRow(page, keys.get(d.tab)!)).toBeVisible()
    }

    // ---- 彻底删除：先取消（行还在、接口侧还在），再确认 ----
    const pop = page.locator('.ant-popover:visible').filter({ hasText: '不可恢复' })
    const projectKey = keys.get('项目')!
    let projectRow = await pageToRow(page, projectKey)
    await projectRow.getByRole('button', { name: /彻底删除$/ }).click()
    await expect(pop).toContainText(`彻底删除项目 ${projectKey}？`)
    await expect(pop).toContainText('文件与关联数据将被物理删除，不可恢复。')
    await pop.getByRole('button', { name: /^取\s*消$/ }).click()
    await expect(pop).toBeHidden()
    await expect(projectRow).toBeVisible()
    expect(((await trash(DOMAINS[6].list)).some((r) => r.id === project.id)), '取消后不应发请求').toBe(true)

    projectRow = await pageToRow(page, projectKey)
    const purgeResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/projects/${project.id}/purge`) && r.request().method() === 'POST')
    await projectRow.getByRole('button', { name: /彻底删除$/ }).click()
    await pop.getByRole('button', { name: /^彻底删除$/ }).click()
    await okData(await purgeResp, '彻底删除项目')
    await expect(page.getByText(`彻底删除项目 ${projectKey}成功`)).toBeVisible()
    await expect(projectRow).toBeHidden()
    await expect(tabOf(page, '项目')).toHaveText(`项目（${totals.get('项目')! - 1}）`)
    expect((await trash(DOMAINS[6].list)).some((r) => r.id === project.id), '彻底删除后不应再出现在回收列表').toBe(false)
    const gone = await page.request.post(`/api/v1/projects/${project.id}/restore`, { headers })
    expect((await gone.json()).code, '彻底删除后恢复应被拒').not.toBe(0)

    // ---- 恢复：行离开回收站，回到主档 ----
    const partKey = keys.get('物料')!
    await tabOf(page, '物料').click()
    const partRow = await pageToRow(page, partKey)
    const restoreResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/parts/${part.id}/restore`) && r.request().method() === 'POST')
    await partRow.getByRole('button', { name: /恢\s*复$/ }).click()
    await okData(await restoreResp, '恢复物料')
    await expect(page.getByText('恢复物料成功')).toBeVisible()
    await expect(partRow).toBeHidden()
    await expect(tabOf(page, '物料')).toHaveText(`物料（${totals.get('物料')! - 1}）`)
    const backPart = await apiData(page, 'GET', `/api/v1/parts/${part.id}`, '恢复后的物料', headers) as Trashed
    expect(backPart.lifecycleState, '恢复后回到主档且仍是草稿').toBe('DRAFT')
    expect((await trash(DOMAINS[0].list)).some((r) => r.id === part.id), '恢复后不应再出现在回收列表').toBe(false)

    // ---- 刷新：接口侧恢复掉的行，点「刷新」后从页面消失（整页不重载）----
    const docKey = keys.get('文档')!
    await tabOf(page, '文档').click()
    const docRow = await pageToRow(page, docKey)
    await expect(docRow).toBeVisible()
    await apiData(page, 'POST', `/api/v1/docs/${doc.id}/restore`, '接口恢复文档', headers)
    await expect(docRow).toBeVisible()   // 页面还拿着旧列表
    const reloaded = page.waitForResponse(
      (r) => r.url().includes(DOMAINS[2].list) && r.request().method() === 'GET')
    await page.getByRole('button', { name: /刷\s*新$/ }).click()
    await reloaded
    await expect(docRow).toBeHidden()
    await expect(tabOf(page, '文档')).toHaveText(`文档（${totals.get('文档')! - 1}）`)
  } finally {
    // 收尾：本条建的回收行逐条彻底删除；已恢复的先删回回收站再彻底删除
    for (const c of created) await purge(c)
  }
})
