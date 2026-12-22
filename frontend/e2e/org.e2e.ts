import { expect, test, type Page } from '@playwright/test'
import { apiData, authHeaders, formItem, login, pickOption, runSuffix } from './helpers'

/**
 * 机构管理（组织架构）e2e（#144 模式复制）——此前没有任何自动化覆盖。
 * 页面唯一的复杂控件是组织树：vitest 的 jsdom 里 antd Tree 的虚拟列表零高度、一个节点都不渲染，
 * 「选中节点 → 操作 → 树更新」这条主线只能在真浏览器里验。钉的是：
 * - 建根组织 / 建子组织 → 树上出现（子节点要展开父节点才渲染）；
 * - 重命名 → 树节点标题与右侧「成员」卡片标题一起变（选中节点要跟着刷新）；
 * - 有子组织时删除被拒（点名原因），两个节点都还在；
 * - 挂入用户 → 成员表出现、接口侧该用户的 orgId 指向所选组织；用户改挂到子组织后，父组织要勾「含下级」才看得到；
 *   移出组织 → 接口侧清空；
 * - 逐个删除后树上不再有、右侧操作按钮收起。
 * 组织与用户都带本轮前缀；开头兜底与 finally 都经接口清理（用例超时中断时页面上下文已回收，finally 里的清理发不出去）。
 */

const ORG_PREFIX = 'E2E_ORG_'
const USER_PREFIX = 'e2e_orguser_'

interface OrgNode { id: number; orgCode: string; orgName: string; children?: OrgNode[] }
interface OrgUser { id: number; username: string }

const modalTitled = (page: Page, title: string | RegExp) =>
  page.locator('.ant-modal:visible').filter({ has: page.locator('.ant-modal-title', { hasText: title }) })

const treeNode = (page: Page, orgCode: string) =>
  page.locator('.ant-tree-node-content-wrapper').filter({ hasText: orgCode })

/** 选中节点所在的行（折叠时子节点不渲染，只能从父节点的行上点展开箭头）。 */
const treeRow = (page: Page, orgCode: string) =>
  page.locator('.ant-tree-treenode').filter({ hasText: orgCode })

/** 页面上只有成员表这一张表：数据行（空态占位行不带 ant-table-row）。 */
const memberRows = (page: Page) => page.locator('.ant-table-tbody tr.ant-table-row')

const confirmBox = (page: Page, text: string) =>
  page.locator('.ant-modal-confirm:visible').filter({ hasText: text })

const notice = (page: Page, text: string) =>
  page.locator('.ant-message-notice').filter({ hasText: text })

test('骨架21：机构管理——建根组织 → 建子组织（展开后可见）→ 重命名（树与成员卡片同步）→ 有子组织时删除被拒 → 挂入用户 / 含下级 / 移出组织 → 逐个删除', async ({ page }) => {
  test.setTimeout(180_000)
  const sfx = runSuffix()
  const rootCode = `${ORG_PREFIX}${sfx}`   // 组织编码只认字母 / 数字 / 下划线 / 中划线
  const childCode = `${ORG_PREFIX}C${sfx}`
  const rootName = `e2e根组织${sfx}`
  const childName = `e2e子组织${sfx}`
  const rootName2 = `e2e根组织改${sfx}`
  const username = `${USER_PREFIX}${sfx}`
  const userLabel = `${username}（机构探针${sfx}）`   // 「挂入用户」下拉与成员表里的写法
  await login(page)
  const headers = await authHeaders(page)

  const orgTree = async () => (await apiData(page, 'GET', '/api/v1/orgs/tree', '查组织树', headers)) as OrgNode[]
  const findOrg = (nodes: OrgNode[], orgCode: string): OrgNode | null => {
    for (const n of nodes) {
      if (n.orgCode === orgCode) return n
      const hit = findOrg(n.children ?? [], orgCode)
      if (hit) return hit
    }
    return null
  }
  const membersOf = async (orgId: number, withChildren = false) =>
    (await apiData(page, 'GET', `/api/v1/orgs/${orgId}/users?includeChildren=${withChildren}`, '查组织成员', headers)) as OrgUser[]

  // 开头兜底：清掉历史失败轮次的残留——先用户后组织（挂靠用户会挡住组织删除），组织按「子在前、父在后」删
  const sweep = async () => {
    const mine: OrgNode[] = []
    const walk = (nodes: OrgNode[]) => { for (const n of nodes) { if (n.orgCode.startsWith(ORG_PREFIX)) mine.push(n); walk(n.children ?? []) } }
    walk(await orgTree())
    const users = (await apiData(page, 'GET', '/api/v1/users?page=1&pageSize=200', '查用户', headers)).list as OrgUser[]
    for (const u of users.filter((x) => x.username.startsWith(USER_PREFIX))) {
      await page.request.delete(`/api/v1/users/${u.id}`, { headers, timeout: 5000 }).catch(() => null)
    }
    for (const n of [...mine].reverse()) {   // 前序遍历倒过来 = 删除合法顺序
      await page.request.delete(`/api/v1/orgs/${n.id}`, { headers, timeout: 5000 }).catch(() => null)
    }
  }
  await sweep()

  try {
    // 建用户经接口（建用户的界面归骨架15 管）：挂入 / 移出组织的对象
    const userId = (await apiData(page, 'POST', '/api/v1/users', '建用户', headers, {
      username, password: 'Probe12345', displayName: `机构探针${sfx}`, roleIds: [],
    })).id
    await page.goto('/system/orgs')

    // ================= 建根组织 =================
    await page.getByRole('button', { name: '根组织' }).click()
    const createRoot = modalTitled(page, '新建组织（根）')
    await formItem(createRoot, '组织编码').locator('input').fill(rootCode)
    await formItem(createRoot, '组织名称').locator('input').fill(rootName)
    await createRoot.locator('.ant-btn-primary').click()
    await expect(createRoot).toBeHidden()
    await expect(treeNode(page, rootCode)).toHaveText(`${rootName}（${rootCode}）`)
    // 还没选中节点：右侧没有操作按钮
    await expect(page.getByRole('button', { name: '重命名' })).toHaveCount(0)

    // ================= 选中它 → 建子组织 =================
    await treeNode(page, rootCode).click()
    // 选中后右侧卡片标题从占位文案变成「<名称> · 成员」
    await expect(page.locator('.ant-card-head-title').filter({ hasText: '成员' })).toHaveText(`${rootName} · 成员`)
    await page.getByRole('button', { name: '子组织' }).click()
    const createChild = modalTitled(page, `新建组织（上级：${rootName}）`)
    await formItem(createChild, '组织编码').locator('input').fill(childCode)
    await formItem(createChild, '组织名称').locator('input').fill(childName)
    await createChild.locator('.ant-btn-primary').click()
    await expect(createChild).toBeHidden()
    // 子节点折叠时不渲染：父节点的展开箭头从占位变成可点，点开后子节点才在树上
    const parentSwitcher = treeRow(page, rootCode).locator('.ant-tree-switcher')
    await expect(parentSwitcher).not.toHaveClass(/ant-tree-switcher-noop/)
    await parentSwitcher.click()
    await expect(treeNode(page, childCode)).toHaveText(`${childName}（${childCode}）`)
    // 建子组织不打断选中：父节点仍是选中项
    await expect(page.locator('.ant-card-head-title').filter({ hasText: '成员' })).toHaveText(`${rootName} · 成员`)

    // ================= 重命名：树节点与右侧成员卡片标题一起变 =================
    await page.getByRole('button', { name: '重命名' }).click()
    const renameModal = modalTitled(page, '重命名组织')
    await expect(formItem(renameModal, '组织编码').locator('input')).toBeDisabled()   // 编码不可改
    await formItem(renameModal, '组织名称').locator('input').fill(rootName2)
    await renameModal.locator('.ant-btn-primary').click()
    await expect(renameModal).toBeHidden()
    await expect(treeNode(page, rootCode)).toHaveText(`${rootName2}（${rootCode}）`)
    await expect(page.locator('.ant-card-head-title').filter({ hasText: '成员' })).toHaveText(`${rootName2} · 成员`)

    // ================= 有子组织时删除被拒 =================
    await page.getByRole('button', { name: /^删\s*除$/ }).click()
    const confirmRoot = confirmBox(page, `删除组织 ${rootName2}？`)
    await expect(confirmRoot).toContainText('有子组织或挂靠用户时将被拒绝')
    await confirmRoot.locator('.ant-btn-dangerous').click()
    await expect(notice(page, '存在子组织，禁止删除')).toBeVisible()
    await expect(treeNode(page, rootCode)).toBeVisible()
    await expect(treeNode(page, childCode)).toBeVisible()

    // ================= 挂入用户 =================
    await page.getByRole('button', { name: '挂入用户' }).click()
    const assignModal = modalTitled(page, `挂入用户 → ${rootName2}`)
    await pickOption(page, assignModal.locator('.ant-select'), userLabel)
    await assignModal.locator('.ant-btn-primary').click()
    await expect(assignModal).toBeHidden()
    await expect(memberRows(page).filter({ hasText: username })).toHaveCount(1)
    const rootId = (await findOrg(await orgTree(), rootCode))?.id ?? 0
    expect(rootId, '组织树上应有本轮的根组织').toBeGreaterThan(0)
    expect((await membersOf(rootId)).map((u) => u.id), '接口侧：用户应挂在根组织下').toContain(userId)

    // ================= 改挂到子组织：父组织要勾「含下级」才看得到 =================
    await treeNode(page, childCode).click()
    await expect(page.locator('.ant-card-head-title').filter({ hasText: '成员' })).toHaveText(`${childName} · 成员`)
    await page.getByRole('button', { name: '挂入用户' }).click()
    const assignChild = modalTitled(page, `挂入用户 → ${childName}`)
    await pickOption(page, assignChild.locator('.ant-select'), userLabel)
    await assignChild.locator('.ant-btn-primary').click()
    await expect(assignChild).toBeHidden()
    await expect(memberRows(page).filter({ hasText: username })).toHaveCount(1)
    const childId = (await findOrg(await orgTree(), childCode))?.id ?? 0
    expect((await membersOf(childId)).map((u) => u.id), '接口侧：用户应已改挂到子组织').toContain(userId)
    expect((await membersOf(rootId)).map((u) => u.id), '接口侧：用户不再直接挂在根组织下').not.toContain(userId)

    await treeNode(page, rootCode).click()
    await expect(page.locator('.ant-card-head-title').filter({ hasText: '成员' })).toHaveText(`${rootName2} · 成员`)
    await expect(memberRows(page).filter({ hasText: username })).toHaveCount(0)
    await page.getByRole('checkbox', { name: '含下级' }).check()
    await expect(memberRows(page).filter({ hasText: username })).toHaveCount(1)
    await page.getByRole('checkbox', { name: '含下级' }).uncheck()
    await expect(memberRows(page).filter({ hasText: username })).toHaveCount(0)

    // ================= 移出组织 =================
    await treeNode(page, childCode).click()
    await expect(memberRows(page).filter({ hasText: username })).toHaveCount(1)
    await memberRows(page).filter({ hasText: username }).getByRole('button', { name: '移出组织' }).click()
    await expect(notice(page, '已移出组织')).toBeVisible()
    await expect(memberRows(page).filter({ hasText: username })).toHaveCount(0)
    expect((await membersOf(childId)).map((u) => u.id), '接口侧：移出后子组织下不再有该用户').not.toContain(userId)

    // ================= 逐个删除：先子后父 =================
    await page.getByRole('button', { name: /^删\s*除$/ }).click()
    await confirmBox(page, `删除组织 ${childName}？`).locator('.ant-btn-dangerous').click()
    await expect(treeNode(page, childCode)).toHaveCount(0)
    // 删掉的是选中节点：右侧操作按钮收起
    await expect(page.getByRole('button', { name: '重命名' })).toHaveCount(0)

    await treeNode(page, rootCode).click()
    await page.getByRole('button', { name: /^删\s*除$/ }).click()
    await confirmBox(page, `删除组织 ${rootName2}？`).locator('.ant-btn-dangerous').click()
    await expect(treeNode(page, rootCode)).toHaveCount(0)
    expect(await findOrg(await orgTree(), rootCode), '接口侧：根组织应已删除').toBeNull()
  } finally {
    // 用例超时中断时页面上下文已回收、请求发不出去：清理自己失败不能盖掉原始失败，残留由下一轮开头的兜底扫掉
    await sweep().catch(() => null)
  }
})
