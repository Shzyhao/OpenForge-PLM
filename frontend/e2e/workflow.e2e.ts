import { expect, test, type Locator, type Page, type Response } from '@playwright/test'
import {
  apiData, authHeaders, closeDrawer, designerIn, login, nodeDrawer, nodeRect, okData, pickOption, runSuffix,
  waitMotionDone,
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
 * 骨架14b 接着验运行期那一半：部署校验只管发布那一刻，审批人在发布之后失效（角色停用）时，
 * 我的待办里点「通过」要被拒、提示点名下一节点与原因、任务还在、实例不动；角色恢复后同一个弹窗再点即通过。
 * 骨架14c 验审批交接：审批人账号停用（意味着进不来系统）时名下的审批要有交接人接手——停用时可选指定交接人
 * （名下待办改派并留痕、在途流程之后走到他这一步时任务直接派给交接人），重新启用撤销交接关系，
 * 停用时没指定的可在用户列表里补指定；名下还有未办结的审批时删除会先提醒，确认后照删（不拦）。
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

/** 提交时预检专用流程键：每轮在此键下多一个版本（复审的角色每轮新建，定义随之更新），不新占流程键。 */
const PRECHECK_KEY = 'e2e_precheck_flow'

test('骨架14b：提交时预检下一节点审批人——发布之后审批人失效，通过被拒、提示点名节点、任务还在；恢复后照常通过；定义体检把失效的节点提前列出来', async ({ page }) => {
  test.setTimeout(150_000)
  const suffix = runSuffix()
  await login(page)
  const headers = await authHeaders(page)
  // 开头兜底：清掉历史失败轮次留下的同前缀角色（每轮新建一个当「会失效的审批人」）
  for (const r of (await apiData(page, 'GET', '/api/v1/roles', '角色列表', headers))
    .filter((x: { roleCode: string }) => x.roleCode.startsWith('E2E_STALE_'))) {
    await page.request.delete(`/api/v1/roles/${r.id}`, { headers, timeout: 5000 }).catch(() => null)
  }
  const adminId = (await apiData(page, 'GET', '/api/v1/users/me', '当前用户', headers)).id as number
  const roleCode = `E2E_STALE_${suffix}`
  const role = await apiData(page, 'POST', '/api/v1/roles', '建角色', headers,
    { roleCode, roleName: `E2E失效审批人${suffix}`, description: 'e2e 提交时预检用' })

  // 初审 = admin 本人，复审 = 上面的角色。角色此刻启用着：部署校验照过，实例照常发起并停在初审
  await apiData(page, 'POST', '/api/v1/workflow/defs', '部署流程', headers, {
    defKey: PRECHECK_KEY, name: 'E2E提交时预检',
    definition: JSON.stringify({
      nodes: [
        { id: 'start', type: 'START' },
        { id: 'a1', type: 'APPROVAL', name: '初审', assignee: { type: 'USER', value: String(adminId) } },
        { id: 'a2', type: 'APPROVAL', name: '复审', assignee: { type: 'ROLE', value: roleCode } },
        { id: 'end', type: 'END' },
      ],
      edges: [{ from: 'start', to: 'a1' }, { from: 'a1', to: 'a2' }, { from: 'a2', to: 'end' }],
    }),
  })
  // 定义体检（只读接口，页面没有入口）：每个流程键最新一版的审批人现在都还有人能办时，不列问题
  const healthProblems = async () =>
    (await apiData(page, 'GET', '/api/v1/workflow/defs/health', '定义体检', headers))
      .find((h: { defKey: string }) => h.defKey === PRECHECK_KEY)?.problems
  expect(await healthProblems(), '审批人都可达时定义体检不应列问题').toEqual([])
  const instance = await apiData(page, 'POST', '/api/v1/workflow/instances', '发起实例', headers,
    { defKey: PRECHECK_KEY, bizType: 'E2E_PRECHECK', bizId: adminId, variables: {} })
  expect(instance.currentNode).toBe('a1')
  const task = (await apiData(page, 'GET', '/api/v1/workflow/tasks/my', '我的待办', headers))
    .find((t: { instanceId: number; nodeId: string }) => t.instanceId === instance.id && t.nodeId === 'a1')
  expect(task, '初审任务应派给 admin').toBeTruthy()

  // 发布之后审批人失效：复审的角色被停用——编码不再下发给成员，没人能认领
  await apiData(page, 'POST', `/api/v1/roles/${role.id}/disable`, '停用角色', headers)
  // 部署前校验只拦新部署——存量定义里的这一处，体检不改定义就能提前看到
  expect(await healthProblems(), '定义体检应点名审批人失效的节点').toEqual([`节点「复审」角色已停用: ${roleCode}`])

  await page.goto('/tasks')
  const item = page.locator('.ant-list-item', { hasText: `#${task.id}` })
  await expect(item).toBeVisible({ timeout: 30_000 })
  await item.getByRole('button', { name: /通\s*过$/ }).click()
  const modal = page.locator('.ant-modal:visible').filter({ hasText: `#${task.id}` })
  const isAct = (r: Response) =>
    r.url().includes(`/workflow/tasks/${task.id}/act`) && r.request().method() === 'POST'
  let actResp = page.waitForResponse(isAct)
  await page.locator('.ant-modal-footer').getByRole('button', { name: /通\s*过$/ }).click()
  const rejected = await (await actResp).json()
  expect(rejected.code, `审批人失效时通过应被拒: ${JSON.stringify(rejected)}`).toBe(3007)
  expect(rejected.message)
    .toBe(`下一节点的审批人现在没人能办理，无法通过：节点「复审」角色已停用: ${roleCode}`)
  await expect(page.getByText(new RegExp(`下一节点的审批人现在没人能办理.*${roleCode}`))).toBeVisible()
  // 什么都没动：弹窗不关、列表项还在、实例停在初审
  await expect(modal).toBeVisible()
  await expect(item).toBeVisible()
  const unchanged = await apiData(page, 'GET', `/api/v1/workflow/instances/${instance.id}`, '实例详情', headers)
  expect(unchanged.state).toBe('RUNNING')
  expect(unchanged.currentNode).toBe('a1')

  // 角色恢复启用：同一个弹窗再点通过 → 照常推进到复审
  await apiData(page, 'POST', `/api/v1/roles/${role.id}/enable`, '启用角色', headers)
  expect(await healthProblems(), '审批人恢复后定义体检不再列问题').toEqual([])
  actResp = page.waitForResponse(isAct)
  await page.locator('.ant-modal-footer').getByRole('button', { name: /通\s*过$/ }).click()
  const approved = await okData(await actResp, '恢复后通过')
  expect(approved.currentNode).toBe('a2')
  await expect(page.getByText('已通过')).toBeVisible()
  // 收尾：删掉本轮建的角色。实例停在复审等这个角色的成员——角色没有成员，这一单收不了尾（CI 每轮全新库）
  await page.request.delete(`/api/v1/roles/${role.id}`, { headers, timeout: 5000 }).catch(() => null)
})

/** 审批交接专用流程键：初审 = admin 本人，复审 = 本轮新建的用户（停用 / 交接都发生在复审之前）。 */
const HANDOVER_KEY = 'e2e_handover_flow'

test('骨架14c：审批交接——停用时指定交接人，名下待办改派、在途流程之后走到他这一步时派给交接人；重新启用撤销；停用时没指定的可在列表里补；名下有未办结的审批时删除会提醒、确认照删', async ({ page }) => {
  test.setTimeout(180_000)
  const suffix = runSuffix()
  await login(page)
  const headers = await authHeaders(page)
  const admin = await apiData(page, 'GET', '/api/v1/users/me', '当前用户', headers)
  const adminId = admin.id as number
  const adminLabel = admin.displayName ? `${admin.displayName}（${admin.username}）` : admin.username   // 交接人下拉里的选项
  // 开头兜底：清掉历史失败轮次留下的同前缀用户——先带交接人停用（名下待办转给 admin，不留在要删的人身上）、
  // 再启用（顺带撤销交接关系，不留孤儿交接行）、最后删
  for (const u of (await apiData(page, 'GET', '/api/v1/users?page=1&pageSize=50&username=e2e_hv_', '用户列表', headers))
    .list.filter((x: { username: string }) => x.username.startsWith('e2e_hv_'))) {
    await page.request.post(`/api/v1/users/${u.id}/disable`, { headers, data: { handoverUserId: adminId }, timeout: 10_000 })
      .catch(() => null)
    await page.request.post(`/api/v1/users/${u.id}/enable`, { headers, timeout: 10_000 }).catch(() => null)
    await page.request.delete(`/api/v1/users/${u.id}`, { headers, timeout: 5000 }).catch(() => null)
  }
  const username = `e2e_hv_leaver_${suffix}`
  const leaverId = (await apiData(page, 'POST', '/api/v1/users', '建用户', headers, {
    username, password: 'Probe12345', displayName: `交接探针${suffix}`, roleIds: [],
  })).id as number

  const pending = async () =>
    apiData(page, 'GET', `/api/v1/users/${leaverId}/handover-pending`, '名下没办完的事', headers)
  /** admin 的待办里，某个实例某个节点上的任务（不在就是 undefined——任务不在 admin 名下）。 */
  const myTask = async (instanceId: number, nodeId: string) =>
    (await apiData(page, 'GET', '/api/v1/workflow/tasks/my', '我的待办', headers))
      .find((t: { instanceId: number; nodeId: string }) => t.instanceId === instanceId && t.nodeId === nodeId)
  const start = async (bizId: number) => apiData(page, 'POST', '/api/v1/workflow/instances', '发起实例', headers,
    { defKey: HANDOVER_KEY, bizType: 'E2E_HANDOVER', bizId, variables: {} })
  const approve = async (instanceId: number, nodeId: string) => okData(await page.request.post(
    `/api/v1/workflow/tasks/${(await myTask(instanceId, nodeId))!.id}/act`, { headers, data: { action: 'APPROVE' } }), '通过')

  let deleted = false
  try {
    await apiData(page, 'POST', '/api/v1/workflow/defs', '部署流程', headers, {
      defKey: HANDOVER_KEY, name: 'E2E审批交接',
      definition: JSON.stringify({
        nodes: [
          { id: 'start', type: 'START' },
          { id: 'a1', type: 'APPROVAL', name: '初审', assignee: { type: 'USER', value: String(adminId) } },
          { id: 'a2', type: 'APPROVAL', name: '复审', assignee: { type: 'USER', value: String(leaverId) } },
          { id: 'end', type: 'END' },
        ],
        edges: [{ from: 'start', to: 'a1' }, { from: 'a1', to: 'a2' }, { from: 'a2', to: 'end' }],
      }),
    })
    const base = Date.now()
    const stuck = await start(base)       // 停在复审：待办挂在要停用的人名下
    await approve(stuck.id, 'a1')
    const running = await start(base + 1) // 停在初审：在途，之后会走到他这一步
    expect(await myTask(stuck.id, 'a2')).toBeUndefined()   // 此刻任务在复审人名下，admin 看不到

    await page.goto('/system/users')
    const search = page.getByPlaceholder('按用户名搜索')
    await search.fill(username)
    await search.press('Enter')
    const row = page.locator('tbody tr', { hasText: username })
    await expect(row).toBeVisible({ timeout: 30_000 })
    const isCall = (action: string) => (r: Response) =>
      r.url().includes(`/api/v1/users/${leaverId}/${action}`) && r.request().method() === 'POST'

    // ① 停用并指定交接人：弹窗先报出名下没办完的事（1 个待办、1 个在途流程），确认时带上交接人
    await row.getByRole('button', { name: /^停\s*用$/ }).click()
    const disableModal = page.locator('.ant-modal:visible').filter({ hasText: `停用用户 ${username}` })
    await expect(disableModal.locator('strong')).toHaveText(['1', '1'])
    await pickOption(page, disableModal.locator('.ant-select'), adminLabel)
    let resp = page.waitForResponse(isCall('disable'))
    await disableModal.locator('.ant-modal-footer').getByRole('button', { name: /^停\s*用$/ }).click()
    const disabled = await resp
    await okData(disabled, '停用并交接')
    expect(disabled.request().postDataJSON()).toEqual({ handoverUserId: adminId })
    await expect(page.getByText(`已停用，${adminLabel} 接手他名下的审批`)).toBeVisible()
    expect(await pending()).toMatchObject({ openTasks: 0, runningInstances: 1, handoverTo: adminId })
    // 名下待办改派给交接人，并留痕原审批人
    expect(await myTask(stuck.id, 'a2')).toMatchObject({ assigneeId: adminId, transferredFrom: leaverId })
    // 在途的那一单之后走到他这一步：任务直接派给交接人（预检按交接人查，不拦）
    await approve(running.id, 'a1')
    expect(await myTask(running.id, 'a2')).toMatchObject({ assigneeId: adminId, transferredFrom: leaverId })
    await approve(stuck.id, 'a2')
    await approve(running.id, 'a2')

    // ② 重新启用：交接关系撤销——之后的任务回到他本人
    resp = page.waitForResponse(isCall('enable'))
    await row.getByRole('button', { name: /^启\s*用$/ }).click()
    await okData(await resp, '启用')
    await expect.poll(async () => (await pending()).handoverTo).toBeNull()
    const back = await start(base + 2)
    await approve(back.id, 'a1')
    expect(await myTask(back.id, 'a2')).toBeUndefined()   // 回到复审人本人名下
    expect(await pending()).toMatchObject({ openTasks: 1, handoverTo: null })

    // ③ 停用时不指定交接人：只停用（不带请求体），待办留在停用的人名下；之后在列表里补指定
    resp = page.waitForResponse(isCall('disable'))
    await row.getByRole('button', { name: /^停\s*用$/ }).click()
    await disableModal.locator('.ant-modal-footer').getByRole('button', { name: /^停\s*用$/ }).click()
    const plain = await resp
    await okData(plain, '只停用')
    expect(plain.request().postData()).toBeNull()
    await expect.poll(async () => (await pending()).openTasks).toBe(1)
    expect((await pending()).handoverTo).toBeNull()

    await row.getByRole('button', { name: '指定交接人' }).click()
    const handoverModal = page.locator('.ant-modal:visible').filter({ hasText: `给 ${username} 指定交接人` })
    const confirmHandover = handoverModal.locator('.ant-modal-footer').getByRole('button', { name: '指定交接人' })
    await expect(confirmHandover).toBeDisabled()   // 没选人不给确认
    await pickOption(page, handoverModal.locator('.ant-select'), adminLabel)
    resp = page.waitForResponse(isCall('handover'))
    await confirmHandover.click()
    expect(await okData(await resp, '补指定交接人')).toMatchObject({ transferredTasks: 1 })
    await expect(page.getByText(`已交接给 ${adminLabel}：改派 1 个待办，0 个在途流程之后会派给交接人`)).toBeVisible()
    expect(await pending()).toMatchObject({ openTasks: 0, handoverTo: adminId })
    expect(await myTask(back.id, 'a2')).toMatchObject({ assigneeId: adminId, transferredFrom: leaverId })
    await approve(back.id, 'a2')

    // ④ 删除时提醒（用户定：提醒归提醒，确认要删照删）：启用后待办回到他本人名下，点删除弹窗先点名——确认后照删
    resp = page.waitForResponse(isCall('enable'))
    await row.getByRole('button', { name: /^启\s*用$/ }).click()
    await okData(await resp, '启用')
    await expect.poll(async () => (await pending()).handoverTo).toBeNull()
    const last = await start(base + 3)
    await approve(last.id, 'a1')                       // 停在复审：待办又回到他本人名下
    expect(await pending()).toMatchObject({ openTasks: 1, runningInstances: 0, handoverTo: null })

    await row.getByRole('button', { name: /^删\s*除$/ }).click()
    const deleteModal = page.locator('.ant-modal:visible').filter({ hasText: `删除用户 ${username}` })
    await expect(deleteModal.locator('strong')).toHaveText(['1'])   // 1 个未办理的待办；没有会走到他这一步的在途流程，就不提
    await expect(deleteModal.getByText(/个未办理的审批待办，删除后没有人能办，界面没有恢复入口。/)).toBeVisible()
    await expect(deleteModal.getByText('建议先停用并指定交接人，再删除。')).toBeVisible()
    // 等响应的 Promise 临点确认前再挂：挂早了，断言失败时它在后面超时拒绝，Playwright 当场判红并拆页面，finally 里的收尾请求发不出去
    const deleteDone = page.waitForResponse((r: Response) =>
      r.url().endsWith(`/api/v1/users/${leaverId}`) && r.request().method() === 'DELETE')
    await deleteModal.locator('.ant-modal-footer').getByRole('button', { name: '确认删除' }).click()
    await okData(await deleteDone, '删除用户')
    deleted = true
    await expect(page.getByText(`已删除 ${username}`)).toBeVisible()
    await expect(row).toHaveCount(0)                   // 列表刷新后这一行没了
    // 实例 last 停在复审等一个已删除的审批人：本地 dev 库里会留着（CI 每轮全新库），界面没有入口可收尾
  } finally {
    // 收尾：④ 之前失败（或没删成）——启用（顺带撤销交接关系，不留孤儿交接行）后删掉本轮建的用户；④ 已删过就不用管
    if (!deleted) {
      await apiData(page, 'POST', `/api/v1/users/${leaverId}/enable`, '启用', headers).catch(() => null)
      await page.request.delete(`/api/v1/users/${leaverId}`, { headers, timeout: 5000 }).catch(() => null)
    }
  }
})
