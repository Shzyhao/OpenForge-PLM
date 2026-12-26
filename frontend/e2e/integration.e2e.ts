import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import { login, okData, pickOption, runSuffix } from './helpers'

/**
 * 集成编排器 e2e（v1.46 扩面，#144 模式复制）：
 * 骨架8「从模板新建」全链——模板预填 → 切类型换模板 → 只补连接信息 + 配 notify.created 事件触发 →
 * 试运行出站请求体 → 编辑回显与触发保留 → 发布 → 正式调用 → 执行日志 → 停用/删除。
 *
 * 出站目标是测试进程内起的回显服务（127.0.0.1 随机端口，零外部依赖；dev/CI 出站白名单含 127.0.0.1），
 * 记录连接器的真实出站请求——钉住「页面表单 → spec → HttpRestConnector 出站体」这条只有拼起来
 * 才能验的契约：用户在界面看到的请求体模板必须原样成为出站 JSON 体，不得多一层包裹。
 *
 * 本路径首跑即在 v1.45 构建上翻红出五处缺陷（预填不进表单 / 出站体多 body 包裹 / 后端模板过不了
 * 自身校验 / 订阅主题下拉缺 openforge-notify / 改触发方式清空已填连接参数）——各断言即其回归钉子。
 *
 * 骨架20「死信队列」全链：CRON 触发连到无人监听的端口 → 发布后死信落表 → 队列页可见
 * （触发/状态/失败原因/入参）→ 重放仍失败计次 → 目标恢复后重放成功转已恢复 → 丢弃 → 收尾把死信用例名下的
 * 待重放死信经接口丢弃（待重放永不自动删；本轮来不及收的由下一轮扫掉）。
 * 接口侧的落表与重放的成败 / 计次语义由 smoke 覆盖，这里钉的是页面这一层：筛选、操作列、提示文案与列表刷新。
 * 「重放投的是死信里存的那份入参」哪一层都没有钉住——见用例内注释。
 */

interface Seen { method?: string | undefined; contentType?: string | undefined; body: string }

async function startEcho(): Promise<{ port: number; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      seen.push({
        method: req.method,
        contentType: req.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ echoed: true, path: req.url }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/**
 * 出站请求按 JSON 语义比对：对象键序不是契约（取决于用户输入与模板文本的书写顺序），有没有多一层
 * body 包裹靠解析后的深比较照样钉得住。
 */
function seenJson(s: Seen) {
  return { method: s.method, contentType: s.contentType, body: JSON.parse(s.body) }
}

/** 先占后放的端口：触发阶段无人监听（出站连接被拒 → 落死信），重放阶段再在同一个端口起回显服务。 */
async function freePort(): Promise<number> {
  const probe = http.createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

/** 在指定端口起回显服务（与 startEcho 同款，只是端口由调用方给）。 */
async function listenEcho(port: number): Promise<{ seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      seen.push({ method: req.method, contentType: req.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ echoed: true, path: req.url }))
    })
  })
  await new Promise<void>((resolve, reject) => {
    // 端口放开之后到这时之间被别的进程占了：listen 触发 error 事件——不接的话 Promise 永不落定，
    // 用例的 finally 跑不到，已发布的定时连接器会留在栈里每 5 秒落一条死信
    const onError = (e: Error) => reject(e)
    server.once('error', onError)
    server.listen(port, '127.0.0.1', () => { server.off('error', onError); resolve() })
  })
  return { seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

const DLQ_CODE_PREFIX = 'e2e_dlq_'

/** 经接口把死信用例（本轮与此前各轮）名下的待重放死信逐条丢弃——转「已丢弃」保留供追溯；e2e 收尾用，尽力而为。
 *  按前缀扫而不是只扫本轮：停用 / 删除之后，已排定的那次调度链要到下一轮重同步（最坏 30 秒）才被摘掉，期间还会落几条；
 *  这些本轮收不掉的，由下一轮的这一次扫掉——不扫的话待重放的行永不自动删（保留期只清终态），本地库逐轮累积。 */
async function discardDeadLettersOfDeadLetterE2E(page: Page, headers: Record<string, string>) {
  type Row = { id: number; connCode: string }
  const list = await page.request.get('/api/v1/connectors/dlq?status=PENDING&page=1&pageSize=200', { headers, timeout: 5000 })
    .then((r) => r.json() as Promise<{ data?: { list?: Row[] } }>).catch(() => null)
  for (const row of (list?.data?.list ?? []).filter((r) => r.connCode.startsWith(DLQ_CODE_PREFIX))) {
    await page.request.delete(`/api/v1/connectors/dlq/${row.id}`, { headers, timeout: 5000 }).catch(() => null)
  }
}

test('骨架8：连接器模板预填 → 通知事件触发建模 → 出站请求体契约 → 编辑保留触发 → 发布 → 正式调用 → 日志', async ({ page }) => {
  const code = `e2e_hook_${runSuffix()}`
  const name = `E2E通知转发${runSuffix()}`
  const echo = await startEcho()
  let connId = 0      // 失败路径兜底清理用（见 finally）
  let token = ''
  try {
    const url = `http://127.0.0.1:${echo.port}/echo`
    await login(page)
    token = (await page.evaluate(() => localStorage.getItem('openforge_token'))) ?? ''
    // 模板清单在页面挂载时拉取——先等它落定再点新建（预填读取的是已加载的 presets）
    const presetsLoaded = page.waitForResponse(
      (r) => r.url().includes('/connectors/presets') && r.request().method() === 'GET')
    await page.goto('/integration')
    expect((await presetsLoaded).status(), '模板清单应可加载').toBe(200)
    await page.getByRole('button', { name: '新建连接器' }).click()
    const drawer = page.locator('.ant-drawer-content')
    await expect(drawer).toBeVisible()

    // 模板预填：后端「通用 Webhook」模板的 method/url/请求体模板/参数定义直接进表单
    const urlInput = drawer.getByLabel('URL', { exact: true })
    const bodyInput = drawer.getByLabel('请求体模板')
    const paramInputs = drawer.getByPlaceholder('参数名，如 materialNumber')
    await expect(drawer.locator('.ant-select-selection-item', { hasText: 'HTTP/REST 接口' })).toBeVisible()
    await expect(urlInput).toHaveValue('https://example.com/hook/openforge')
    await expect(bodyInput).toHaveValue(/"title": "\{\{title\}\}"/)
    await expect(drawer.locator('.ant-select-selection-item', { hasText: /^POST$/ })).toBeVisible()
    await expect(paramInputs).toHaveCount(2)   // title / content

    // 切类型换成对应模板（邮件通知 → 切回 HTTP/REST）
    await pickOption(page, drawer.locator('.ant-select', { hasText: 'HTTP/REST 接口' }).first(), '邮件通知（SMTP）')
    await expect(drawer.getByLabel('SMTP 服务器')).toHaveValue('smtp.example.com')
    await expect(drawer.getByLabel(/收件人（逗号分隔多个）/)).toHaveValue('{{email}}')
    await pickOption(page, drawer.locator('.ant-select', { hasText: '邮件通知（SMTP）' }).first(), 'HTTP/REST 接口')
    await expect(urlInput).toHaveValue('https://example.com/hook/openforge')

    // 用户只补连接信息：出站目标改成回显服务；请求体模板与参数定义沿用模板
    await drawer.getByLabel(/Code（租户内唯一/).fill(code)
    await drawer.getByLabel('名称', { exact: true }).fill(name)
    await urlInput.fill(url)

    // 触发：事件触发 → 订阅 openforge-notify / notify.created（站内通知转发站外渠道的入口）
    await pickOption(page, drawer.locator('.ant-select', { hasText: '无（手动/API）' }).first(), '事件触发')
    await pickOption(page, drawer.locator('.ant-form-item', { hasText: '订阅主题（平台既有）' }), 'openforge-notify')
    await pickOption(page, drawer.locator('.ant-form-item', { hasText: '事件（tag）' }), 'notify.created')
    // 触发入参默认值：键入（每个键击都重渲染父组件）
    await drawer.locator('.ant-card', { hasText: '触发（P2-2' }).locator('textarea').fill('{"source": "e2e"}')
    // 配完触发后，已填的连接参数不得被清空（表单初始化须按内容而非对象身份键控）
    await expect(urlInput).toHaveValue(url)
    await expect(bodyInput).toHaveValue(/"title": "\{\{title\}\}"/)
    await expect(paramInputs).toHaveCount(2)

    // 保存：请求体模板=设计文档 §4.1 形状（body 子对象）+ 模板参数声明 + 事件触发
    const createResp = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/connectors') && r.request().method() === 'POST')
    await drawer.getByRole('button', { name: /^保\s*存$/ }).click()
    const created = await createResp
    const createdData = await okData(created, '连接器创建（模板 spec 须过后端校验）')
    connId = createdData.id as number
    const sent = created.request().postDataJSON()
    expect(sent.spec.requestTemplate).toEqual({ body: { title: '{{title}}', content: '{{content}}' } })
    expect(Object.keys(sent.spec.parameterSchema.properties).sort()).toEqual(['content', 'title'])
    expect(sent.triggerType).toBe('EVENT')
    expect(sent.trigger).toMatchObject({ topic: 'openforge-notify', tag: 'notify.created', params: { source: 'e2e' } })
    await expect(drawer).toBeHidden({ timeout: 30_000 })

    const row = page.locator('tr', { hasText: code }).first()
    await expect(row).toBeVisible()
    await expect(row.getByText('DRAFT', { exact: true })).toBeVisible()
    await expect(row.getByText('HTTP/REST 接口')).toBeVisible()
    await expect(row.getByText('EVENT', { exact: true })).toBeVisible()

    // 试运行：界面里的模板原样成为出站 JSON 体（POST + application/json）
    await row.getByRole('button', { name: /测\s*试$/ }).click()
    const execModal = page.locator('.ant-modal:visible', { hasText: `执行：${name}` })
    await expect(execModal).toBeVisible()
    await execModal.locator('textarea').fill('{"title": "T-E2E", "content": "C-E2E"}')
    const testResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/${connId}/test`) && r.request().method() === 'POST')
    await execModal.getByRole('button', { name: /试运行（草稿语义）/ }).click()
    const tested = await okData(await testResp, '试运行')
    expect(tested.status).toBe('SUCCESS')
    expect(tested.httpStatus).toBe(200)
    await expect(execModal.getByText('SUCCESS', { exact: true })).toBeVisible()
    expect(echo.seen.map(seenJson)).toEqual([
      { method: 'POST', contentType: 'application/json', body: { title: 'T-E2E', content: 'C-E2E' } },
    ])
    await execModal.locator('.ant-modal-close').click()
    await expect(execModal).toBeHidden()

    // 编辑：spec 回显（URL/请求体模板/参数定义）+ 触发回显 + 改名保存后触发配置不丢
    await row.getByRole('button', { name: /编\s*辑$/ }).click()
    await expect(drawer.getByText(`编辑连接器：${name}`)).toBeVisible()
    await expect(urlInput).toHaveValue(url)
    await expect(bodyInput).toHaveValue(/"title": "\{\{title\}\}"/)
    await expect(paramInputs).toHaveCount(2)
    await expect(drawer.locator('.ant-select-selection-item', { hasText: '事件触发' })).toBeVisible()
    await expect(drawer.locator('.ant-select-selection-item', { hasText: 'openforge-notify' })).toBeVisible()
    await expect(drawer.locator('.ant-select-selection-item', { hasText: 'notify.created' })).toBeVisible()
    await drawer.getByLabel('名称', { exact: true }).fill(`${name}改`)
    const updateResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/${connId}`) && r.request().method() === 'PUT')
    await drawer.getByRole('button', { name: /^保\s*存$/ }).click()
    const updated = await updateResp
    await okData(updated, '连接器更新')
    const sentUpdate = updated.request().postDataJSON()
    expect(sentUpdate.triggerType).toBe('EVENT')
    expect(sentUpdate.trigger).toMatchObject({ topic: 'openforge-notify', tag: 'notify.created' })
    expect(sentUpdate.spec.requestTemplate).toEqual({ body: { title: '{{title}}', content: '{{content}}' } })
    await expect(drawer).toBeHidden({ timeout: 30_000 })
    await expect(row).toContainText(`${name}改`)
    await expect(row.getByText('EVENT', { exact: true })).toBeVisible()

    // 发布：生成 v1 快照；发布后行内「发布」消失、「停用」出现
    const publishResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/${connId}/publish`) && r.request().method() === 'POST')
    await row.getByRole('button', { name: /发\s*布$/ }).click()
    await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
    const published = await okData(await publishResp, '连接器发布')
    expect(published.version).toBe(1)
    await expect(row.getByText('PUBLISHED', { exact: true })).toBeVisible()
    await expect(row.getByText('v1', { exact: true })).toBeVisible()
    await expect(row.getByRole('button', { name: /发\s*布$/ })).toHaveCount(0)
    await expect(row.getByRole('button', { name: /停\s*用$/ })).toBeVisible()

    // 正式调用：按编码走已发布版本（第二次出站，入参不同）
    await row.getByRole('button', { name: /测\s*试$/ }).click()
    const invokeModal = page.locator('.ant-modal:visible', { hasText: `执行：${name}改` })
    await expect(invokeModal).toBeVisible()
    await invokeModal.locator('textarea').fill('{"title": "T2", "content": "C2"}')
    const invokeResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/invoke/${code}`) && r.request().method() === 'POST')
    await invokeModal.getByRole('button', { name: '正式调用' }).click()
    const invoked = await okData(await invokeResp, '正式调用')
    expect(invoked.status).toBe('SUCCESS')
    await expect(invokeModal.getByText('SUCCESS', { exact: true })).toBeVisible()
    expect(echo.seen.length).toBe(2)
    expect(seenJson(echo.seen[1])).toEqual({
      method: 'POST', contentType: 'application/json', body: { title: 'T2', content: 'C2' },
    })
    await invokeModal.locator('.ant-modal-close').click()
    await expect(invokeModal).toBeHidden()

    // 执行日志：试运行与正式调用各计一条（trigger=MANUAL / API），最新在前
    const logsResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/${connId}/exec-logs`) && r.request().method() === 'GET')
    await row.getByRole('button', { name: /日\s*志$/ }).click()
    const logs = await okData(await logsResp, '执行日志')
    expect(logs.list.map((l: { triggerType: string }) => l.triggerType)).toEqual(['API', 'MANUAL'])
    expect(logs.list.every((l: { status: string }) => l.status === 'SUCCESS')).toBe(true)
    const logsModal = page.locator('.ant-modal:visible', { hasText: '执行日志：' })
    await expect(logsModal.locator('tr', { hasText: 'SUCCESS' })).toHaveCount(2)
    await logsModal.locator('.ant-modal-close').click()
    await expect(logsModal).toBeHidden()

    // 清理：停用 → 删除（已发布不可直接删）
    const disableResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/${connId}/disable`) && r.request().method() === 'POST')
    await row.getByRole('button', { name: /停\s*用$/ }).click()
    await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
    await okData(await disableResp, '连接器停用')
    await expect(row.getByText('DISABLED', { exact: true })).toBeVisible()
    const deleteResp = page.waitForResponse(
      (r) => r.url().endsWith(`/connectors/${connId}`) && r.request().method() === 'DELETE')
    await row.locator('button.ant-btn-dangerous').click()   // 行内删除是图标按钮（accessible name=delete）
    await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
    expect((await deleteResp).status(), '连接器删除').toBe(200)
    await expect(page.locator('tr', { hasText: code })).toHaveCount(0)
    connId = 0   // 已清理——finally 不再重复发请求
  } finally {
    // 失败路径兜底清理：已建的连接器停用并删除——EVENT 触发的已发布连接器若留在本地 EVENT_BUS=1
    // 栈上，每条站内通知都会打向已关闭的回显端口持续进死信（成功路径已在用例内清理，此处幂等）
    if (connId) {
      const headers = { Authorization: `Bearer ${token}` }
      // 短超时：栈假死时别把原始断言失败拖成用例超时
      await page.request.post(`/api/v1/connectors/${connId}/disable`, { headers, timeout: 5000 }).catch(() => null)
      await page.request.delete(`/api/v1/connectors/${connId}`, { headers, timeout: 5000 }).catch(() => null)
    }
    await echo.close()   // 不关会让 worker 进程挂住
  }
})

test('骨架20：CRON 触发失败落死信 → 死信队列可见 → 重放（仍失败计次 / 目标恢复后转已恢复）→ 丢弃', async ({ page }) => {
  // CRON 调度按 30 秒周期重同步，发布后最坏约 35 秒才见首条死信（本机探针实测 17 秒）；之后每 5 秒一条
  test.setTimeout(180_000)
  const code = `${DLQ_CODE_PREFIX}${runSuffix()}`
  const name = `E2E定时死信${runSuffix()}`
  const port = await freePort()
  const url = `http://127.0.0.1:${port}/echo`
  let echo: { seen: Seen[]; close: () => Promise<void> } | null = null
  let connId = 0
  let token = ''
  try {
    await login(page)
    token = (await page.evaluate(() => localStorage.getItem('openforge_token'))) ?? ''
    await page.goto('/integration')
    await page.getByRole('button', { name: '新建连接器' }).click()
    const drawer = page.locator('.ant-drawer-content')
    await expect(drawer).toBeVisible()

    // 出站目标此刻无人监听：每次触发都因连接被拒落死信
    await drawer.getByLabel(/Code（租户内唯一/).fill(code)
    await drawer.getByLabel('名称', { exact: true }).fill(name)
    await drawer.getByLabel('URL', { exact: true }).fill(url)
    // 触发：定时触发，5 秒一次（Spring 6 段 cron，秒位至少 */n）
    await pickOption(page, drawer.locator('.ant-select', { hasText: '无（手动/API）' }).first(), '定时触发')
    await drawer.locator('.ant-form-item', { hasText: 'Cron（Spring 6 段' }).locator('input').fill('*/5 * * * * *')
    // 触发入参给齐模板占位用到的键：失败原因才是「连接被拒」，而不是渲染缺参
    await drawer.locator('.ant-card', { hasText: '触发（P2-2' }).locator('textarea').fill('{"title": "T", "content": "C"}')
    // 改触发方式后已填的连接参数不得被清空
    await expect(drawer.getByLabel('URL', { exact: true })).toHaveValue(url)
    const createResp = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/connectors') && r.request().method() === 'POST')
    await drawer.getByRole('button', { name: /^保\s*存$/ }).click()
    const created = await createResp
    connId = (await okData(created, '连接器创建')).id as number
    const sent = created.request().postDataJSON()
    expect(sent.triggerType).toBe('CRON')
    expect(sent.trigger).toMatchObject({ cron: '*/5 * * * * *', params: { title: 'T', content: 'C' } })
    await expect(drawer).toBeHidden({ timeout: 30_000 })

    const row = page.locator('.ant-tabs-tabpane-active tr', { hasText: code }).first()
    await expect(row).toBeVisible()
    await expect(row.getByText('CRON', { exact: true })).toBeVisible()
    const publishResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/${connId}/publish`) && r.request().method() === 'POST')
    await row.getByRole('button', { name: /发\s*布$/ }).click()
    await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
    await okData(await publishResp, '连接器发布')

    // 死信队列：进入 Tab 不自动拉取（页面设计），点刷新；调度重同步有延迟 → 轮询刷新直到首条可见
    await page.getByRole('tab', { name: '死信队列' }).click()
    const pane = page.locator('.ant-tabs-tabpane-active')
    // 限定在当前 Tab 面板内：页面最外层（「集成编排器」卡片）另有一个刷新连接器列表的按钮，按全页找会撞 strict mode
    const refresh = pane.locator('button', { has: page.locator('.anticon-reload') })
    const rowsOf = () => pane.locator('tbody tr.ant-table-row', { hasText: code })
    // 可展开表格的第一列是展开按钮：ID 在第二列、重试次数在第八列（按列取，别按文字——全新库里 ID 与重试次数可能都是 1）
    const idCell = 'td:nth-child(2)'
    const retryCell = 'td:nth-child(8)'
    const rowById = (id: string) => pane.locator('tbody tr.ant-table-row')
      .filter({ has: page.locator(idCell, { hasText: new RegExp(`^\\s*${id}\\s*$`) }) })
    await expect(async () => {
      await refresh.click()
      await expect(rowsOf().first()).toBeVisible({ timeout: 8_000 })   // 覆盖一个 cron 周期
    }).toPass({ timeout: 75_000 })
    const firstId = (await rowsOf().first().locator(idCell).textContent())?.trim() ?? ''
    expect(firstId, '死信行应带 ID').not.toBe('')
    const first = rowById(firstId)
    await expect(first.getByText('CRON', { exact: true })).toBeVisible()
    await expect(first.getByText('待重放', { exact: true })).toBeVisible()
    // 展开行：入参与失败原因可读（重放原样重投入参）
    await first.locator('.ant-table-row-expand-icon').click()
    await expect(pane.getByText(/入参（重放原样重投）：/)).toBeVisible()
    await expect(pane.getByText(/Connection refused/)).toBeVisible()

    // 重放①：目标仍不可达 → 仍失败，重试计次 +1，保持待重放
    const replay1 = page.waitForResponse(
      (r) => r.url().includes(`/connectors/dlq/${firstId}/replay`) && r.request().method() === 'POST')
    await first.getByRole('button', { name: /^重\s*放$/ }).click()
    const replayed1 = await okData(await replay1, '重放①')
    expect(replayed1).toMatchObject({ status: 'FAILED', retryCount: 1 })
    await expect(page.getByText(/重放仍失败（第 1 次），保持 PENDING\s*待处理/)).toBeVisible()
    await expect(first.getByText('待重放', { exact: true })).toBeVisible()
    await expect(first.locator(retryCell)).toHaveText(/^\s*1\s*$/)
    // 重放键回到干净状态：可点、键里没有转圈图标。转圈延迟 300ms 出——此前快操作（连接被拒时几十毫秒就返回）里
    // 立即出现又消失的加载图标会卡在离场态，图标留在键里、可访问名成了「loading 重 放」
    await expect(first.getByRole('button', { name: /^重\s*放$/ })).toBeEnabled()
    await expect(first.locator('.ant-btn-loading-icon, .anticon-loading'), '重放之后键里不留转圈图标').toHaveCount(0)

    // 目标恢复前还会有新的待重放行（每 5 秒一条）——丢弃那一步要用，等至少 2 条
    await expect(async () => {
      await refresh.click()
      await expect(rowsOf()).not.toHaveCount(0)
      expect(await rowsOf().count(), '等后续触发再落一条待重放').toBeGreaterThanOrEqual(2)
    }).toPass({ timeout: 30_000 })

    // 目标恢复：同一个端口起回显服务 → 重放②成功，记录转「已恢复」、离开待重放列表
    echo = await listenEcho(port)
    const replay2 = page.waitForResponse(
      (r) => r.url().includes(`/connectors/dlq/${firstId}/replay`) && r.request().method() === 'POST')
    await first.getByRole('button', { name: /^重\s*放$/ }).click()
    expect(await okData(await replay2, '重放②')).toMatchObject({ status: 'SUCCESS' })
    await expect(page.getByText(`重放成功（${code}），已标记 RESOLVED`)).toBeVisible()
    await expect(first).toHaveCount(0)
    // 回显服务收到的出站体 = 触发入参渲染出的模板（页面表单 → spec → 出站体）。
    // 注意这一条分不清「重放」与「定时触发」：目标恢复后定时触发也按同一份入参投递，「重放投的是死信里存的那份入参」
    // 目前没有自动化钉住（要让两者不同得改触发入参：停用 → 改 → 再发布，调度最坏 60 多秒才跟上）
    expect(seenJson(echo.seen[0]).body).toEqual({ title: 'T', content: 'C' })

    // 丢弃：另一条待重放 → 确认后离开待重放列表；「已丢弃」筛选下可见
    const victim = rowsOf().first()
    const victimId = (await victim.locator(idCell).textContent())?.trim() ?? ''
    expect(victimId).not.toBe('')
    const discardResp = page.waitForResponse(
      (r) => r.url().endsWith(`/connectors/dlq/${victimId}`) && r.request().method() === 'DELETE')
    await victim.getByRole('button', { name: /^丢\s*弃$/ }).click()
    await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
    await okData(await discardResp, '丢弃死信')
    await expect(page.getByText('已丢弃（保留记录供追溯）')).toBeVisible()
    await expect(rowById(victimId)).toHaveCount(0)

    await pickOption(page, pane.locator('.ant-select', { hasText: '待重放' }), '已丢弃')
    await expect(rowById(victimId).getByText('已丢弃', { exact: true })).toBeVisible()
    await pickOption(page, pane.locator('.ant-select', { hasText: '已丢弃' }), '已恢复')
    await expect(rowById(firstId).getByText('已恢复', { exact: true })).toBeVisible()

    // 清理：停用 → 删除（已发布不可直接删）；死信记录保留供追溯
    await page.getByRole('tab', { name: '连接器' }).click()
    const connRow = page.locator('.ant-tabs-tabpane-active tr', { hasText: code }).first()
    const disableResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/${connId}/disable`) && r.request().method() === 'POST')
    await connRow.getByRole('button', { name: /停\s*用$/ }).click()
    await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
    await okData(await disableResp, '连接器停用')
    const deleteResp = page.waitForResponse(
      (r) => r.url().endsWith(`/connectors/${connId}`) && r.request().method() === 'DELETE')
    await connRow.locator('button.ant-btn-dangerous').click()
    await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
    // 业务拒绝也是 HTTP 200：只看状态码的话，删除被拒时用例照过、兜底清理还被跳过
    await okData(await deleteResp, '连接器删除')
    connId = 0
  } finally {
    const headers = { Authorization: `Bearer ${token}` }
    if (connId) {
      await page.request.post(`/api/v1/connectors/${connId}/disable`, { headers, timeout: 5000 }).catch(() => null)
      await page.request.delete(`/api/v1/connectors/${connId}`, { headers, timeout: 5000 }).catch(() => null)
    }
    // 待重放的死信永不自动删（保留期只清终态）：把死信用例名下的待重放行扫掉（本轮的 + 上一轮收不掉的）
    if (token) await discardDeadLettersOfDeadLetterE2E(page, headers)
    await echo?.close()
  }
})
