import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Locator, type Page, type Response } from '@playwright/test'
import { login, runSuffix } from './helpers'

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

/** 断言 JSON 端点 HTTP 200 且业务码为 0，返回 data（非 0/非 2xx 在此给出明确失败点而非 Modal 未关）。 */
async function okData(r: Response, what: string): Promise<any> {
  const text = await r.text()
  expect(r.status(), `${what} HTTP 应 200: ${text}`).toBe(200)
  const json = JSON.parse(text)
  expect(json.code, `${what} 业务码应为 0: ${text}`).toBe(0)
  return json.data
}

/** antd Select：mousedown 开下拉后点可见选项（actionability 不稳定；role=option 是屏外 aria 列表）。 */
async function pickOption(page: Page, selector: Locator, optionText: string | RegExp) {
  await selector.locator('.ant-select-selector').dispatchEvent('mousedown')
  await page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option',
    { hasText: optionText }).first().click()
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
