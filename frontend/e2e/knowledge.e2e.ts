import { expect, test, type Page } from '@playwright/test'
import { apiData, authHeaders, formItem, login, okData, pageToRow, runSuffix } from './helpers'

/**
 * 知识库 e2e（#144 模式复制）——此前没有任何自动化覆盖（vitest 只有「列表渲染 / 空态」两条）。
 * 钉的是知识库页与条目 / 检索 / 反馈接口之间的契约。页面没有编辑、删除、上传入口（接口也没有更新端点），删除与回收站经接口走：
 * - 空表单被拦下、不发请求；
 * - 新建 → 摘要取正文首行、来源是手工录入、初始 60 分（3 星）0 引用；
 * - 只有空白的搜索不发请求；回车触发检索；
 * - 语义检索：本轮条目里的独有词能检索到它，结果里的分数与摘要就是接口返回的；
 * - 「有帮助 / 无帮助」反馈带的是这条结果与本次检索词；慢响应下连点只提交一次（反馈不幂等，每次 +1 引用）；
 *   引用数与质量分（星级）跟着变，列表随反馈刷新（此前停在旧值）；
 * - 先发的检索响应晚到，不盖掉后一次的结果（按钮转圈时输入框里回车仍能再发一次——用 page.route 把先发的响应扣住造这个窗口；
 *   后一次检索的是经接口另建的一条「丙」的独有词，它必排第一——离线词袋靠哈希碰撞凑结果，不能拿「谁都没有的词」当对照）；
 * - 反馈只改质量分与引用数，不改检索分数；
 * - 停在第 2 页新建：成功后回到第 1 页，看得到新建的条目（此前留在原页）——条目不足两页时经接口建垫底的；
 * - 经接口软删 → 页面刷新后不再列出、也检索不到 → 回收站「知识」Tab 出现 → 回收站页恢复 → 回到列表、重新检索得到（引用数与分数还在）。
 * 标题带本轮前缀；开头兜底与 finally 都经接口清理（先软删、再到回收站里彻底删除）。
 */

const PREFIX = 'e2e知识'

interface Item { id: number; title: string; summary: string; tags: string | null; sourceType: string; qualityScore: number; usageCount: number }
interface Hit { itemId: number; title: string; summary: string | null; score: number }

const modalTitled = (page: Page, title: string | RegExp) =>
  page.locator('.ant-modal:visible').filter({ has: page.locator('.ant-modal-title', { hasText: title }) })

const notice = (page: Page, text: string) =>
  page.locator('.ant-message-notice').filter({ hasText: text })

/** 「全部条目」列表里的那条（检索结果里的同一条目不显示「引用 N 次」）。 */
const entryRow = (page: Page, title: string) =>
  page.locator('.ant-list-item').filter({ hasText: title }).filter({ hasText: '引用' })

/** 「语义检索结果」里的那条（分数是百分比标签）。 */
const hitRow = (page: Page, title: string) =>
  page.locator('.ant-list-item').filter({ hasText: title }).filter({ hasText: '%' })

/** 「语义检索结果」的第一条（页面按接口返回的顺序原样列出）。 */
const topHit = (page: Page) =>
  page.locator('.ant-card-body > .ant-list').first().locator('.ant-list-item').first()

const pct = (score: number) => `${(score * 100).toFixed(0)}%`   // 页面显示检索分数的写法

test('骨架24：知识库——空表单不发请求 → 新建（摘要取首行、60 分 0 引用）→ 空搜索不发请求 → 语义检索（分数 / 摘要 = 接口）→ 连点「有帮助」只提交一次、列表跟着刷新 → 无帮助 → 晚到的检索响应不串台 → 第 2 页新建回到第 1 页 → 接口软删进回收站、恢复后回到列表且重新检索得到', async ({ page }) => {
  test.setTimeout(180_000)
  const sfx = runSuffix()
  const token = `kb${sfx}`   // 只出现在本轮条目里的词：检索它，本轮条目必在前几条
  const title = `${PREFIX}条目${sfx}`
  const titleB = `${PREFIX}翻页${sfx}`   // 停在第 2 页时新建的那个
  const tokenC = `kc${sfx}`   // 丙的独有词：「晚到的检索响应不串台」里后一次检索的对照
  const titleC = `${PREFIX}丙${sfx}`
  const summary = `高温密封件选型规范 ${token}（契约层 e2e 造数）`   // 正文首行 = 摘要
  const content = [
    summary,
    `一、按介质温度选材：${token} 常温选丁腈橡胶，120 到 200 摄氏度选氟橡胶。`,
    `二、按压力等级选型：${token} 低压用 O 形圈，高压用组合垫圈。`,
    `三、安装与沟槽：${token} 沟槽压缩率取百分之十五到二十五。`,
    `四、贮存：${token} 避光避潮，库温五到二十五摄氏度。`,
    `五、检验：${token} 入库抽检硬度与压缩永久变形。`,
  ].join('\n')
  const tags = 'e2e,选型'
  await login(page)
  const headers = await authHeaders(page)

  const findMine = async (keyword: string) => {
    const out: Item[] = []
    for (let p = 1; ; p++) {
      const data = await apiData(page, 'GET',
        `/api/v1/knowledge/items?keyword=${encodeURIComponent(keyword)}&page=${p}&pageSize=100`, '查知识条目', headers)
      out.push(...(data.list as Item[]))
      if (p * data.pageSize >= data.total) return out
    }
  }
  const item = async () => (await findMine(title)).find((x) => x.id === ID)
  const trashed = async () =>
    (await apiData(page, 'GET', '/api/v1/knowledge/recycle', '查知识回收站', headers).catch(() => [])) as Item[]
  const search = (q: string) =>
    apiData(page, 'GET', `/api/v1/knowledge/search?q=${encodeURIComponent(q)}&topK=5`, `检索「${q}」`, headers) as Promise<Hit[]>
  let ID = 0   // 本轮条目的 id：软删之后列表接口查不到它，回收列表 / 恢复 / 彻底删除按它认

  const reqLog: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('/api/v1/knowledge')) reqLog.push(`${r.method()} ${new URL(r.url()).pathname}${new URL(r.url()).search}`)
  })
  const since = (mark: number, pattern: RegExp) => reqLog.slice(mark).filter((x) => pattern.test(x)).length

  // 开头兜底：清掉历史失败轮次的残留——还在列表里的先软删，回收站里的彻底删除
  // （列表接口的 keyword 查的是标题或正文：只认标题带本轮前缀的，正文里碰巧含这两个字的别删）
  const sweep = async () => {
    for (const x of (await findMine(PREFIX).catch(() => [] as Item[])).filter((t) => t.title.startsWith(PREFIX))) {
      await page.request.delete(`/api/v1/knowledge/${x.id}`, { headers, timeout: 5000 }).catch(() => null)
    }
    for (const x of (await trashed()).filter((t) => t.title.startsWith(PREFIX))) {
      await page.request.post(`/api/v1/knowledge/${x.id}/purge`, { headers, timeout: 5000 }).catch(() => null)
    }
  }
  await sweep()

  try {
    // 对照条目经接口建（它的界面不归本用例管）：正文里重复丙的独有词，检索丙的词它必排第一
    await apiData(page, 'POST', '/api/v1/knowledge/items', '建知识条目丙', headers,
      { title: titleC, content: `知识库检索对照条目\n${Array(6).fill(tokenC).join(' ')}` })
    await page.goto('/knowledge')

    // ================= 空表单：被拦下、不发请求 =================
    await page.getByRole('button', { name: '新增知识' }).click()
    const modal = modalTitled(page, '新增知识条目')
    let mark = reqLog.length
    await modal.locator('.ant-btn-primary').click()
    await expect(modal.locator('.ant-form-item-explain-error')).toHaveText(['请输入标题', '请输入内容'])
    await expect(modal).toBeVisible()
    expect(since(mark, /^POST \/api\/v1\/knowledge\/items$/), '表单为空时不应发出创建请求').toBe(0)

    // ================= 新建：摘要取首行、手工来源、60 分 0 引用 =================
    await formItem(modal, '标题').locator('input').fill(title)
    await formItem(modal, '内容').locator('textarea').fill(content)
    await formItem(modal, '标签').locator('input').fill(tags)
    const creating = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/knowledge/items'))
    await modal.locator('.ant-btn-primary').click()
    const created = await okData(await creating, '新建知识条目') as Item
    ID = created.id
    await expect(modal).toBeHidden()
    await expect(notice(page, '已入库并建立向量索引')).toBeVisible()
    expect(created, '接口返回的摘要 / 来源 / 初始分值').toMatchObject({ title, summary, sourceType: 'MANUAL', qualityScore: 60, usageCount: 0 })
    const row = entryRow(page, title)
    await expect(row).toContainText('MANUAL')
    await expect(row).toContainText(summary)
    await expect(row).toContainText('引用 0 次')
    await expect(row.locator('.ant-rate-star-full'), '60 分 = 3 星').toHaveCount(3)
    expect(await item(), '接口侧：新建的条目应出现在列表里').toMatchObject({ id: ID, title, tags, summary, qualityScore: 60, usageCount: 0 })

    // ================= 空搜索：不发请求 =================
    const searchBox = page.getByPlaceholder('语义搜索：如「高温密封件怎么选型」')
    mark = reqLog.length
    await searchBox.fill('   ')
    await page.getByRole('button', { name: /搜\s*索$/ }).click()
    expect(since(mark, /\/api\/v1\/knowledge\/search\?/), '只有空白时不应发搜索请求').toBe(0)
    await expect(page.getByText('语义检索结果')).toHaveCount(0)

    // ================= 语义检索：回车触发；分数与摘要 = 接口返回 =================
    const searching = page.waitForResponse((r) => r.url().includes('/api/v1/knowledge/search?') && r.request().method() === 'GET')
    await searchBox.fill(token)
    await searchBox.press('Enter')
    const hits = await okData(await searching, '语义检索') as Hit[]
    const mine = hits.find((h) => h.itemId === ID)
    if (!mine) throw new Error(`接口侧：检索本轮的词应命中本轮条目，实际命中 ${JSON.stringify(hits.map((h) => h.title))}`)
    expect(mine.summary, '检索结果里的摘要就是条目摘要').toBe(summary)
    await expect(page.getByText('语义检索结果')).toBeVisible()
    const hit = hitRow(page, title)
    await expect(hit).toContainText(pct(mine.score))
    await expect(hit).toContainText(summary)
    await expect(page.getByText('全部条目')).toBeVisible()   // 有检索结果时列表上方多一个标题

    // ================= 有帮助：慢响应下连点只提交一次；引用 +1、质量分 +2（仍是 3 星）；列表跟着刷新 =================
    // 反馈不幂等（每次 +1 引用）：把反馈请求扣 1.5 秒，第一下还没回来时再点一下
    await page.route('**/api/v1/knowledge/feedback', async (route) => {
      await new Promise((r) => setTimeout(r, 1500))
      await route.continue()
    })
    const adopt = hit.getByText('有帮助', { exact: true })
    const sent = page.waitForRequest((r) => r.url().endsWith('/api/v1/knowledge/feedback') && r.method() === 'POST')
    const adopted = page.waitForResponse((r) => r.url().endsWith('/api/v1/knowledge/feedback') && r.request().method() === 'POST')
    mark = reqLog.length
    await adopt.click()
    expect((await sent).postDataJSON(), '反馈带的是这条结果的条目 id 与本次检索词').toEqual({ itemId: ID, action: 'ADOPT', queryText: token })
    await page.waitForTimeout(300)
    await adopt.click()
    await okData(await adopted, '反馈有帮助')
    await page.waitForTimeout(1200)   // 第二下若真发了请求，这时也该落库了
    expect(since(mark, /^POST \/api\/v1\/knowledge\/feedback$/), '在途时再点「有帮助」不应再提交一次').toBe(1)
    await page.unroute('**/api/v1/knowledge/feedback')
    await expect(notice(page, '已反馈：这条知识有帮助')).toBeVisible()
    expect(await item(), '接口侧：有帮助 = 引用 +1、质量分 +2').toMatchObject({ usageCount: 1, qualityScore: 62 })
    await expect(row).toContainText('引用 1 次')   // 反馈之后列表跟着变（此前停在旧值，要点刷新才变）
    await expect(row.locator('.ant-rate-star-full')).toHaveCount(3)

    // ================= 无帮助：质量分 -5（掉到 2 星）、引用不变 =================
    await hit.getByText('无帮助', { exact: true }).click()
    await expect(notice(page, '已反馈：将继续优化排序')).toBeVisible()
    expect(await item(), '接口侧：无帮助 = 质量分 -5、引用不变').toMatchObject({ usageCount: 1, qualityScore: 57 })
    await expect(row.locator('.ant-rate-star-full'), '57 分 = 2 星').toHaveCount(2)

    // 反馈只改质量分与引用数：同一个词再检索，分数不变
    const again = (await search(token)).find((h) => h.itemId === ID)
    expect(again?.score, '反馈不改检索分数').toBe(mine.score)

    // ================= 先发的检索响应晚到：不盖掉后一次的结果 =================
    // 把「本轮的词」那次检索的响应扣住：发出后立刻换成丙的词再检索，结果应是丙的（丙排第一）；放行之后还是。
    // 对照用的是丙自己的独有词——离线词袋靠哈希碰撞凑结果，「谁都没有的词」在全新库上可能一条都不返回
    const hits2 = await search(tokenC)
    if (hits2[0]?.title !== titleC) throw new Error(`接口侧：检索丙的词应把丙排在第一，实际 ${JSON.stringify(hits2.map((h) => h.title))}`)
    const isTokenSearch = (url: URL) => url.pathname === '/api/v1/knowledge/search' && url.searchParams.get('q') === token
    let release = () => {}
    const gate = new Promise<void>((r) => { release = r })
    await page.route(isTokenSearch, async (route) => { await gate; await route.continue() })
    await searchBox.fill(token)
    await searchBox.press('Enter')
    await page.waitForTimeout(300)
    const searchedOther = page.waitForResponse((r) => r.url().includes('/api/v1/knowledge/search?') && r.url().includes(`q=${tokenC}`))
    await searchBox.fill(tokenC)
    await searchBox.press('Enter')   // 此时「搜索」按钮还在为上一次转圈：回车照常能发
    await okData(await searchedOther, '第二次检索')
    await expect(topHit(page)).toContainText(pct(hits2[0].score))   // 显示的是后一个词的结果
    await expect(topHit(page)).toContainText(titleC)
    release()
    await page.waitForTimeout(1000)   // 给被扣住的那次请求时间回来
    await expect(searchBox).toHaveValue(tokenC)
    await expect(topHit(page), '先发的响应晚到，不能盖掉后一次的结果').toContainText(titleC)
    await expect(topHit(page)).toContainText(pct(hits2[0].score))
    await page.unroute(isTokenSearch)

    // ================= 停在第 2 页新建：成功后回到第 1 页 =================
    const total = (await apiData(page, 'GET', '/api/v1/knowledge/items?page=1&pageSize=10', '查条目总数', headers)).total as number
    const fillers: number[] = []
    for (let i = total; i < 11; i++) {   // 条目不足两页时经接口垫到 11 条（每页 10 条）
      const f = await apiData(page, 'POST', '/api/v1/knowledge/items', '建垫底条目', headers,
        { title: `${PREFIX}垫底${i}${sfx}`, content: '契约层 e2e 造数' }) as Item
      fillers.push(f.id)
    }
    await page.goto('/knowledge')
    await page.locator('.ant-pagination-item-2').click()
    await expect(page.locator('.ant-pagination-item-active')).toHaveText('2')
    await page.getByRole('button', { name: '新增知识' }).click()
    const modal2 = modalTitled(page, '新增知识条目')
    await formItem(modal2, '标题').locator('input').fill(titleB)
    await formItem(modal2, '内容').locator('textarea').fill('停在第 2 页时新建的条目')
    await modal2.locator('.ant-btn-primary').click()
    await expect(modal2).toBeHidden()
    await expect(notice(page, '已入库并建立向量索引')).toBeVisible()
    await expect(page.locator('.ant-pagination-item-active'), '新建后应回到第 1 页（新条目排在第 1 页）').toHaveText('1')
    await expect(entryRow(page, titleB)).toBeVisible()
    // 垫底的用完就清（不留给下面的步骤：本轮条目要回到第 1 页）
    for (const id of fillers) await page.request.delete(`/api/v1/knowledge/${id}`, { headers, timeout: 5000 }).catch(() => null)
    for (const id of fillers) await page.request.post(`/api/v1/knowledge/${id}/purge`, { headers, timeout: 5000 }).catch(() => null)

    // ================= 接口软删 → 页面刷新后不再列出、检索不到 → 回收站恢复 =================
    await page.goto('/knowledge')
    await expect(row).toContainText('引用 1 次')
    // 先检索一次让结果区显示出来：下面的刷新要顺带把它清掉
    const before = page.waitForResponse((r) => r.url().includes('/api/v1/knowledge/search?') && r.request().method() === 'GET')
    await searchBox.fill(token)
    await searchBox.press('Enter')
    await okData(await before, '软删前检索')
    await expect(hitRow(page, title)).toBeVisible()
    await apiData(page, 'DELETE', `/api/v1/knowledge/${ID}`, '软删知识条目', headers)
    const reloaded = page.waitForResponse((r) => r.url().includes('/api/v1/knowledge/items?') && r.request().method() === 'GET')
    await page.getByRole('button', { name: 'reload' }).click()   // 卡片右上角的刷新（只有图标）
    await reloaded
    await expect(row).toHaveCount(0)
    await expect(page.getByText('语义检索结果')).toHaveCount(0)   // 刷新顺带清掉检索结果
    expect((await search(token)).some((h) => h.itemId === ID), '软删的条目不应再被检索到').toBe(false)
    expect((await trashed()).some((x) => x.id === ID), '接口侧：软删后应出现在回收列表').toBe(true)

    await page.goto('/recycle')
    await page.getByRole('tab', { name: /^知识（\d+）$/ }).click()
    const inTrash = await pageToRow(page, title)
    await expect(inTrash.locator('.ant-tag')).toHaveText('PUBLISHED')
    const restoring = page.waitForResponse((r) => r.url().includes(`/api/v1/knowledge/${ID}/restore`) && r.request().method() === 'POST')
    await inTrash.getByRole('button', { name: /恢\s*复$/ }).click()
    await okData(await restoring, '恢复知识条目')
    await expect(page.getByText('恢复知识条目成功')).toBeVisible()
    await expect(inTrash).toBeHidden()
    expect((await trashed()).some((x) => x.id === ID), '恢复后不应再出现在回收列表').toBe(false)
    expect(await item(), '恢复后回到列表，反馈攒下的引用数与质量分还在').toMatchObject({ id: ID, usageCount: 1, qualityScore: 57 })

    await page.goto('/knowledge')
    await expect(row).toContainText('引用 1 次')
    await expect(row.locator('.ant-rate-star-full')).toHaveCount(2)
    await searchBox.fill(token)
    const again2 = page.waitForResponse((r) => r.url().includes('/api/v1/knowledge/search?') && r.request().method() === 'GET')
    await searchBox.press('Enter')
    await okData(await again2, '恢复后再检索')
    await expect(hitRow(page, title)).toContainText(pct(mine.score))   // 软删时向量留着：恢复后不必重新入库就能检索到
  } finally {
    // 用例超时中断时页面上下文已回收、请求发不出去：清理自己失败不能盖掉原始失败，残留由下一轮开头的兜底扫掉
    await sweep().catch(() => null)
  }
})
