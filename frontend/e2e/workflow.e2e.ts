import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  apiData, authHeaders, closeDrawer, designerIn, login, nodeDrawer, nodeRect, okData, runSuffix, waitMotionDone,
} from './helpers'

/**
 * 流程定义设计器 e2e（v1.50 扩面，#144 模式复制）：「可视化设计 / JSON 源码」双模式部署这条链路里，
 * 只有把「画布 FlowDef ↔ JSON 文本 ↔ buildDeployDefinition ↔ 后端版本号」拼起来才能验的部分：
 * - 可视化与 JSON 两个方向的双向同步（画布改动进 JSON；JSON 进画布时无坐标定义要自动布局，非法 JSON 不切走）；
 * - 部署前客户端校验挡住空画布（不发请求），部署落库的版本号在既有最高版本上 +1；
 * - 行内「部署新版本」以既有版本为底、流程键不可改；「查看」只读预览还原节点名称与布局；
 * - 示例流程（新流程弹窗的默认画布）的审批人角色必须是现存的——角色编码失效时任务落到无人可见的候选组
 *   （ecr-review v1 角色 ADMIN→ADMINS 漂移同族）；
 * - 部署入口的审批人校验在服务端：角色编码 / 用户 id 写错时部署被拒、弹窗不关、提示带节点名，且不落新版本
 *   （客户端校验只镜像结构规则，存在性只有后端查得到）；被拒后确定键回到可点、可访问名回到「部署」。
 */

/** 固定流程键：部署即新版本且没有删除入口——每轮在此键下多两个版本，不新占流程键（v123 探针同款做法）。 */
const DEF_KEY = 'e2e_flow_designer'
const DEF_NAME = 'E2E设计器流程'

/** 部署弹窗（新建 = 「部署流程定义」，行内部署新版本 = 「部署新版本：<流程键>」）。 */
const deployModal = (page: Page) =>
  page.locator('.ant-modal:visible').filter({
    has: page.locator('.ant-modal-title', { hasText: /^部署(流程定义|新版本：.+)$/ }),
  })

/** 某个版本的那一行：同一流程键的多个版本都含流程键文字，再按版本 Tag 认（^v2$ 不吃 v12 / v20）。 */
const versionRow = (page: Page, version: number) =>
  page.locator('tbody tr', { hasText: DEF_KEY })
    .filter({ has: page.locator('.ant-tag', { hasText: new RegExp(`^v${version}$`) }) })

/** 节点标签文字：审批节点有「标签 + 副标题」两个 text（副标题是审批人摘要），取节点组内第一个。 */
const nodeLabel = (canvas: Locator, id: string) => canvas.locator(`g[data-node-id="${id}"] > text`).first()

/** 流程键当前最高版本（0 = 尚未部署）：列表接口就是页面表格的数据源。 */
async function maxVersion(page: Page, headers: Record<string, string>): Promise<number> {
  const defs = await apiData(page, 'GET', '/api/v1/workflow/defs', '流程定义列表', headers)
  return Math.max(0, ...defs.filter((d: { defKey: string }) => d.defKey === DEF_KEY)
    .map((d: { version: number }) => d.version))
}

/**
 * 各节点在画布上两两不重叠：无坐标的定义进画布后若全叠在原点，包围盒完全重合、只剩最后渲染的节点可见
 * （#94「节点全叠原点」同族——构建绿、DOM 里节点数也对，只有量包围盒才看得出来）。
 */
async function expectNodesSpread(canvas: Locator, ids: string[]) {
  const boxes: Array<[string, NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>]> = []
  for (const id of ids) {
    const box = await nodeRect(canvas, id).boundingBox()
    expect(box, `节点 ${id} 应可见且有包围盒`).not.toBeNull()
    boxes.push([id, box!])
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const [a, ba] = boxes[i]
      const [b, bb] = boxes[j]
      const apart = ba.x + ba.width <= bb.x || bb.x + bb.width <= ba.x
        || ba.y + ba.height <= bb.y || bb.y + bb.height <= ba.y
      expect(apart, `节点 ${a} 与 ${b} 不应重叠（都叠在原点 = 只剩一个可见）`).toBe(true)
    }
  }
}

/** 画布上点开节点改「节点名称」：属性抽屉即时写入节点（无需应用按钮），关抽屉等遮罩撤走。 */
async function renameNode(page: Page, canvas: Locator, id: string, name: string) {
  await nodeRect(canvas, id).click()
  const drawer = nodeDrawer(page)
  await expect(drawer).toBeVisible()
  await drawer.locator('label', { hasText: '节点名称' }).locator('input').fill(name)
  await closeDrawer(drawer)
  await expect(nodeLabel(canvas, id)).toHaveText(name)
}

test('骨架14：流程定义设计器——空画布不发请求 → JSON 源码往返（无坐标自动布局 / 非法 JSON 不切走）→ 审批人写错部署被拒 → 部署 → 部署新版本 → 只读预览', async ({ page }) => {
  test.setTimeout(150_000)
  const suffix = runSuffix()
  await login(page)
  const headers = await authHeaders(page)
  const v0 = await maxVersion(page, headers)
  const deploys: unknown[] = []   // 部署请求体：客户端校验挡住的那次不应出现在这里
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/v1/workflow/defs')) deploys.push(r.postDataJSON())
  })

  await page.goto('/workflow')
  await page.getByRole('button', { name: '部署新流程' }).click()
  let modal = deployModal(page)
  await expect(modal.locator('.ant-modal-title')).toHaveText('部署流程定义')
  await waitMotionDone(page)
  let canvas = designerIn(modal)
  // 示例流程进画布：开始 → 初审 → 结束；流程键 / 名称没填时部署不可点
  await expect(canvas.locator('rect[data-node-id]')).toHaveCount(3)
  await expect(nodeLabel(canvas, 'a1')).toHaveText('初审')
  await expectNodesSpread(canvas, ['start', 'a1', 'end'])   // 示例流程一进画布就该各就各位，不用先点「自动布局」
  const deployButton = modal.getByRole('button', { name: /^部\s*署$/ })
  await expect(deployButton).toBeDisabled()

  // 示例流程的审批人角色必须现存：按原样部署后，任务候选组就是这个角色编码
  await nodeRect(canvas, 'a1').click()
  const drawer = nodeDrawer(page)
  await expect(drawer).toBeVisible()
  const roleCodes = (await apiData(page, 'GET', '/api/v1/roles', '角色列表', headers))
    .map((r: { roleCode: string }) => r.roleCode)
  // 审批人类型下拉的已选项文字是「角色（角色编码）」，同样落在 label 里——按副标题文字精确认「角色编码」那个输入框
  const exampleRole = await drawer.locator('label')
    .filter({ has: page.locator('.ant-typography', { hasText: /^角色编码$/ }) })
    .locator('input').inputValue()
  expect(roleCodes, `示例流程审批人角色「${exampleRole}」应是现存角色编码`).toContain(exampleRole)
  await closeDrawer(drawer)

  // 空画布：工具栏提示待完善，部署被客户端校验拦下（报错、不发请求）
  await modal.getByRole('button', { name: '清空' }).click()
  await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /^确\s*定$/ }).click()
  await expect(canvas.locator('rect[data-node-id]')).toHaveCount(0)
  await expect(modal.getByText('1 项待完善（部署前校验）')).toBeVisible()
  await modal.getByPlaceholder('流程键（如 part-release）').fill(DEF_KEY)
  await modal.getByPlaceholder('流程名称').fill(DEF_NAME)
  await expect(deployButton).toBeEnabled()
  await deployButton.click()
  await expect(page.getByText('画布为空：请先添加节点')).toBeVisible()
  expect(deploys, '空画布的部署不应发请求').toHaveLength(0)

  // JSON 源码 → 可视化设计：页面说明写「x/y 为设计器布局坐标」（即可省略）——不带坐标的定义切回画布应各就各位
  const jsonBox = modal.locator('textarea:visible')
  const noCoords = JSON.stringify({
    nodes: [
      { id: 'start', type: 'START' },
      { id: 'a1', type: 'APPROVAL', name: '初审', assignee: { type: 'ROLE', value: 'ADMINS' } },
      { id: 'a2', type: 'APPROVAL', name: '复审', assignee: { type: 'ROLE', value: 'ADMINS' } },
      { id: 'end', type: 'END' },
    ],
    edges: [{ from: 'start', to: 'a1' }, { from: 'a1', to: 'a2' }, { from: 'a2', to: 'end' }],
  })
  const ids = ['start', 'a1', 'a2', 'end']
  await modal.getByRole('tab', { name: 'JSON 源码' }).click()
  await jsonBox.fill(noCoords)
  await modal.getByRole('tab', { name: '可视化设计' }).click()
  await expect(canvas.locator('rect[data-node-id]')).toHaveCount(4)
  await expectNodesSpread(canvas, ids)

  // 可视化设计 → JSON 源码：文本取自当前画布（节点改名要带过去）
  const firstName = `初审${suffix}`
  await renameNode(page, canvas, 'a1', firstName)
  await modal.getByRole('tab', { name: 'JSON 源码' }).click()
  await expect(jsonBox).toHaveValue(new RegExp(`"name": "${firstName}"`))

  // 非法 JSON：切不走，停在 JSON 源码并报错；改回合法后正常进画布
  await jsonBox.fill('{ "nodes": [')
  await modal.getByRole('tab', { name: '可视化设计' }).click()
  await expect(page.getByText(/JSON 解析失败/)).toBeVisible()
  await expect(jsonBox).toBeVisible()
  await expect(modal.getByRole('tab', { name: 'JSON 源码' })).toHaveAttribute('aria-selected', 'true')
  await jsonBox.fill(noCoords)
  await modal.getByRole('tab', { name: '可视化设计' }).click()
  await expect(canvas.locator('rect[data-node-id]')).toHaveCount(4)
  await expectNodesSpread(canvas, ids)

  // 审批人写错（服务端校验）：角色编码、用户 id 各写错一处 → 部署被拒、提示逐条带节点名、弹窗不关、不落新版本
  const badRole = `E2E_NO_SUCH_ROLE_${suffix}`
  const badUser = '999999999'
  await modal.getByRole('tab', { name: 'JSON 源码' }).click()
  await jsonBox.fill(JSON.stringify({
    nodes: [
      { id: 'start', type: 'START' },
      { id: 'a1', type: 'APPROVAL', name: '初审', assignee: { type: 'ROLE', value: badRole } },
      { id: 'a2', type: 'APPROVAL', name: '复审', assignee: { type: 'USER', value: badUser } },
      { id: 'end', type: 'END' },
    ],
    edges: [{ from: 'start', to: 'a1' }, { from: 'a1', to: 'a2' }, { from: 'a2', to: 'end' }],
  }))
  await modal.getByRole('tab', { name: '可视化设计' }).click()
  await expect(canvas.locator('rect[data-node-id]')).toHaveCount(4)
  const rejectedResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/workflow/defs') && r.request().method() === 'POST')
  await deployButton.click()
  const rejectedText = await (await rejectedResp).text()
  expect(JSON.parse(rejectedText).code, `审批人写错的部署应被拒: ${rejectedText}`).toBe(1000)
  expect(JSON.parse(rejectedText).message).toContain(`节点「初审」角色不存在: ${badRole}`)
  expect(JSON.parse(rejectedText).message).toContain(`节点「复审」用户不存在: ${badUser}`)
  await expect(page.getByText(new RegExp(`审批人校验未通过.*${badRole}`))).toBeVisible()
  await expect(modal).toBeVisible()
  expect(await maxVersion(page, headers), '被拒的部署不应落新版本').toBe(v0)
  // 被拒之后确定键回到可点、可访问名回到「部署」：服务端很快就拒时按钮的 loading 只亮一瞬，antd 加载图标的
  // 入场动画被打断后会停在离场态再也不退（节点常驻、可访问名一直是「loading 部 署」）——页面改成在途禁点 +
  // 延迟 300ms 出转圈；这一步按名字找按钮，图标不退就找不到（修复前循环 12 次红 10 次）
  await expect(deployButton).toBeEnabled()

  // 改回现存的审批人：照常部署。版本号 = 该流程键既有最高版本 + 1；落库定义即画布规范化结果
  await modal.getByRole('tab', { name: 'JSON 源码' }).click()
  await jsonBox.fill(noCoords)
  await modal.getByRole('tab', { name: '可视化设计' }).click()
  await expect(canvas.locator('rect[data-node-id]')).toHaveCount(4)
  const deployResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/workflow/defs') && r.request().method() === 'POST')
  await deployButton.click()
  const deployed = await okData(await deployResp, '流程定义部署')
  expect(deployed.defKey).toBe(DEF_KEY)
  expect(deployed.version).toBe(v0 + 1)
  expect(deployed.status).toBe('PUBLISHED')
  const saved = JSON.parse(deployed.definition)
  expect(saved.nodes.map((n: { name?: string }) => n.name ?? '')).toEqual(['', '初审', '复审', ''])
  expect(saved.nodes[1].assignee).toEqual({ type: 'ROLE', value: 'ADMINS' })
  expect(saved.edges).toEqual([{ from: 'start', to: 'a1' }, { from: 'a1', to: 'a2' }, { from: 'a2', to: 'end' }])
  await expect(modal).toBeHidden()
  await expect(versionRow(page, v0 + 1)).toBeVisible()

  // 行内「部署新版本」：以该版本为底，流程键不可改，部署出再 +1 的版本
  await versionRow(page, v0 + 1).getByText('部署新版本').click()
  modal = deployModal(page)
  await expect(modal.locator('.ant-modal-title')).toHaveText(`部署新版本：${DEF_KEY}`)
  await expect(modal.getByPlaceholder('流程键（如 part-release）')).toBeDisabled()
  await expect(modal.getByPlaceholder('流程键（如 part-release）')).toHaveValue(DEF_KEY)
  await expect(modal.getByPlaceholder('流程名称')).toHaveValue(DEF_NAME)
  await waitMotionDone(page)
  canvas = designerIn(modal)
  await expect(canvas.locator('rect[data-node-id]')).toHaveCount(4)
  await expectNodesSpread(canvas, ids)
  const secondName = `复审${suffix}`
  await renameNode(page, canvas, 'a2', secondName)
  const redeployResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/workflow/defs') && r.request().method() === 'POST')
  await modal.getByRole('button', { name: /^部\s*署$/ }).click()
  const redeployed = await okData(await redeployResp, '部署新版本')
  expect(redeployed.version).toBe(v0 + 2)
  expect(JSON.parse(redeployed.definition).nodes.map((n: { name?: string }) => n.name ?? ''))
    .toEqual(['', '初审', secondName, ''])
  await expect(modal).toBeHidden()
  await expect(versionRow(page, v0 + 2)).toBeVisible()
  await expect(versionRow(page, v0 + 1)).toBeVisible()   // 旧版本保留（在途实例按启动时快照执行）

  // 「查看」只读预览：标题带版本，画布还原最新版本的节点与布局，没有编辑工具栏
  await versionRow(page, v0 + 2).getByText('查看').click()
  const preview = page.locator('.ant-modal:visible').filter({
    has: page.locator('.ant-modal-title', { hasText: new RegExp(`^${DEF_KEY} v${v0 + 2} · ${DEF_NAME}$`) }),
  })
  await expect(preview).toBeVisible()
  await waitMotionDone(page)
  const viewCanvas = designerIn(preview)
  await expect(viewCanvas.locator('rect[data-node-id]')).toHaveCount(4)
  await expectNodesSpread(viewCanvas, ids)
  await expect(nodeLabel(viewCanvas, 'a2')).toHaveText(secondName)
  await expect(preview.getByText('新增：')).toHaveCount(0)
  await preview.getByRole('button', { name: /^关\s*闭$/ }).click()
  await expect(preview).toBeHidden()
})
