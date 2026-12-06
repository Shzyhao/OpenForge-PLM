import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { login, okData, optionTexts, pickOption, runSuffix } from './helpers'

/**
 * 编排画布 e2e（v1.48 扩面，#144 模式复制）：CHAIN 连接器「骨架创建 → 画布建模 → 保存为链 spec（schemaVersion=2）
 * → 整链试运行 → 步骤日志」这条链路里，只有把「画布 FlowDef → flowToChain → ChainExecutor → 各步骤出站请求」
 * 拼起来才能验的部分：
 * - 骨架11 主线：连线即执行顺序；未连入主线的步骤保存被拦；步骤面板「应用到步骤」才落进节点；
 *   上游步骤输出经 {{steps.<key>.body.<字段>}} 传给下游步骤的出站请求；画布有未保存修改时
 *   「整链试运行」的取消 / 存不下两条分支；Esc 不得关掉压在弹窗底下的画布；
 * - 骨架12 分支：橙色锚点拖出条件分支（SpEL 按上游步骤响应选路），命中跳过支路 / 未命中沿主线；
 *   连线抽屉改表达式后同样生效；已发布链的画布改动存不下，试运行被提示先停用；
 * - 骨架13 失败策略：步骤失败即停；勾选「失败时继续」后余下步骤照跑（整体仍 FAILED）；
 *   改了又还原不算未保存修改；画布有未保存修改时整链试运行须先保存（试运行执行的是服务端已保存的链），
 *   确认框保存在途时不给关。
 *
 * 出站目标是测试进程内起的回显服务（127.0.0.1 随机端口，零外部依赖；dev/CI 出站白名单含 127.0.0.1），
 * 响应体回带请求路径与解析后的请求体——下游步骤引用的就是这些字段，出站体按 JSON 语义比对。
 */

interface Seen {
  method?: string | undefined
  contentType?: string | undefined
  path: string
  body: string
}

interface Echo {
  port: number
  seen: Seen[]
  close: () => Promise<void>
}

async function startEcho(): Promise<Echo> {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.push({ method: req.method, contentType: req.headers['content-type'], path: req.url ?? '', body })
      let json: unknown = null
      try { json = body ? JSON.parse(body) : null } catch { json = null }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ echoed: true, path: req.url, json }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** 一个必然连不上的出站目标：先占一个端口再放掉（连接被拒，单次尝试即返回失败）。 */
function freedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })
}

/** 出站请求按 JSON 语义比对（对象键序不是契约）。 */
function seenJson(s: Seen) {
  let body: unknown = null
  try { body = JSON.parse(s.body) } catch { body = s.body }
  return { method: s.method, contentType: s.contentType, path: s.path, body }
}

const canvas = (page: Page) => page.locator('[data-testid="flow-designer"]')
/** 节点本体矩形：data-node-id 在 g/rect/text 上各有一份，rect 才是可点的节点主体 */
const nodeRect = (page: Page, id: string) => canvas(page).locator(`rect[data-node-id="${id}"]`)
/** 主线连线（key = e-<序号>-<from>-<to>，序号随连线增删变化，只认两端） */
const edge = (page: Page, from: string, to: string) =>
  canvas(page).locator(`path[data-edge-key$="-${from}-${to}"]`)
const canvasModalOf = (page: Page, name: string) => page.locator('.ant-modal:visible', { hasText: `编排：${name}` })
const testModalOf = (page: Page, name: string) => page.locator('.ant-modal:visible', { hasText: `整链试运行：${name}` })
const drawerTitled = (page: Page, title: string) =>
  page.locator('.ant-drawer-content').filter({
    has: page.locator('.ant-drawer-title', { hasText: new RegExp(`^${title}$`) }),
  })
const nodeDrawer = (page: Page) => drawerTitled(page, '节点属性')

async function center(locator: Locator): Promise<{ x: number; y: number }> {
  const box = await locator.boundingBox()
  expect(box, '元素应可见且有包围盒').not.toBeNull()
  return { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 }
}

/**
 * 等弹窗/抽屉的开合动画结束：动画期间节点包围盒被缩放，此刻算出的拖拽坐标会落空；
 * 关抽屉后遮罩的淡出动画期间，指针事件也会被遮罩吃掉。
 * antd 动作类形如 ant-zoom-enter / ant-fade-leave / ant-drawer-mask-motion-leave，动画结束移除。
 */
async function waitMotionDone(page: Page) {
  await page.waitForFunction(() => [...document.querySelectorAll('[class*="-leave"],[class*="-enter"],[class*="-appear"]')]
    .every((el) => !/\bant-[a-z-]+-(enter|leave|appear)\b/.test(el.getAttribute('class') ?? '')))
}

/** 从节点的连线锚点拖到目标节点本体：蓝色锚点 = 主线出边，橙色锚点 = 条件分支。 */
async function dragConnect(page: Page, from: string, to: string, via: 'main' | 'branch' = 'main') {
  const attr = via === 'branch' ? 'data-branch-handle-id' : 'data-handle-id'
  const handle = await center(canvas(page).locator(`circle[${attr}="${from}"]`))
  const target = await center(nodeRect(page, to))
  await page.mouse.move(handle.x, handle.y)
  await page.mouse.down()
  await page.mouse.move(target.x, target.y, { steps: 8 })
  await page.mouse.up()
}

/** 在画布上拖动节点：只改布局坐标——坐标随 spec 落库，所以同样算未保存修改。 */
async function dragNode(page: Page, id: string, dx: number, dy: number) {
  const at = await center(nodeRect(page, id))
  await page.mouse.move(at.x, at.y)
  await page.mouse.down()
  await page.mouse.move(at.x + dx, at.y + dy, { steps: 6 })
  await page.mouse.up()
}

/** 关属性抽屉：内容隐藏后遮罩还在淡出——等到动画结束，否则下一次指针操作落在遮罩上。 */
async function closeDrawer(drawer: Locator) {
  await drawer.locator('.ant-drawer-close').click()
  await expect(drawer).toBeHidden()
  await waitMotionDone(drawer.page())
}

/** antd Form.Item 按标签文字定位（Select 的 label 指向内部 input，按 item 容器定位最稳）。 */
const formItem = (scope: Locator, label: string | RegExp) =>
  scope.locator('.ant-form-item').filter({ has: scope.page().locator('.ant-form-item-label', { hasText: label }) })

interface StepForm {
  url: string
  method?: string
  body?: string
  /** 声明的参数（逐个打开「必填」） */
  params?: string[]
}

/** 画布上点开一个步骤节点 → 属性抽屉里配置 HTTP 步骤 → 「应用到步骤」→ 关抽屉。 */
async function configureStep(page: Page, key: string, step: StepForm) {
  await nodeRect(page, key).click()
  const drawer = nodeDrawer(page)
  await expect(drawer).toBeVisible()
  await expect(drawer.locator('code', { hasText: new RegExp(`^${key}$`) })).toBeVisible()
  if (step.method) await pickOption(page, formItem(drawer, 'Method').locator('.ant-select'), step.method)
  await drawer.getByLabel('URL', { exact: true }).fill(step.url)
  if (step.body !== undefined) await drawer.getByLabel(/请求体模板/).fill(step.body)
  const nameInputs = drawer.getByPlaceholder('参数名，如 materialNumber')
  for (const [i, name] of (step.params ?? []).entries()) {
    if (i >= await nameInputs.count()) await drawer.getByRole('button', { name: '添加参数' }).click()
    await nameInputs.nth(i).fill(name)
    await drawer.locator('.ant-switch').nth(i).click()   // 必填
  }
  await drawer.getByRole('button', { name: '应用到步骤' }).click()
  await closeDrawer(drawer)
}

/** 新建编排链后端落下的最小合法链（s1 占位步骤，URL 须用户必改）。 */
const SKELETON_SPEC = {
  schemaVersion: 2,
  steps: [{ key: 's1', type: 'HTTP_REST', spec: { schemaVersion: 1, method: 'GET', url: 'https://example.com/api' } }],
}

/** 新建编排链：配置抽屉选「编排链」类型保存 → 后端落骨架 → 随即进入画布（开始 → s1 → 结束）。 */
async function createChain(page: Page, code: string, name: string): Promise<{ connId: number; canvasModal: Locator }> {
  await page.goto('/integration')
  await page.getByRole('button', { name: '新建连接器' }).click()
  const drawer = page.locator('.ant-drawer-content')
  await pickOption(page, drawer.locator('.ant-select', { hasText: 'HTTP/REST 接口' }).first(), '编排链（多步骤）')
  await drawer.getByLabel(/Code（租户内唯一/).fill(code)
  await drawer.getByLabel('名称', { exact: true }).fill(name)
  const createResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/connectors') && r.request().method() === 'POST')
  await drawer.getByRole('button', { name: /^保\s*存$/ }).click()
  const created = await okData(await createResp, '编排链骨架创建')
  expect(created.connType).toBe('CHAIN')
  expect(created.spec).toEqual(SKELETON_SPEC)
  const canvasModal = canvasModalOf(page, name)
  await expect(canvasModal).toBeVisible()
  await waitMotionDone(page)
  await expect(canvas(page).locator('rect[data-node-id]')).toHaveCount(3)   // 开始 / s1 / 结束
  await expect(edge(page, '__start', 's1')).toHaveCount(1)
  await expect(edge(page, 's1', '__end')).toHaveCount(1)
  return { connId: created.id as number, canvasModal }
}

/** 画布保存：等 PUT 落定并断言成功，返回请求体（画布 → 链 spec 的契约断言用）。 */
async function saveChain(canvasModal: Locator, connId: number): Promise<any> {
  const page = canvasModal.page()
  const saveResp = page.waitForResponse(
    (r) => r.url().includes(`/connectors/${connId}`) && r.request().method() === 'PUT')
  await canvasModal.getByRole('button', { name: /^保\s*存$/ }).click()
  const saved = await saveResp
  await okData(saved, '编排链保存')
  await expect(canvasModal).toBeHidden({ timeout: 30_000 })
  return saved.request().postDataJSON()
}

/** 整链试运行弹窗里改入参并执行，等响应落定（此时各步出站请求已全部发出）。 */
async function runChain(page: Page, connId: number, testModal: Locator, params: Record<string, unknown>, what: string): Promise<any> {
  const resp = page.waitForResponse(
    (r) => r.url().includes(`/connectors/${connId}/test`) && r.request().method() === 'POST')
  await testModal.locator('textarea').fill(JSON.stringify(params))
  await testModal.getByRole('button', { name: /执\s*行$/ }).click()   // 图标按钮：accessible name 带图标前缀
  return okData(await resp, what)
}

/** 执行日志（最新在前）里每次执行各步的 [key, status] 序列。 */
async function stepSummaries(page: Page, token: string, connId: number): Promise<string[][][]> {
  const logs = await okData(await page.request.get(
    `/api/v1/connectors/${connId}/exec-logs?page=1&pageSize=10`,
    { headers: { Authorization: `Bearer ${token}` } }), '执行日志')
  return logs.list.map((l: { stepsJson: string }) =>
    JSON.parse(l.stepsJson).map((s: { key: string; status: string }) => [s.key, s.status]))
}

/** 行内：图标按钮删除（accessible name=delete），带 Popconfirm。 */
async function deleteRow(page: Page, connId: number, row: Locator) {
  const deleteResp = page.waitForResponse(
    (r) => r.url().endsWith(`/connectors/${connId}`) && r.request().method() === 'DELETE')
  await row.locator('button.ant-btn-dangerous').click()
  await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
  expect((await deleteResp).status(), '编排链删除').toBe(200)
}

/** 失败路径兜底清理：已发布不可直接删，先停用；成功路径已清理时此处幂等。 */
async function cleanupChain(page: Page, connId: number, token: string) {
  const headers = { Authorization: `Bearer ${token}` }
  // 短超时：栈假死时别把原始断言失败拖成用例超时
  await page.request.post(`/api/v1/connectors/${connId}/disable`, { headers, timeout: 5000 }).catch(() => null)
  await page.request.delete(`/api/v1/connectors/${connId}`, { headers, timeout: 5000 }).catch(() => null)
}

test('骨架11：编排画布主线建模——连线即顺序 → 步骤配置 → 保存为链 spec → 整链试运行上游输出传参 → 步骤日志', async ({ page }) => {
  const code = `e2e_chain_${runSuffix()}`
  const name = `E2E编排链${runSuffix()}`
  const echo = await startEcho()
  let connId = 0      // 失败路径兜底清理用（见 finally）
  let token = ''
  try {
    const base = `http://127.0.0.1:${echo.port}`
    await login(page)
    token = (await page.evaluate(() => localStorage.getItem('openforge_token'))) ?? ''
    const putBodies: unknown[] = []   // 画布保存请求（PUT）——验证「未连入主线不得保存」时没有请求发出
    page.on('request', (r) => {
      if (r.method() === 'PUT' && r.url().includes('/api/v1/connectors/')) putBodies.push(r.postDataJSON())
    })
    const { connId: id, canvasModal } = await createChain(page, code, name)
    connId = id
    const drawer = nodeDrawer(page)

    // 步骤面板：步骤类型只有链内支持的两型（后端 ChainSpecs 契约，多列的选项保存即被拒）；
    // 面板改动须「应用到步骤」才写入节点——常驻提示（骨架自带的 s1 已有占位 spec，同样要提示）
    await nodeRect(page, 's1').click()
    await expect(drawer).toBeVisible()
    expect(await optionTexts(page, drawer.locator('label', { hasText: '步骤类型' }).locator('.ant-select'),
      drawer.locator('.ant-drawer-title'))).toEqual(['HTTP/REST 接口', '数据库直连（只读）'])
    await expect(drawer).toContainText('面板修改后点击「应用到步骤」才写入节点；直接关闭抽屉不会保存')
    await closeDrawer(drawer)

    // 新增步骤：默认落在画布中心并自动选中（属性抽屉打开），此时尚未连入主线。
    // 画布上以 key 作显示名（与保存后回填一致；此前新增节点一律显示「步骤」，多个步骤无从区分）
    await canvasModal.getByRole('button', { name: /步\s*骤$/ }).click()
    await expect(drawer).toBeVisible()
    await expect(drawer.locator('code', { hasText: /^s2$/ })).toBeVisible()
    await expect(drawer).toContainText('尚未配置连接参数')
    await closeDrawer(drawer)
    await expect(canvas(page).locator('text[data-node-id="s2"]', { hasText: /^s2$/ })).toBeVisible()

    // 未连入主线的步骤：保存被拦在页面上（后端按主线序存 steps，连不上的节点保存后即丢失），且不发请求
    await canvasModal.getByRole('button', { name: /^保\s*存$/ }).click()
    await expect(page.locator('.ant-message')).toContainText('未连入主线')
    expect(putBodies, '未连入主线时不得发出保存请求').toEqual([])
    await expect(canvasModal).toBeVisible()

    // 画布有未保存修改时「整链试运行」执行的是已保存的链——先确认；取消则什么都不发生
    const confirm = page.locator('.ant-modal:visible', { hasText: '画布有未保存的修改' })
    const testModal = testModalOf(page, name)
    await canvasModal.getByRole('button', { name: /整链试运行$/ }).click()
    await expect(confirm).toBeVisible()
    await confirm.getByRole('button', { name: /^取\s*消$/ }).click()
    await expect(confirm).toBeHidden()
    await expect(testModal).toHaveCount(0)
    await expect(canvasModal).toBeVisible()
    // 确认「保存并试运行」却存不下（步骤未连入主线）：拦下后回到画布，不进试运行、不发请求
    await canvasModal.getByRole('button', { name: /整链试运行$/ }).click()
    await expect(confirm).toBeVisible()
    await confirm.getByRole('button', { name: '保存并试运行' }).click()
    await expect(confirm).toBeHidden()
    await expect(testModal).toHaveCount(0)
    expect(putBodies, '存不下时不得发出保存请求').toEqual([])
    await expect(canvasModal).toBeVisible()

    // 主线连线即执行顺序：s1 的出边改接 s2（原 s1→结束 被替换），s2 再接到结束
    await dragConnect(page, 's1', 's2')
    await expect(edge(page, 's1', 's2')).toHaveCount(1)
    await expect(edge(page, 's1', '__end')).toHaveCount(0)
    await dragConnect(page, 's2', '__end')
    await expect(edge(page, 's2', '__end')).toHaveCount(1)
    await expect(canvasModal.getByText('结构完整 ✓')).toBeVisible()   // 工具栏结构校验（部署前同款）

    // 步骤配置：s1 按入参下单；s2 引用 s1 的响应（上游输出传参）
    await configureStep(page, 's1', {
      method: 'POST', url: `${base}/orders`, body: '{"orderNo": "{{orderNo}}"}', params: ['orderNo'],
    })
    await configureStep(page, 's2', {
      url: `${base}/ship`, body: '{"orderNo": "{{orderNo}}", "upstreamPath": "{{steps.s1.body.path}}"}', params: ['orderNo'],
    })
    // 应用到步骤后，重新打开该节点应回显已应用的 spec（画布持有的是节点上的 stepSpec，不是面板表单）
    await nodeRect(page, 's2').click()
    await expect(drawer).toBeVisible()
    await expect(drawer.getByLabel('URL', { exact: true })).toHaveValue(`${base}/ship`)
    await expect(drawer.getByLabel(/请求体模板/)).toHaveValue(/"upstreamPath": "\{\{steps\.s1\.body\.path\}\}"/)
    await expect(drawer.getByPlaceholder('参数名，如 materialNumber')).toHaveValue('orderNo')
    await closeDrawer(drawer)

    // 保存：画布 → 链 spec（主线序 steps；每步是 v1 单步 spec；steps./params. 引用豁免参数声明）
    const sent = await saveChain(canvasModal, connId)
    expect(sent.connType).toBe('CHAIN')
    expect(sent.spec.schemaVersion).toBe(2)
    expect(sent.spec.steps.map((s: { key: string; type: string }) => [s.key, s.type]))
      .toEqual([['s1', 'HTTP_REST'], ['s2', 'HTTP_REST']])
    expect(sent.spec.steps[0].spec).toMatchObject({
      method: 'POST', url: `${base}/orders`,
      parameterSchema: { properties: { orderNo: { type: 'string' } }, required: ['orderNo'] },
      requestTemplate: { body: { orderNo: '{{orderNo}}' } },
    })
    expect(sent.spec.steps[1].spec).toMatchObject({
      method: 'POST', url: `${base}/ship`,
      requestTemplate: { body: { orderNo: '{{orderNo}}', upstreamPath: '{{steps.s1.body.path}}' } },
    })
    expect(sent.spec.branches).toBeUndefined()

    const row = page.locator('tr', { hasText: code }).first()
    await expect(row).toBeVisible()
    await expect(row.getByText('编排链（多步骤）')).toBeVisible()
    await expect(row.getByText('DRAFT', { exact: true })).toBeVisible()

    // 重新打开：保存的链 spec 回填成同一张图（节点数、主线连线）
    await row.getByRole('button', { name: /^编\s*排$/ }).click()
    await expect(canvasModal).toBeVisible()
    await waitMotionDone(page)
    await expect(canvas(page).locator('rect[data-node-id]')).toHaveCount(4)
    await expect(edge(page, '__start', 's1')).toHaveCount(1)
    await expect(edge(page, 's1', 's2')).toHaveCount(1)
    await expect(edge(page, 's2', '__end')).toHaveCount(1)
    await expect(canvasModal.getByText('结构完整 ✓')).toBeVisible()

    // 试运行弹窗刚打开的入场动画里按 Esc，不得关掉压在底下的画布（否则弹窗留下成为没有链的孤儿）。
    // Esc 落在入场动画的前后决定弹窗此刻开着还是已关——两种情况下画布都必须还在
    await canvasModal.getByRole('button', { name: /整链试运行$/ }).click()
    await page.keyboard.press('Escape')
    await waitMotionDone(page)
    await expect(canvasModal).toBeVisible()
    if (await testModal.isVisible()) {
      await testModal.locator('.ant-modal-close').click()
      await expect(testModal).toBeHidden()
    }

    // 整链试运行（画布未改动，直接进试运行）：s1 下单的响应路径被 s2 引用进自己的出站请求体；整体结果 = 末步响应
    await canvasModal.getByRole('button', { name: /整链试运行$/ }).click()
    await expect(testModal).toBeVisible()
    const tested = await runChain(page, connId, testModal, { orderNo: 'O-E2E-1' }, '整链试运行')
    expect(tested.status).toBe('SUCCESS')
    await expect(testModal.getByText('SUCCESS', { exact: true })).toBeVisible()
    // 两次出站按执行序：s2 的请求体里带着 s1 响应的 path
    expect(echo.seen.map(seenJson)).toEqual([
      { method: 'POST', contentType: 'application/json', path: '/orders', body: { orderNo: 'O-E2E-1' } },
      { method: 'POST', contentType: 'application/json', path: '/ship', body: { orderNo: 'O-E2E-1', upstreamPath: '/orders' } },
    ])
    // 整体结果是末步（s2）的响应：回显服务回带的 json 就是 s2 自己的出站体
    expect(JSON.parse(tested.body)).toEqual({
      echoed: true, path: '/ship', json: { orderNo: 'O-E2E-1', upstreamPath: '/orders' },
    })
    await expect(testModal.locator('pre')).toContainText('"path":"/ship"')
    await testModal.locator('.ant-modal-close').click()
    await expect(testModal).toBeHidden()

    // 执行日志：一条主日志 + 步骤摘要（两步各 SUCCESS，按执行序）
    await canvasModal.getByRole('button', { name: /^取\s*消$/ }).click()
    await expect(canvasModal).toBeHidden()
    const logsResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/${connId}/exec-logs`) && r.request().method() === 'GET')
    await row.getByRole('button', { name: /日\s*志$/ }).click()
    const logs = await okData(await logsResp, '执行日志')
    expect(logs.total).toBe(1)
    expect(logs.list[0]).toMatchObject({ status: 'SUCCESS', triggerType: 'MANUAL' })
    expect(await stepSummaries(page, token, connId)).toEqual([[['s1', 'SUCCESS'], ['s2', 'SUCCESS']]])
    const logsModal = page.locator('.ant-modal:visible', { hasText: '执行日志：' })
    await logsModal.locator('.ant-table-row-expand-icon').first().click()
    await expect(logsModal.locator('pre')).toContainText('"key":"s1"')
    await logsModal.locator('.ant-modal-close').click()
    await expect(logsModal).toBeHidden()

    // 清理：草稿链直接删除
    await deleteRow(page, connId, row)
    await expect(page.locator('tr', { hasText: code })).toHaveCount(0)
    connId = 0   // 已清理——finally 不再重复发请求
  } finally {
    if (connId) await cleanupChain(page, connId, token)
    await echo.close()   // 不关会让 worker 进程挂住
  }
})

test('骨架12：编排画布条件分支——分支锚点拖出 → 表达式 → 命中跳过支路 / 未命中沿主线 → 连线抽屉改表达式 → 发布 → 正式调用', async ({ page }) => {
  const code = `e2e_branch_${runSuffix()}`
  const name = `E2E分支链${runSuffix()}`
  const echo = await startEcho()
  let connId = 0
  let token = ''
  try {
    const base = `http://127.0.0.1:${echo.port}`
    // 分支表达式：按 s1 响应体里的订单号选路（SpEL，#steps.<key>.body.<字段>）
    const expr = "#steps.s1.body.json.orderNo == 'OK-1'"
    const exprFlipped = "#steps.s1.body.json.orderNo == 'NO-1'"
    await login(page)
    token = (await page.evaluate(() => localStorage.getItem('openforge_token'))) ?? ''
    const { connId: id, canvasModal } = await createChain(page, code, name)
    connId = id
    const drawer = nodeDrawer(page)

    // 两个新步骤都落在画布中心附近（随机偏移）互相叠压——自动布局把未连入主线的节点排到末层
    for (const key of ['s2', 's3']) {
      await canvasModal.getByRole('button', { name: /步\s*骤$/ }).click()
      await expect(drawer.locator('code', { hasText: new RegExp(`^${key}$`) })).toBeVisible()
      await closeDrawer(drawer)
    }
    await canvasModal.getByRole('button', { name: '自动布局' }).click()

    // 主线：开始 → s1 → s2 → s3 → 结束
    await dragConnect(page, 's1', 's2')
    await expect(edge(page, 's1', 's2')).toHaveCount(1)
    await dragConnect(page, 's2', 's3')
    await expect(edge(page, 's2', 's3')).toHaveCount(1)
    await dragConnect(page, 's3', '__end')
    await expect(edge(page, 's3', '__end')).toHaveCount(1)

    // 分支只能指向步骤节点：拖到「结束」被拒，不产生分支连线
    await dragConnect(page, 's1', '__end', 'branch')
    await expect(page.locator('.ant-message')).toContainText('分支只能指向步骤节点')
    await expect(canvas(page).locator('path[data-edge-key^="r-"]')).toHaveCount(0)

    // 条件分支：s1 的橙色锚点拖到 s3 → 分支表达式弹窗（目标以 key 显示；表达式标注在连线上）
    await dragConnect(page, 's1', 's3', 'branch')
    const ruleModal = page.locator('.ant-modal:visible', { hasText: '条件分支表达式' })
    await expect(ruleModal).toBeVisible()
    await expect(ruleModal).toContainText('目标：s3')
    await ruleModal.locator('input').fill(expr)
    await ruleModal.getByRole('button', { name: /^确\s*定$/ }).click()
    await expect(ruleModal).toBeHidden()
    await expect(canvas(page).locator('path[data-edge-key="r-s1-0"]')).toHaveCount(1)
    await expect(canvas(page).locator('text', { hasText: expr })).toBeVisible()
    // 确认表达式后该节点保持选中（属性抽屉打开）——关掉再继续
    await expect(drawer).toBeVisible()
    await closeDrawer(drawer)
    await expect(canvasModal.getByText('结构完整 ✓')).toBeVisible()

    // 步骤配置：s1 校验（响应回带订单号）→ s2 人工复核 → s3 发货
    await configureStep(page, 's1', {
      method: 'POST', url: `${base}/validate`, body: '{"orderNo": "{{orderNo}}"}', params: ['orderNo'],
    })
    await configureStep(page, 's2', {
      url: `${base}/review`, body: '{"orderNo": "{{orderNo}}", "reason": "manual review"}', params: ['orderNo'],
    })
    await configureStep(page, 's3', {
      url: `${base}/ship`, body: '{"orderNo": "{{orderNo}}"}', params: ['orderNo'],
    })

    // 保存：主线序 steps + branches（from/to/expr 与画布上一致）
    const sent = await saveChain(canvasModal, connId)
    expect(sent.spec.schemaVersion).toBe(2)
    expect(sent.spec.steps.map((s: { key: string }) => s.key)).toEqual(['s1', 's2', 's3'])
    expect(sent.spec.branches).toEqual([{ from: 's1', to: 's3', expr }])

    const row = page.locator('tr', { hasText: code }).first()
    await expect(row).toBeVisible()

    // 重新打开：分支连线与表达式标注回显
    await row.getByRole('button', { name: /^编\s*排$/ }).click()
    await expect(canvasModal).toBeVisible()
    await waitMotionDone(page)
    await expect(canvas(page).locator('path[data-edge-key="r-s1-0"]')).toHaveCount(1)
    await expect(canvas(page).locator('text', { hasText: expr })).toBeVisible()

    // 整链试运行 ×2：命中 → 跳到 s3（s2 支路跳过）；未命中且无默认分支 → 沿主线走完
    await canvasModal.getByRole('button', { name: /整链试运行$/ }).click()
    const testModal = testModalOf(page, name)
    await expect(testModal).toBeVisible()
    const hit = await runChain(page, connId, testModal, { orderNo: 'OK-1' }, '整链试运行（命中）')
    expect(hit.status).toBe('SUCCESS')
    expect(echo.seen.map((s) => s.path)).toEqual(['/validate', '/ship'])
    expect(JSON.parse(hit.body)).toEqual({ echoed: true, path: '/ship', json: { orderNo: 'OK-1' } })
    const miss = await runChain(page, connId, testModal, { orderNo: 'NO-1' }, '整链试运行（未命中）')
    expect(miss.status).toBe('SUCCESS')
    expect(echo.seen.slice(2).map((s) => s.path)).toEqual(['/validate', '/review', '/ship'])
    // 日志（最新在前）逐步摘要：两轮的执行路径不同
    expect(await stepSummaries(page, token, connId)).toEqual([
      [['s1', 'SUCCESS'], ['s2', 'SUCCESS'], ['s3', 'SUCCESS']],
      [['s1', 'SUCCESS'], ['s3', 'SUCCESS']],
    ])
    await testModal.locator('.ant-modal-close').click()
    await expect(testModal).toBeHidden()

    // 连线抽屉改表达式：点分支连线（标注自身不接事件，落点穿透到连线的透明命中区）
    const at = await center(canvas(page).locator('text', { hasText: expr }))
    await page.mouse.click(at.x, at.y)
    const edgeDrawer = drawerTitled(page, '连线')
    await expect(edgeDrawer).toBeVisible()
    await expect(edgeDrawer).toContainText(`条件分支：${expr}`)
    await expect(edgeDrawer.locator('input')).toHaveValue(expr)
    await edgeDrawer.locator('input').fill(exprFlipped)
    await closeDrawer(edgeDrawer)
    const resent = await saveChain(canvasModal, connId)
    expect(resent.spec.branches).toEqual([{ from: 's1', to: 's3', expr: exprFlipped }])

    // 改后的表达式生效：同一入参 NO-1 现在命中分支（s2 被跳过）
    await row.getByRole('button', { name: /^编\s*排$/ }).click()
    await expect(canvasModal).toBeVisible()
    await expect(canvas(page).locator('text', { hasText: exprFlipped })).toBeVisible()
    await canvasModal.getByRole('button', { name: /整链试运行$/ }).click()
    await expect(testModal).toBeVisible()
    expect((await runChain(page, connId, testModal, { orderNo: 'NO-1' }, '整链试运行（改表达式后）')).status).toBe('SUCCESS')
    expect(echo.seen.slice(5).map((s) => s.path)).toEqual(['/validate', '/ship'])
    await testModal.locator('.ant-modal-close').click()
    await expect(testModal).toBeHidden()
    await canvasModal.getByRole('button', { name: /^取\s*消$/ }).click()
    await expect(canvasModal).toBeHidden()

    // 发布 → 正式调用（按编码走已发布版本，同样按分支选路）
    const publishResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/${connId}/publish`) && r.request().method() === 'POST')
    await row.getByRole('button', { name: /发\s*布$/ }).click()
    await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
    expect((await okData(await publishResp, '编排链发布')).version).toBe(1)
    await expect(row.getByText('PUBLISHED', { exact: true })).toBeVisible()
    await row.getByRole('button', { name: /测\s*试$/ }).click()
    const invokeModal = page.locator('.ant-modal:visible', { hasText: `执行：${name}` })
    await expect(invokeModal).toBeVisible()
    await invokeModal.locator('textarea').fill('{"orderNo": "NO-1"}')
    const invokeResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/invoke/${code}`) && r.request().method() === 'POST')
    await invokeModal.getByRole('button', { name: '正式调用' }).click()
    expect((await okData(await invokeResp, '正式调用')).status).toBe('SUCCESS')
    expect(echo.seen.slice(7).map((s) => s.path)).toEqual(['/validate', '/ship'])
    await invokeModal.locator('.ant-modal-close').click()
    await expect(invokeModal).toBeHidden()

    // 已发布链的画布改动存不上（后端拒绝，须先停用）：有未保存修改时不提供「保存并试运行」，直接说明
    await row.getByRole('button', { name: /^编\s*排$/ }).click()
    await expect(canvasModal).toBeVisible()
    await waitMotionDone(page)
    await dragNode(page, 's1', -40, 60)   // 按下即选中：属性抽屉随之打开，先关掉才能点页脚
    await closeDrawer(drawer)
    await canvasModal.getByRole('button', { name: /整链试运行$/ }).click()
    await expect(page.locator('.ant-message')).toContainText('已发布的编排链不能保存修改')
    await expect(page.locator('.ant-modal:visible', { hasText: '画布有未保存的修改' })).toHaveCount(0)
    await expect(testModal).toHaveCount(0)
    await canvasModal.getByRole('button', { name: /^取\s*消$/ }).click()
    await expect(canvasModal).toBeHidden()

    // 「已发布」以进画布时取回的最新详情为准，不是列表行快照：别处刚把链停用、本页列表还没刷新时，
    // 有未保存修改的试运行应照常走「保存并试运行」
    await okData(await page.request.post(`/api/v1/connectors/${connId}/disable`,
      { headers: { Authorization: `Bearer ${token}` } }), '编排链停用（接口）')
    await expect(row.getByText('PUBLISHED', { exact: true })).toBeVisible()   // 本页列表仍是旧状态
    await row.getByRole('button', { name: /^编\s*排$/ }).click()
    await expect(canvasModal).toBeVisible()
    await waitMotionDone(page)
    await dragNode(page, 's1', -40, -60)
    await closeDrawer(drawer)
    await canvasModal.getByRole('button', { name: /整链试运行$/ }).click()
    const confirm = page.locator('.ant-modal:visible', { hasText: '画布有未保存的修改' })
    await expect(confirm).toBeVisible()
    await confirm.getByRole('button', { name: /^取\s*消$/ }).click()
    await expect(confirm).toBeHidden()
    await canvasModal.getByRole('button', { name: /^取\s*消$/ }).click()
    await expect(canvasModal).toBeHidden()

    // 执行日志：4 条（API 1 + MANUAL 3），最新在前
    const logsResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/${connId}/exec-logs`) && r.request().method() === 'GET')
    await row.getByRole('button', { name: /日\s*志$/ }).click()
    const logs = await okData(await logsResp, '执行日志')
    expect(logs.list.map((l: { triggerType: string; status: string }) => [l.triggerType, l.status])).toEqual([
      ['API', 'SUCCESS'], ['MANUAL', 'SUCCESS'], ['MANUAL', 'SUCCESS'], ['MANUAL', 'SUCCESS'],
    ])
    const logsModal = page.locator('.ant-modal:visible', { hasText: '执行日志：' })
    await logsModal.locator('.ant-modal-close').click()
    await expect(logsModal).toBeHidden()

    // 清理：链已在上面经接口停用（已停用可直接删）——刷新列表后删除
    const reloadResp = page.waitForResponse(
      (r) => r.url().includes('/api/v1/connectors?') && r.request().method() === 'GET')
    await page.getByRole('button', { name: /^reload$/ }).click()
    await reloadResp
    await expect(row.getByText('DISABLED', { exact: true })).toBeVisible()
    await deleteRow(page, connId, row)
    await expect(page.locator('tr', { hasText: code })).toHaveCount(0)
    connId = 0
  } finally {
    if (connId) await cleanupChain(page, connId, token)
    await echo.close()
  }
})

test('骨架13：编排画布失败策略——步骤失败即停 → 勾选「失败时继续」余下步骤照跑 → 未保存修改下试运行须先保存', async ({ page }) => {
  const code = `e2e_fail_${runSuffix()}`
  const name = `E2E失败策略${runSuffix()}`
  const echo = await startEcho()
  let connId = 0
  let token = ''
  try {
    const base = `http://127.0.0.1:${echo.port}`
    const dead = `http://127.0.0.1:${await freedPort()}/down`
    await login(page)
    token = (await page.evaluate(() => localStorage.getItem('openforge_token'))) ?? ''
    const { connId: id, canvasModal } = await createChain(page, code, name)
    connId = id
    const drawer = nodeDrawer(page)

    // 新增 s2 接在 s1 之后（s1 → s2 → 结束）
    await canvasModal.getByRole('button', { name: /步\s*骤$/ }).click()
    await expect(drawer.locator('code', { hasText: /^s2$/ })).toBeVisible()
    await closeDrawer(drawer)
    await dragConnect(page, 's1', 's2')
    await expect(edge(page, 's1', 's2')).toHaveCount(1)
    await dragConnect(page, 's2', '__end')
    await expect(edge(page, 's2', '__end')).toHaveCount(1)

    // s1 指向必然连不上的地址；s2 正常出站
    await configureStep(page, 's1', {
      method: 'POST', url: dead, body: '{"orderNo": "{{orderNo}}"}', params: ['orderNo'],
    })
    await configureStep(page, 's2', {
      url: `${base}/ship`, body: '{"orderNo": "{{orderNo}}"}', params: ['orderNo'],
    })
    const sent = await saveChain(canvasModal, connId)
    expect(sent.spec.steps[0].continueOnError).toBeUndefined()

    const row = page.locator('tr', { hasText: code }).first()
    await row.getByRole('button', { name: /^编\s*排$/ }).click()
    await expect(canvasModal).toBeVisible()

    // 改了又还原不算未保存修改：勾选再取消「失败时继续」，落库内容没变——试运行直接进，不弹确认
    await nodeRect(page, 's1').click()
    await expect(drawer).toBeVisible()
    await drawer.locator('input[type="checkbox"]').check()
    await drawer.locator('input[type="checkbox"]').uncheck()
    await closeDrawer(drawer)
    const confirm = page.locator('.ant-modal:visible', { hasText: '画布有未保存的修改' })
    const testModal = testModalOf(page, name)
    await canvasModal.getByRole('button', { name: /整链试运行$/ }).click()
    await expect(testModal).toBeVisible()   // 走的是不弹确认的分支（弹了确认会直接 return，试运行弹窗不会开）
    await expect(confirm).toHaveCount(0)

    // 默认 fail-fast：s1 失败即停，s2 不执行（没有第二次出站）
    const halted = await runChain(page, connId, testModal, { orderNo: 'F-1' }, '整链试运行（失败即停）')
    expect(halted.status).toBe('FAILED')
    expect(halted.error).toMatch(/上游调用失败/)
    await expect(testModal.getByText('FAILED', { exact: true })).toBeVisible()
    expect(echo.seen).toHaveLength(0)
    expect(await stepSummaries(page, token, connId)).toEqual([[['s1', 'FAILED']]])
    await testModal.locator('.ant-modal-close').click()
    await expect(testModal).toBeHidden()

    // 勾选「本步失败时继续执行后续步骤」：画布随即有未保存修改
    await nodeRect(page, 's1').click()
    await expect(drawer).toBeVisible()
    await drawer.locator('input[type="checkbox"]').check()
    await closeDrawer(drawer)

    // 有未保存修改时整链试运行：试运行执行的是服务端已保存的链——先确认保存，再按画布当前内容试
    await canvasModal.getByRole('button', { name: /整链试运行$/ }).click()
    await expect(confirm).toBeVisible()
    const saveResp = page.waitForResponse(
      (r) => r.url().includes(`/connectors/${connId}`) && r.request().method() === 'PUT')
    await confirm.getByRole('button', { name: '保存并试运行' }).click()
    const saved = await saveResp
    await okData(saved, '保存并试运行')
    expect(saved.request().postDataJSON().spec.steps[0].continueOnError).toBe(true)
    await expect(confirm).toBeHidden()
    await expect(testModal).toBeVisible()

    // 失败步不再截断链：s2 照跑并成功出站，整体仍记 FAILED（取首个失败步）
    const continued = await runChain(page, connId, testModal, { orderNo: 'F-2' }, '整链试运行（失败继续）')
    expect(continued.status).toBe('FAILED')
    expect(echo.seen.map(seenJson)).toEqual([
      { method: 'POST', contentType: 'application/json', path: '/ship', body: { orderNo: 'F-2' } },
    ])
    expect(await stepSummaries(page, token, connId)).toEqual([
      [['s1', 'FAILED'], ['s2', 'SUCCESS']],
      [['s1', 'FAILED']],
    ])
    // 经确认框打开的试运行弹窗关闭后，焦点须回到画布页脚的「整链试运行」：弹窗库记下的「打开前元素」是
    // 那时还在离场的确认框确定键，不接手的话焦点落空到页面本体——之后 Esc 关不掉画布
    const focusedButton = () => page.evaluate(() =>
      document.activeElement?.closest('button')?.textContent?.trim() ?? '')
    await testModal.locator('.ant-modal-close').click()
    await expect(testModal).toBeHidden()
    await expect.poll(focusedButton).toBe('整链试运行')
    // 保存后画布不再有未保存修改：再点试运行直接进试运行弹窗
    await canvasModal.getByRole('button', { name: /整链试运行$/ }).click()
    await expect(testModal).toBeVisible()
    await testModal.locator('.ant-modal-close').click()
    await expect(testModal).toBeHidden()
    await expect.poll(focusedButton).toBe('整链试运行')
    // 焦点在画布内：Esc 关得掉画布
    await page.keyboard.press('Escape')
    await expect(canvasModal).toBeHidden()

    // 清理：草稿链直接删除
    await deleteRow(page, connId, row)
    await expect(page.locator('tr', { hasText: code })).toHaveCount(0)
    connId = 0
  } finally {
    if (connId) await cleanupChain(page, connId, token)
    await echo.close()
  }
})
