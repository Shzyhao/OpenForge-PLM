import { expect, test, type Page } from '@playwright/test'
import { apiData, authHeaders, formItem, login, okData, pageToRow, runSuffix } from './helpers'

/**
 * 知识库 e2e（#144 模式复制）——此前没有任何自动化覆盖（vitest 只有「列表渲染 / 空态」两条）。
 * 钉的是知识库页与条目 / 检索 / 反馈接口之间的契约。2026-12-26 批补上了页面的编辑、删除、上传入口（接口新增更新 / 上传端点），一并钉住：
 * - 空表单被拦下、不发请求；
 * - 编辑：空表单被拦下、不发请求；保存后标题 / 摘要 / 标签落库（标签留空即清空），来源 / 质量分 / 引用数不动，
 *   向量已重算（按改后的内容检索得到）；
 * - 上传：没选文件、非文本扩展名在入口拦下、不发请求；UTF-8 文本文件建成条目（来源 UPLOAD、标题默认取文件名、正文 = 文件内容）；
 *   长文本按片建索引（2026-12-27 批）——超出分片上限的部分不进语义索引，响应带 embeddingTruncated 与两个片数、页面警示说清覆盖范围，
 *   前面的内容按片进了索引（只出现在靠前某一段的词检索得到）；
 * - 列表项「删除」：取消不发请求；确认后进回收站（检索不到），恢复后回到列表；
 * - 新建 → 摘要取正文首行、来源是手工录入、初始 60 分（3 星）0 引用；
 * - 只有空白的搜索不发请求；回车触发检索；
 * - 语义检索：本轮条目里的独有词能检索到它，结果里的分数与摘要就是接口返回的；
 * - 「有帮助 / 无帮助」反馈带的是这条结果与本次检索词；慢响应下连点只提交一次（反馈不幂等，每次 +1 引用）；
 *   引用数与质量分（星级）跟着变，列表随反馈刷新（此前停在旧值）；
 * - 先发的检索响应晚到，不盖掉后一次的结果（按钮转圈时输入框里回车仍能再发一次——用 page.route 把先发的响应扣住造这个窗口；
 *   后一次检索的是经接口另建的一条「丙」的独有词，它必排第一——离线词袋靠哈希碰撞凑结果，不能拿「谁都没有的词」当对照）；
 * - 反馈只改质量分与引用数，不改检索分数；
 * - 停在第 2 页新建：成功后回到第 1 页，看得到新建的条目（此前留在原页）——条目不足两页时经接口建垫底的；
 * - 经接口软删 → 页面刷新后不再列出、也检索不到 → 回收站「知识」Tab 出现 → 回收站页恢复 → 回到列表、重新检索得到（引用数与分数还在）；
 * - 重建索引（2026-12-27 晚批）：取消不发请求；确认后异步开始（POST 返回 running=true）、页面轮询到完成提示条数；
 *   接口查最终状态 failed=0、rebuilt=total、超长条目照旧截断；重建之后按原内容检索仍命中。
 * 标题带本轮前缀；开头兜底与 finally 都经接口清理（先软删、再到回收站里彻底删除）。
 */

const PREFIX = 'e2e知识'

interface Item { id: number; title: string; content?: string; summary: string; tags: string | null; sourceType: string; qualityScore: number; usageCount: number }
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

test('骨架24：知识库——空表单不发请求 → 新建（摘要取首行、60 分 0 引用）→ 空搜索不发请求 → 语义检索（分数 / 摘要 = 接口）→ 连点「有帮助」只提交一次、列表跟着刷新 → 无帮助 → 晚到的检索响应不串台 → 第 2 页新建回到第 1 页 → 接口软删进回收站、恢复后回到列表且重新检索得到 → 上传文本文件（入口拦截 / 来源 UPLOAD / 标题取文件名 / 长文本分片与截断警示）→ 编辑（摘要 / 标签重算、质量分不动、向量已重算）→ 页面删除进回收站、恢复后回到列表', async ({ page }) => {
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

    // ================= 上传：没选文件 / 非文本扩展名在入口拦下、不发请求；UTF-8 文本文件建成条目 =================
    const uploadTitle = `${PREFIX}上传${sfx}`
    const fileText = `叶轮装配要点（契约层 e2e 上传）\n装配前先去毛刺，螺栓按对角顺序紧固，力矩 45 N·m。`
    const firstLine = fileText.split('\n')[0]
    await page.getByRole('button', { name: '上传文本' }).click()
    const uploadModal = modalTitled(page, '上传文本文件')
    await expect(uploadModal).toContainText('txt / md / markdown / csv / json / log')
    mark = reqLog.length
    await uploadModal.locator('.ant-btn-primary').click()
    await expect(notice(page, '请先选择文件')).toBeVisible()
    const fileInput = uploadModal.locator('input[type="file"]')
    await fileInput.setInputFiles({ name: `${uploadTitle}.pdf`, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7 e2e') })
    await expect(uploadModal.locator('.ant-upload-list-item'), '选中的文件出现在列表里').toContainText('.pdf')
    await uploadModal.locator('.ant-btn-primary').click()
    await expect(notice(page, '只支持文本文件（txt / md / markdown / csv / json / log），收到：pdf')).toBeVisible()
    expect(since(mark, /\/api\/v1\/knowledge\/items\/upload$/), '入口拦下的不发上传请求').toBe(0)
    // 合法文件：标题留空 → 取文件名（去掉扩展名）；标签带上
    await fileInput.setInputFiles({ name: `${uploadTitle}.md`, mimeType: 'text/markdown', buffer: Buffer.from(fileText, 'utf8') })
    // 单文件上限 1：换选后旧项有约 200 毫秒的离场过渡（这期间列表里两项并存）——按文字各认一项，等旧的消失、新的留下
    await expect(uploadModal.locator('.ant-upload-list-item', { hasText: '.pdf' }), '换选后被换掉的文件不再列出').toHaveCount(0)
    await expect(uploadModal.locator('.ant-upload-list-item', { hasText: `${uploadTitle}.md` }), '选中的文件出现在列表里').toHaveCount(1)
    await expect(formItem(uploadModal, '标题').locator('input'), '留空时提示将取的标题')
      .toHaveAttribute('placeholder', `留空则用「${uploadTitle}」`)
    await formItem(uploadModal, '标签').locator('input').fill('e2e,上传')
    const uploading = page.waitForResponse((r) => r.url().endsWith('/api/v1/knowledge/items/upload') && r.request().method() === 'POST')
    await uploadModal.locator('.ant-btn-primary').click()
    const uploaded = await okData(await uploading, '上传文本文件') as Item
    await expect(uploadModal).toBeHidden()
    await expect(notice(page, `已上传并建立向量索引：${uploadTitle}`)).toBeVisible()
    expect(uploaded, '接口返回：来源 UPLOAD、标题取文件名、正文 = 文件内容、摘要 = 首行、标签带上')
      .toMatchObject({ title: uploadTitle, sourceType: 'UPLOAD', content: fileText, summary: firstLine, tags: 'e2e,上传' })
    const uploadRow = entryRow(page, uploadTitle)
    await expect(uploadRow).toContainText('UPLOAD')
    await expect(uploadRow).toContainText(firstLine)

    // ================= 长文本上传：正文按片建索引；超出分片上限的部分不进索引，页面警示、说清覆盖范围（2026-12-27 批） =================
    // 此前整段正文只出一个向量：超过模型输入上限就调用失败、退回词袋。300 行、每行 120 个字符上下（约 3.6 万字符）：
    // 按 800 字符一片约 60 片，远超单条目 32 片的上限；第 5 段里放一个独有词——它在前 32 片覆盖的范围内。
    // 填充用互不相同的汉字：同一个字重复几百次的话，离线词袋里它在片的向量中占大头，独有词的权重被压到检索阈值以下
    const longTitle = `${PREFIX}长文${sfx}`
    const tokenEarly = `ke${sfx}`
    const longLines = Array.from({ length: 300 }, (_, i) =>
      `第${String(i + 1).padStart(3, '0')}段 `
      + Array.from({ length: 115 }, (_, j) => String.fromCodePoint(0x4E00 + ((i * 131 + j * 37) % 3000))).join('')
      + (i === 4 ? ` ${tokenEarly} ${tokenEarly} ${tokenEarly} ${tokenEarly}` : ''))
    await page.getByRole('button', { name: '上传文本' }).click()
    const longModal = modalTitled(page, '上传文本文件')
    await longModal.locator('input[type="file"]').setInputFiles({ name: `${longTitle}.txt`, mimeType: 'text/plain', buffer: Buffer.from(longLines.join('\n'), 'utf8') })
    await formItem(longModal, '标题').locator('input').fill(longTitle)
    const uploadingLong = page.waitForResponse((r) => r.url().endsWith('/api/v1/knowledge/items/upload') && r.request().method() === 'POST')
    await longModal.locator('.ant-btn-primary').click()
    const uploadedLong = await okData(await uploadingLong, '上传长文本') as Item & {
      embeddingTruncated?: boolean; embeddingIndexedChunks?: number; embeddingTotalChunks?: number
    }
    expect(uploadedLong.embeddingTruncated, '接口返回：正文超出分片上限').toBe(true)
    expect(uploadedLong.embeddingIndexedChunks, '只给前 32 片建了索引').toBe(32)
    expect(uploadedLong.embeddingTotalChunks, '本来该有的片数远超上限').toBeGreaterThan(32)
    await expect(longModal).toBeHidden()
    await expect(notice(page, `已上传：${longTitle}。正文较长：语义索引只建了前 32 片（共 ${uploadedLong.embeddingTotalChunks} 片），后面的内容语义检索可能命不中`)).toBeVisible()
    // 前面的内容按片进了索引：只出现在第 5 段里的词检索得到这一条
    expect((await search(tokenEarly)).some((h) => h.itemId === uploadedLong.id), '接口侧：前 32 片覆盖到的内容按片进了索引').toBe(true)

    // ================= 编辑：空表单被拦下、不发请求；保存后摘要 / 标签重算，来源 / 质量分 / 引用数不动 =================
    const title2 = `${PREFIX}改${sfx}`
    const summary2 = `高温密封件更换规范 ${token}（编辑后的首行）`
    const content2 = [summary2, ...content.split('\n').slice(1)].join('\n')   // 只换首行：正文其余行（含本轮的词）不动
    // 先打开另一条的编辑、取消，再打开本轮条目的编辑：带出的必须是本轮条目的原值
    // （表单仓库跨弹窗留存——此前关掉甲再打开乙，标题是乙的、字段带出的还是甲的，一保存就写错条目；独立审查处置时探针坐实）
    await entryRow(page, titleC).getByText('编辑', { exact: true }).click()
    const editC = modalTitled(page, /^编辑知识条目 /)
    await expect(formItem(editC, '标题').locator('input')).toHaveValue(titleC)
    await editC.getByRole('button', { name: /^取\s*消$/ }).click()
    await expect(editC).toBeHidden()
    await row.getByText('编辑', { exact: true }).click()
    const editModal = modalTitled(page, `编辑知识条目 #${ID}`)
    await expect(formItem(editModal, '标题').locator('input'), '弹窗带出原值').toHaveValue(title)
    await expect(formItem(editModal, '内容').locator('textarea')).toHaveValue(content)
    await expect(formItem(editModal, '标签').locator('input')).toHaveValue(tags)
    mark = reqLog.length
    await formItem(editModal, '标题').locator('input').fill('   ')
    await formItem(editModal, '内容').locator('textarea').fill('')
    await editModal.locator('.ant-btn-primary').click()
    await expect(editModal.locator('.ant-form-item-explain-error')).toHaveText(['请输入标题', '请输入内容'])
    expect(since(mark, /^PUT /), '表单为空时不应发出编辑请求').toBe(0)
    await formItem(editModal, '标题').locator('input').fill(title2)
    await formItem(editModal, '内容').locator('textarea').fill(content2)
    await formItem(editModal, '标签').locator('input').fill('')   // 标签留空 = 清空（整体覆盖）
    const putting = page.waitForResponse((r) => r.url().endsWith(`/api/v1/knowledge/items/${ID}`) && r.request().method() === 'PUT')
    await editModal.locator('.ant-btn-primary').click()
    const putRaw = await putting
    expect(putRaw.request().postDataJSON(), '编辑请求体 = 标题 / 正文 / 标签（留空发 null）')
      .toEqual({ title: title2, content: content2, tags: null })
    const edited = await okData(putRaw, '编辑知识条目') as Item
    expect(edited, '接口返回：标题 / 摘要重算、标签清空；来源 / 质量分 / 引用数不动')
      .toMatchObject({ id: ID, title: title2, summary: summary2, tags: null, sourceType: 'MANUAL', usageCount: 1, qualityScore: 57 })
    await expect(editModal).toBeHidden()
    await expect(notice(page, '已更新，向量索引已重建')).toBeVisible()
    const row2 = entryRow(page, title2)
    await expect(row2).toContainText(summary2)
    await expect(row2).toContainText('引用 1 次')
    expect((await search(token)).find((h) => h.itemId === ID)?.title, '接口侧：改后的内容已重新建索引，按本轮的词仍检索得到').toBe(title2)

    // ================= 页面删除：取消不发请求；确认后进回收站（列表项消失、检索不到）→ 恢复后回到列表 =================
    const delLink = row2.getByText('删除', { exact: true })
    const pop = page.locator('.ant-popconfirm:visible').filter({ hasText: '删除该条知识？' })
    mark = reqLog.length
    await delLink.click()
    await expect(pop).toBeVisible()
    await pop.getByRole('button', { name: /取\s*消$/ }).click()
    await page.waitForTimeout(300)
    expect(since(mark, /^DELETE /), '取消不应发出删除请求').toBe(0)
    await expect(row2).toBeVisible()
    await delLink.click()
    const deleting = page.waitForResponse((r) => r.url().endsWith(`/api/v1/knowledge/${ID}`) && r.request().method() === 'DELETE')
    await pop.getByRole('button', { name: /^删\s*除$/ }).click()
    await okData(await deleting, '页面删除知识条目')
    await expect(notice(page, `已删除：${title2}（可在回收站恢复）`)).toBeVisible()
    await expect(row2).toHaveCount(0)
    expect((await trashed()).some((x) => x.id === ID), '接口侧：页面删除后进回收站').toBe(true)
    expect((await search(token)).some((h) => h.itemId === ID), '回收站里的条目检索不到').toBe(false)
    await apiData(page, 'POST', `/api/v1/knowledge/${ID}/restore`, '恢复知识条目', headers)
    const reloaded2 = page.waitForResponse((r) => r.url().includes('/api/v1/knowledge/items?') && r.request().method() === 'GET')
    await page.getByRole('button', { name: 'reload' }).click()
    await reloaded2
    await expect(row2, '恢复后回到列表').toBeVisible()

    // ================= 重建索引（2026-12-27 晚批）：取消不发请求；确认后重建当前租户全部未删除条目 =================
    const reindexBtn = page.getByRole('button', { name: /重建索引/ })
    const reindexPop = page.locator('.ant-popconfirm:visible').filter({ hasText: '重建全部索引？' })
    mark = reqLog.length
    await reindexBtn.click()
    await expect(reindexPop).toBeVisible()
    await reindexPop.getByRole('button', { name: /取\s*消$/ }).click()
    await page.waitForTimeout(300)
    expect(since(mark, /^POST \/api\/v1\/knowledge\/reindex$/), '取消不应发出重建请求').toBe(0)
    await reindexBtn.click()
    const reindexing = page.waitForResponse((r) => r.url().endsWith('/api/v1/knowledge/reindex') && r.request().method() === 'POST')
    await reindexPop.getByRole('button', { name: /^重\s*建$/ }).click()
    const started = await okData(await reindexing, '开始重建索引') as { running: boolean }
    expect(started.running, '重建已开始（异步执行）').toBe(true)
    // 页面轮询 GET 直到完成：等最终提示出现（本轮有超长条目 → 截断 → 警示分支）
    await expect(notice(page, '索引重建完成：共 ')).toBeVisible({ timeout: 30_000 })
    const reindexed = await apiData(page, 'GET', '/api/v1/knowledge/reindex', '查重建状态', headers) as {
      running: boolean; total: number; rebuilt: number; degraded: number; truncated: number; failed: number
    }
    expect(reindexed.running, '重建已结束').toBe(false)
    expect(reindexed.failed, '重建没有失败条目').toBe(0)
    expect(reindexed.rebuilt, '当前租户全部未删除条目都重建了').toBe(reindexed.total)
    expect(reindexed.truncated, '超长条目重建时照旧被截断').toBeGreaterThanOrEqual(1)
    expect((await search(token)).some((h) => h.itemId === ID), '重建之后按原内容检索仍命中').toBe(true)
  } finally {
    // 用例超时中断时页面上下文已回收、请求发不出去：清理自己失败不能盖掉原始失败，残留由下一轮开头的兜底扫掉
    await sweep().catch(() => null)
  }
})
