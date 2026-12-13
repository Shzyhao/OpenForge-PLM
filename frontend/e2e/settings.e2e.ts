import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Locator, type Page, type Request, type Response, type Route } from '@playwright/test'
import { apiData, authHeaders, formItem, login, okData, optionTexts, pickOption, runSuffix } from './helpers'

/**
 * 凭据库 / AI 模型 e2e（#144 模式复制）：骨架8 只走了连接器主线，集成页的这两个 Tab——密文落库的两种形态——
 * 没有自动化覆盖。钉的是「写后不可读」这条契约在页面上确实成立：
 * - 凭据：新建 → 列表 / 接口都不回显凭据值；编辑时留空=不覆盖、填写则覆盖；附加信息可清空；删除。
 * - AI 模型：新建 → 测试连通 → 停用 / 启用 → 删除；保存的 key 加密落库、用时原样带出。
 * 两个列表都是服务端分页 + 关键字搜索（此前固定只取前 100 / 50 条），骨架19 钉分页、搜索与配置面板的远程搜索。
 *
 * 凭据值不回显，单看页面验不了「没被覆盖 / 已被覆盖」——用例经接口建一条引用该凭据的 HTTP 草稿连接器并试运行，
 * 看回显服务收到的出站请求头（凭据的值只在「用」的时候看得见）。
 * 出站目标是测试进程内起的回显服务（127.0.0.1 随机端口，零外部依赖；dev/CI 出站白名单含 127.0.0.1）。
 */

interface Seen { method?: string | undefined; url: string; headers: http.IncomingHttpHeaders }
interface Cred { id: number; credCode: string; credName: string }
interface CredPage { list: Cred[]; total: number }

const CRED_LIST = '/api/v1/connector-credentials'

async function startEcho(): Promise<{ port: number; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url ?? '', headers: req.headers })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"data":[{"id":"e2e-model"}]}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const modalTitled = (page: Page, title: string) =>
  page.locator('.ant-modal:visible').filter({ has: page.locator('.ant-modal-title', { hasText: title }) })

/** 按文案认本次弹出的确认气泡：上一个气泡可能还在淡出动画里（仍算 :visible），只按类名会命中两个。 */
const confirmBox = (page: Page, text: string) =>
  page.locator('.ant-popconfirm:visible').filter({ hasText: text })

const EDIT_CRED = 'button[title="编辑凭据（secret 留空=不覆盖）"]'

/** 当前激活的列表 Tab 面板（切走的面板仍挂载，页面级选择器会同时命中各 Tab 的表）。 */
const activePane = (page: Page) => page.locator('.ant-tabs-tabpane-active')

/**
 * 在列表 Tab 的搜索框里搜一个关键字，等服务端带着这个关键字的列表响应落定（搜索是服务端过滤的，
 * 不等这次响应，后面的断言可能落在上一次列表上）。
 */
async function searchList(page: Page, keyword: string, listPath: string): Promise<Response> {
  const searched = page.waitForResponse((r) => r.request().method() === 'GET'
    && r.url().includes(`${listPath}?`) && new URL(r.url()).searchParams.get('keyword') === keyword)
  const input = activePane(page).getByPlaceholder('按 Code / 名称搜索')
  await input.fill(keyword)
  await input.press('Enter')
  const resp = await searched
  expect(resp.status(), `搜索「${keyword}」应成功`).toBe(200)
  return resp
}

/** 表格数据行的第一列文字（antd 在 tbody 顶部有一行量尺寸用的空行，只取带 ant-table-row 的数据行）。 */
const firstColumn = (pane: Locator) =>
  pane.locator('tbody tr.ant-table-row td:first-child').allTextContents().then((ts) => ts.map((t) => t.trim()))

test('骨架18：凭据库——新建（密文落库、不回显）→ 编辑留空不覆盖 / 填写则覆盖 → 清空附加信息 → 删除；AI 模型——新建 → 测试连通 → 停用 / 启用 → 删除', async ({ page }) => {
  test.setTimeout(180_000)
  const sfx = runSuffix()
  const credCode = `e2e_cred_${sfx}`
  const credName = `E2E凭据${sfx}`
  const probeCode = `e2e_credprobe_${sfx}`
  const provCode = `e2e_prov_${sfx}`
  const provName = `E2E供应商${sfx}`
  const secret = `s3cr3t-${sfx}`
  const secret2 = `s3cr3t2-${sfx}`
  const apiKey = `sk-e2e-${sfx}`
  const extra = '{"headerName":"X-E2E-Key"}'
  await login(page)
  const headers = await authHeaders(page)
  const echo = await startEcho()
  let credId = 0
  let provId = 0
  let probeId = 0

  // 开头兜底：清掉历史失败轮次的残留——用例超时被中断时 finally 里的清理发不出去（页面上下文已被回收）；
  // 按完整前缀精确匹配本用例自己的编码（字符串 startsWith，不走 SQL 的 LIKE）
  const list = async (path: string, what: string) =>
    (await apiData(page, 'GET', `${path}?page=1&pageSize=200`, what, headers)).list as Array<Record<string, unknown>>
  for (const c of (await list('/api/v1/connectors', '查残留探针连接器'))
    .filter((r) => String(r.connCode).startsWith('e2e_credprobe_'))) {
    await page.request.post(`/api/v1/connectors/${c.id}/disable`, { headers, timeout: 5000 }).catch(() => null)
    await page.request.delete(`/api/v1/connectors/${c.id}`, { headers, timeout: 5000 }).catch(() => null)
  }
  const owned: Array<[string, string, string]> = [
    ['/api/v1/ai-providers', 'providerCode', 'e2e_prov_'],
    ['/api/v1/connector-credentials', 'credCode', 'e2e_cred_'],
  ]
  for (const [path, codeKey, prefix] of owned) {
    for (const r of (await list(path, '查残留')).filter((x) => String(x[codeKey]).startsWith(prefix))) {
      await page.request.delete(`${path}/${r.id}`, { headers, timeout: 5000 }).catch(() => null)
    }
  }

  try {
    // ================= 凭据库 =================
    await page.goto('/integration')
    await page.getByRole('tab', { name: '凭据库' }).click()
    const createBtn = page.getByRole('button', { name: /新建凭据$/ })
    await expect(createBtn).toBeEnabled()

    // 表单校验：Code 不合规则时点确定被拦下，不发请求
    let creates = 0
    const countCreate = (req: Request) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/v1/connector-credentials')) creates++
    }
    page.on('request', countCreate)
    await createBtn.click()
    const createModal = modalTitled(page, '新建凭据')
    await createModal.getByLabel('Code', { exact: true }).fill('BAD-CODE')
    await createModal.getByRole('button', { name: /^确\s*定$/ }).click()
    await expect(createModal.getByText('小写字母开头，仅小写字母/数字/下划线，3~64 位')).toBeVisible()
    expect(creates, '校验不过时不发请求').toBe(0)
    page.off('request', countCreate)

    // 新建：请求体原样是表单内容；保存后页面与列表接口都不出现凭据值
    await createModal.getByLabel('Code', { exact: true }).fill(credCode)
    await createModal.getByLabel('名称', { exact: true }).fill(credName)
    // 认证类型的选项集合 = 后端接受的集合（CredentialService：BEARER / BASIC / API_KEY_HEADER / JDBC_PASSWORD /
    // SMTP / WEBHOOK_SECRET）——两边各自扩展没人对齐，会留下「选了填完也存不上」的死选项
    const authSelect = formItem(createModal, '认证类型').locator('.ant-select')
    expect(await optionTexts(page, authSelect, createModal.locator('.ant-modal-title'))).toEqual([
      'Bearer Token', 'Basic（填 user:password）', 'API Key（自定义头）', '数据库密码（JDBC 连接器用）',
      'SMTP 密码（邮件连接器用）', 'Webhook 加签密钥（钉钉/飞书机器人）',
    ])
    await pickOption(page, authSelect, 'API Key（自定义头）')
    await createModal.getByLabel(/^凭据值/).fill(secret)
    await createModal.getByLabel(/^附加信息/).fill(extra)
    // 保存后页面会重拉列表：等这次重拉落定再找行——弹窗是先关、列表后到的，行数多时抢在重拉前翻页，翻的是旧列表
    const credListReloaded = page.waitForResponse(
      (r) => r.url().includes('/api/v1/connector-credentials?') && r.request().method() === 'GET')
    const createResp = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/connector-credentials') && r.request().method() === 'POST')
    await createModal.getByRole('button', { name: /^确\s*定$/ }).click()
    const created = await createResp
    expect(created.request().postDataJSON()).toMatchObject(
      { credCode, credName, authType: 'API_KEY_HEADER', secret, extra })
    credId = (await okData(created, '新建凭据')).id
    await expect(createModal).toBeHidden()
    await expect(page.getByText('凭据已创建（密文落库，不回显）')).toBeVisible()
    await credListReloaded
    // 搜索是服务端过滤的：按完整编码搜只命中这一条——列表改服务端分页后，新行靠搜索框定位
    await searchList(page, credCode, CRED_LIST)
    await expect(activePane(page).getByText('共 1 条')).toBeVisible()
    const credRow = activePane(page).locator('tbody tr.ant-table-row', { hasText: credCode }).first()
    await expect(credRow).toBeVisible()
    await expect(credRow).toContainText('API_KEY_HEADER')
    await expect(credRow).toContainText('X-E2E-Key')
    await expect(page.locator('body')).not.toContainText(secret)
    const credList = await apiData(page, 'GET', '/api/v1/connector-credentials?page=1&pageSize=100', '凭据列表', headers)
    const listed = (credList.list as Array<{ credCode: string; extra: string | null }>).find((c) => c.credCode === credCode)
    expect(listed, '新建的凭据应在列表里').toBeTruthy()
    expect(JSON.stringify(listed), '列表接口不回显凭据值').not.toContain(secret)
    expect(listed!.extra).toBe(extra)

    // 凭据的值只在「用」的时候看得见：经接口建一条引用它的 HTTP 草稿连接器，试运行看回显服务收到的出站请求头
    probeId = (await apiData(page, 'POST', '/api/v1/connectors', '建引用凭据的探针连接器', headers, {
      connCode: probeCode, connName: `E2E凭据探针${sfx}`, connType: 'HTTP_REST',
      spec: { schemaVersion: 1, method: 'GET', url: `http://127.0.0.1:${echo.port}/probe`, credentialRef: credCode },
    })).id
    const outbound = async () => {
      const before = echo.seen.length
      await apiData(page, 'POST', `/api/v1/connectors/${probeId}/test`, '试运行探针连接器', headers, { params: {} })
      expect(echo.seen.length, '试运行应恰好出站一次').toBe(before + 1)
      return echo.seen[echo.seen.length - 1]
    }
    /** 正式调用走已发布版本（未发布 / 已停用的本来就会被拒，且原因与凭据无关）。 */
    const invokeProbe = () => page.request.post(`/api/v1/connectors/invoke/${probeCode}`, { headers, data: {} })
    expect(await outbound(), '新建后：自定义头带保存的凭据值').toMatchObject(
      { method: 'GET', url: '/probe', headers: { 'x-e2e-key': secret } })

    // 编辑（只改名，凭据值留空）：其余字段回填、凭据值不回填；请求不带 secret，出站仍是原凭据值
    await credRow.locator(EDIT_CRED).click()
    const editModal = modalTitled(page, `编辑凭据：${credCode}`)
    await expect(editModal.getByLabel('名称', { exact: true })).toHaveValue(credName)
    await expect(editModal.getByLabel(/^凭据值/)).toHaveValue('')
    await expect(editModal.getByLabel(/^附加信息/)).toHaveValue(extra)
    await editModal.getByLabel('名称', { exact: true }).fill(`${credName}改`)
    const editResp = page.waitForResponse(
      (r) => r.url().endsWith(`/api/v1/connector-credentials/${credId}`) && r.request().method() === 'PUT')
    await editModal.getByRole('button', { name: /^确\s*定$/ }).click()
    const edited = await editResp
    expect(edited.request().postDataJSON(), '凭据值留空时不带 secret').not.toHaveProperty('secret')
    await okData(edited, '编辑凭据（只改名）')
    await expect(editModal).toBeHidden()
    await expect(page.getByText('凭据已更新（secret 留空则保持原密文）')).toBeVisible()
    await expect(credRow).toContainText(`${credName}改`)
    expect(await outbound(), '凭据值留空：原密文没被覆盖').toMatchObject({ headers: { 'x-e2e-key': secret } })

    // 编辑（填写新凭据值）：请求带新值，出站换成新凭据值；页面仍不回显（弹窗每次打开都不回填凭据值）
    await credRow.locator(EDIT_CRED).click()
    await expect(editModal.getByLabel('名称', { exact: true })).toHaveValue(`${credName}改`)
    await expect(editModal.getByLabel(/^凭据值/)).toHaveValue('')
    await editModal.getByLabel(/^凭据值/).fill(secret2)
    const rotateResp = page.waitForResponse(
      (r) => r.url().endsWith(`/api/v1/connector-credentials/${credId}`) && r.request().method() === 'PUT')
    await editModal.getByRole('button', { name: /^确\s*定$/ }).click()
    const rotated = await rotateResp
    expect(rotated.request().postDataJSON()).toMatchObject({ secret: secret2 })
    await okData(rotated, '编辑凭据（覆盖凭据值）')
    await expect(editModal).toBeHidden()
    expect(await outbound(), '填写则覆盖：出站带新凭据值').toMatchObject({ headers: { 'x-e2e-key': secret2 } })
    await expect(page.locator('body')).not.toContainText(secret2)

    // 清空附加信息：API_KEY_HEADER 的自定义头名放在这里，清空要真的存掉——出站不再带自定义头，回落到默认头
    await credRow.locator(EDIT_CRED).click()
    await expect(editModal.getByLabel(/^附加信息/)).toHaveValue(extra)   // 上一步只改了凭据值，附加信息还在
    await expect(editModal.getByLabel(/^凭据值/)).toHaveValue('')
    await editModal.getByLabel(/^附加信息/).fill('')
    const clearResp = page.waitForResponse(
      (r) => r.url().endsWith(`/api/v1/connector-credentials/${credId}`) && r.request().method() === 'PUT')
    await editModal.getByRole('button', { name: /^确\s*定$/ }).click()
    const cleared = await clearResp
    expect(cleared.request().postDataJSON(), '附加信息清空应随请求提交').toMatchObject({ extra: '' })
    await okData(cleared, '编辑凭据（清空附加信息）')
    await expect(editModal).toBeHidden()
    await expect(credRow).not.toContainText('X-E2E-Key')
    const noExtra = await outbound()
    expect(noExtra.headers['x-e2e-key'], '附加信息清空后不再带自定义头').toBeUndefined()
    expect(noExtra.headers['x-api-key'], '附加信息清空后回落到默认头').toBe(secret2)

    // 对照组：凭据还在时探针连接器可发布、发布后可正式调用（下文「删掉凭据后调用 / 再发布都被拒」的对照——
    // 未发布或已停用的连接器本来就会被拒，不立对照，拒绝可能只是被别的校验挡住）
    await apiData(page, 'POST', `/api/v1/connectors/${probeId}/publish`, '发布探针连接器', headers)
    expect(await okData(await invokeProbe(), '正式调用探针连接器')).toMatchObject({ status: 'SUCCESS', httpStatus: 200 })

    // 删除：二次确认文案点明后果
    await credRow.locator('button.ant-btn-dangerous').click()
    const credPop = confirmBox(page, '删除凭据？引用它的连接器将无法发布。')
    await expect(credPop).toBeVisible()
    const credDel = page.waitForResponse(
      (r) => r.url().endsWith(`/api/v1/connector-credentials/${credId}`) && r.request().method() === 'DELETE')
    await credPop.getByRole('button', { name: /^确\s*定$/ }).click()
    await okData(await credDel, '删除凭据')
    await expect(credRow).toHaveCount(0)
    credId = 0   // 已清理——finally 不再重复发请求
    // 确认文案说的「引用它的连接器将无法发布」要成立——已发布的那条同样用不了，失败与拒绝的原因都指向凭据
    const invokedJson = await (await invokeProbe()).json()
    expect(invokedJson.code, '凭据删除后引用它的已发布连接器不应还能调用').not.toBe(0)
    expect(invokedJson.message).toContain('凭据不存在')
    await apiData(page, 'POST', `/api/v1/connectors/${probeId}/disable`, '停用探针连接器', headers)
    const republish = await page.request.post(`/api/v1/connectors/${probeId}/publish`, { headers })
    const republishJson = await republish.json()
    expect(republishJson.code, '凭据删除后引用它的连接器不应还能发布').not.toBe(0)
    expect(republishJson.message).toContain('credentialRef 引用的凭据不存在')

    // ================= AI 模型 =================
    await page.getByRole('tab', { name: 'AI 模型' }).click()
    await page.getByRole('button', { name: /新建供应商$/ }).click()
    const provModal = modalTitled(page, '新建 AI 供应商')
    const baseUrl = `http://127.0.0.1:${echo.port}/v1`
    await provModal.getByLabel('Code', { exact: true }).fill(provCode)
    await provModal.getByLabel('名称', { exact: true }).fill(provName)
    await provModal.getByLabel('Base URL（OpenAI 兼容）').fill(baseUrl)
    await provModal.getByLabel(/^API Key/).fill(apiKey)
    await provModal.getByLabel('默认模型').fill('e2e-model')
    // 同上：保存后等列表重拉落定再找行（供应商按优先级升序，新行不一定在首页）
    const provListReloaded = page.waitForResponse(
      (r) => r.url().includes('/api/v1/ai-providers?') && r.request().method() === 'GET')
    const provResp = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/ai-providers') && r.request().method() === 'POST')
    await provModal.getByRole('button', { name: /^确\s*定$/ }).click()
    const provCreated = await provResp
    expect(provCreated.request().postDataJSON()).toMatchObject({
      providerCode: provCode, providerName: provName, baseUrl, apiKey,
      model: 'e2e-model', enabled: 1, priority: 100, timeoutMs: 60000,
    })
    provId = (await okData(provCreated, '新建 AI 供应商')).id
    await expect(provModal).toBeHidden()
    await expect(page.getByText('AI 供应商已创建（key 密文落库）')).toBeVisible()
    await provListReloaded
    // 同上：按完整编码搜只命中这一条
    await searchList(page, provCode, '/api/v1/ai-providers')
    await expect(activePane(page).getByText('共 1 条')).toBeVisible()
    const provRow = activePane(page).locator('tbody tr.ant-table-row', { hasText: provCode }).first()
    await expect(provRow).toBeVisible()
    await expect(provRow.locator('.ant-tag', { hasText: /^启用$/ })).toBeVisible()
    await expect(page.locator('body')).not.toContainText(apiKey)

    // 测试：后端代理 GET {baseUrl}/models，带保存时填的 key——保存的 key 解密后原样带出
    const testResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/ai-providers/${provId}/test`) && r.request().method() === 'POST')
    await provRow.getByRole('button', { name: /^测\s*试$/ }).click()
    expect(await okData(await testResp, '测试 AI 供应商')).toMatchObject({ status: 'SUCCESS', httpStatus: 200 })
    await expect(page.getByText(/^连通正常（200，\d+ms）$/)).toBeVisible()
    expect(echo.seen.filter((s) => s.url === '/v1/models')).toEqual([
      { method: 'GET', url: '/v1/models', headers: expect.objectContaining({ authorization: `Bearer ${apiKey}` }) },
    ])

    // 停用 / 启用：二次确认的文案要跟着按钮的动作走（点「启用」不该被问「停用后……」）
    const toggle = async (label: '停用' | '启用', confirmText: string) => {
      await provRow.getByRole('button', { name: new RegExp(`^${label[0]}\\s*${label[1]}$`) }).click()
      const box = confirmBox(page, confirmText)
      await expect(box).toBeVisible()
      const putResp = page.waitForResponse(
        (r) => r.url().includes(`/api/v1/ai-providers/${provId}`) && r.request().method() === 'PUT')
      await box.getByRole('button', { name: /^确\s*定$/ }).click()
      const put = await putResp
      await okData(put, `${label}供应商`)
      return put.request().postDataJSON()
    }
    expect(await toggle('停用', '停用后 ai-gateway 将跳过该供应商，确定？'), '启停只发 enabled').toEqual({ enabled: 0 })
    await expect(provRow.locator('.ant-tag', { hasText: /^停用$/ })).toBeVisible()
    expect(await toggle('启用', '启用后 ai-gateway 将恢复调用该供应商，确定？')).toEqual({ enabled: 1 })
    await expect(provRow.locator('.ant-tag', { hasText: /^启用$/ })).toBeVisible()

    // 删除
    await provRow.locator('button.ant-btn-dangerous').click()
    const delPop = confirmBox(page, '删除该供应商？')
    await expect(delPop).toBeVisible()
    const provDel = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/ai-providers/${provId}`) && r.request().method() === 'DELETE')
    await delPop.getByRole('button', { name: /^确\s*定$/ }).click()
    await okData(await provDel, '删除 AI 供应商')
    await expect(provRow).toHaveCount(0)
    provId = 0   // 已清理——finally 不再重复发请求
  } finally {
    // 失败路径兜底清理（成功路径已在用例内清理）：先删引用凭据的探针连接器（已发布的先停用），再删供应商与凭据
    if (probeId) {
      await page.request.post(`/api/v1/connectors/${probeId}/disable`, { headers, timeout: 5000 }).catch(() => null)
    }
    const leftovers: Array<[string, number]> = [
      ['/api/v1/connectors', probeId], ['/api/v1/ai-providers', provId], ['/api/v1/connector-credentials', credId],
    ]
    for (const [path, id] of leftovers) {
      if (id) await page.request.delete(`${path}/${id}`, { headers, timeout: 5000 }).catch(() => null)
    }
    await echo.close()   // 不关会让 worker 进程挂住
  }
})

test('骨架19：凭据库列表服务端分页——超过一页时总数与接口一致、能翻到第 2 页；搜索由服务端过滤（编码 / 名称）；连接器配置面板的凭据下拉按关键字远程搜索', async ({ page }) => {
  test.setTimeout(180_000)
  const sfx = runSuffix()
  const prefix = `e2e_pg_${sfx}_`
  const count = 12      // 列表每页 10 条：建 12 条才翻得动第二页（CI 每轮全新库，不依赖既有数据）
  await login(page)
  const headers = await authHeaders(page)
  const apiList = async (query: string) => apiData(page, 'GET', `${CRED_LIST}?${query}`, '凭据列表', headers) as Promise<CredPage>
  const created: number[] = []

  // 开头兜底：清掉历史失败轮次留下的同前缀凭据（用例超时被中断时 finally 的清理发不出去）
  for (const c of (await apiList('page=1&pageSize=200')).list.filter((x) => x.credCode.startsWith('e2e_pg_'))) {
    await page.request.delete(`${CRED_LIST}/${c.id}`, { headers, timeout: 5000 }).catch(() => null)
  }

  try {
    for (let i = 0; i < count; i++) {
      const c = await apiData(page, 'POST', CRED_LIST, `建分页凭据 ${i}`, headers, {
        credCode: `${prefix}${String(i).padStart(2, '0')}`,
        credName: i === 0 ? `E2E分页独名${sfx}` : `E2E分页${sfx}-${i}`,
        authType: 'BEARER', secret: `s3cr3t-pg-${i}`,
      }) as Cred
      created.push(c.id)
    }
    const first = await apiList('page=1&pageSize=10')
    const second = await apiList('page=2&pageSize=10')
    expect(first.total, '接口总数应不少于本轮建的条数').toBeGreaterThanOrEqual(count)
    const codesOf = (r: CredPage) => r.list.map((c) => c.credCode)

    await page.goto('/integration')
    await page.getByRole('tab', { name: '凭据库' }).click()
    const pane = activePane(page)
    // 总数来自接口——此前固定只取前 100 条再做客户端分页，表格底部显示的只是取回来的条数
    await expect(pane.getByText(`共 ${first.total} 条`)).toBeVisible()
    await expect.poll(() => firstColumn(pane)).toEqual(codesOf(first))

    // 翻到第 2 页：行换成接口第 2 页的内容
    const page2 = page.waitForResponse((r) => r.request().method() === 'GET'
      && r.url().includes(`${CRED_LIST}?`) && new URL(r.url()).searchParams.get('page') === '2')
    await pane.locator('.ant-pagination-item-2').click()
    expect((await page2).status(), '第 2 页应可取').toBe(200)
    await expect.poll(() => firstColumn(pane)).toEqual(codesOf(second))

    // 搜索由服务端过滤：按编码片段搜命中两条（_10 与 _11），id 倒序
    await searchList(page, `${prefix}1`, CRED_LIST)
    await expect(pane.getByText('共 2 条')).toBeVisible()
    await expect.poll(() => firstColumn(pane)).toEqual([`${prefix}11`, `${prefix}10`])

    // 按名称搜：这段文字只在一个名称上
    await searchList(page, `E2E分页独名${sfx}`, CRED_LIST)
    await expect(pane.getByText('共 1 条')).toBeVisible()
    await expect.poll(() => firstColumn(pane)).toEqual([`${prefix}00`])

    // 连接器配置面板的凭据下拉：输入即按关键字查列表接口（凭据库分页后，下拉不能再只拿页面的前 N 条）
    await page.getByRole('tab', { name: '连接器' }).click()
    await page.getByRole('button', { name: '新建连接器' }).click()
    const drawer = page.locator('.ant-drawer-content')
    await expect(drawer).toBeVisible()
    const credSelect = formItem(drawer, '认证凭据（可选）').locator('.ant-select')
    // 点选择器本体而不是输入框：已选中时，选中的文字盖在输入框上，点输入框会被它拦下
    const openPicker = () => credSelect.locator('.ant-select-selector').click()

    // 键入后立刻回车：搜索在途期间不给可选项。rc-select 在搜索词变化时把首项设为激活项——在途期间还摆着
    // 旧选项（未过滤的首页）的话，这一下回车选中的就是列表里最新的那条。把这次搜索的响应扣住 1.5 秒，
    // 回车一定落在「在途」里（不扣的话本机几十毫秒就落地，钉不到）；故意用搜不到的关键字
    const missKeyword = `${prefix}07zz`
    const isMissSearch = (url: URL) => url.pathname === CRED_LIST && url.searchParams.get('keyword') === missKeyword
    const hold = async (route: Route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue() }
    await page.route(isMissSearch, hold)
    await openPicker()
    await credSelect.locator('input').fill(missKeyword)
    await credSelect.locator('input').press('Enter')
    await expect(credSelect.locator('.ant-select-selection-item')).toHaveCount(0)
    await page.unroute(isMissSearch, hold)

    await openPicker()
    const pickerSearched = page.waitForResponse((r) => r.request().method() === 'GET'
      && r.url().includes(`${CRED_LIST}?`) && new URL(r.url()).searchParams.get('keyword') === `${prefix}07`)
    await credSelect.locator('input').fill(`${prefix}07`)
    const pickerJson = await (await pickerSearched).json()
    expect((pickerJson.data.list as Cred[]).map((c) => c.credCode), '下拉的搜索走列表接口、由服务端过滤')
      .toEqual([`${prefix}07`])
    await page.locator('.ant-select-dropdown:visible .ant-select-item-option', { hasText: `${prefix}07` }).click()
    await expect(credSelect.locator('.ant-select-selection-item'))
      .toHaveAttribute('title', `E2E分页${sfx}-7（${prefix}07）`)

    // 选中之后换个关键字再搜：新结果里没有已选的那条，选中项的标签要留着（不退化成裸编码）
    await openPicker()
    const nextSearched = page.waitForResponse((r) => r.request().method() === 'GET'
      && r.url().includes(`${CRED_LIST}?`) && new URL(r.url()).searchParams.get('keyword') === `${prefix}08`)
    await credSelect.locator('input').fill(`${prefix}08`)
    await nextSearched
    await expect(credSelect.locator('.ant-select-selection-item'))
      .toHaveAttribute('title', `E2E分页${sfx}-7（${prefix}07）`)
  } finally {
    for (const id of created) {
      await page.request.delete(`${CRED_LIST}/${id}`, { headers, timeout: 5000 }).catch(() => null)
    }
  }
})
