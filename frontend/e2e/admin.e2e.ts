import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { apiData, authHeaders, login, okData, runSuffix, searchAndPick } from './helpers'

/**
 * 系统管理 e2e（v1.50 扩面，#144 模式复制）：角色 / 用户 / 租户三页此前只有列表渲染级单测，
 * 「权限矩阵 → 新用户 → 菜单与路由 → 后端鉴权」这条链路只有拼起来才能验：
 * - 骨架15 角色：新建（描述要落库）→ 权限矩阵保存与回显 → 成员弹窗（搜索添加 / 移除 / 未提交选择不残留）→
 *   有成员的角色删不掉 → 新用户首登强制改密（改不掉就进不了系统；改完登录页有引导）→ 菜单与路由按授权收敛、
 *   接口越权被拒 → 角色停用即失去权限、启用即恢复 → 主动改密会话延续（换发令牌）→ 删除用户 / 角色须二次确认
 *   （删用户先查名下在办的审批；有未办结的提醒、确认照删见骨架14c）；
 * - 骨架16 租户：开通流水线（租户 + 初始管理员单事务）→ 凭据一次性展示 → 租户管理员的平台级操作被拒、
 *   只见本租户用户 → 停用租户后其用户登录被拒 → 启用即恢复。
 *
 * 数据约定：角色 / 用户每轮唯一键，用例内清理 + 开头扫掉历史失败残留（按完整前缀精确过滤）；租户没有删除入口，
 * 用固定键续跑——首轮走开通与首登改密，之后各轮从「平台级操作被拒」接续；收尾把租户停在停用态（固定账号的口令
 * 是仓库常量，不带电留存）。CI 每轮全新库，恒走开通与首登全路径。
 */

// ===== 公共：Modal.confirm 型二次确认 =====

/** 标题匹配的确认框（Modal.confirm 渲染在 .ant-modal-confirm 下）。 */
const confirmTitled = (page: Page, title: string | RegExp) =>
  page.locator('.ant-modal-confirm:visible').filter({
    has: page.locator('.ant-modal-confirm-title', { hasText: title }),
  })

// ===== 骨架15：角色 → 用户 → 首登 → 权限收敛 =====

const roleRow = (page: Page, roleCode: string) => page.locator('tbody tr', { hasText: roleCode })
const modalTitled = (page: Page, title: string | RegExp) =>
  page.locator('.ant-modal:visible').filter({ has: page.locator('.ant-modal-title', { hasText: title }) })

/** 开头兜底：清掉历史失败轮次留下的同前缀角色 / 用户（先删用户，角色有成员时删不掉）。 */
async function sweepLeftovers(page: Page, headers: Record<string, string>) {
  // 后端的用户名过滤是 LIKE 包含匹配，关键字里的 `_` 按字面匹配。删除前仍按完整前缀精确过滤一次，
  // 只碰本用例自己建的数据——不依赖后端的匹配语义
  const users = await apiData(page, 'GET', '/api/v1/users?page=1&pageSize=50&username=e2e_u_', '用户列表', headers)
  for (const u of users.list.filter((x: { username: string }) => x.username.startsWith('e2e_u_'))) {
    await page.request.delete(`/api/v1/users/${u.id}`, { headers, timeout: 5000 }).catch(() => null)
  }
  const roles = await apiData(page, 'GET', '/api/v1/roles', '角色列表', headers)
  for (const r of roles.filter((x: { roleCode: string }) => x.roleCode.startsWith('E2E_ROLE_'))) {
    await page.request.delete(`/api/v1/roles/${r.id}`, { headers, timeout: 5000 }).catch(() => null)
  }
}

/** 角色表每页 10 条、没有搜索、后端也不排序：角色多于 10 个时目标行可能不在首页——逐页翻到它所在的页。 */
async function pageToRoleRow(page: Page, roleCode: string) {
  const row = page.locator('tbody tr', { hasText: roleCode })
  const next = page.locator('.ant-pagination-next')
  await expect(page.locator('.ant-pagination')).toBeVisible()   // 内置角色恒在：列表渲染完成的锚点
  for (let i = 0; i < 60 && await row.count() === 0; i++) {
    if (await next.count() === 0 || await next.getAttribute('aria-disabled') === 'true') break
    const active = page.locator('.ant-pagination-item-active')
    const before = (await active.textContent()) ?? ''
    await next.click()
    await expect(active).not.toHaveText(before)   // 翻页渲染完成再找
  }
}

test('骨架15：角色权限 → 新用户首登强制改密 → 菜单/路由/接口按授权收敛 → 角色停用即失效 → 删除须二次确认', async ({ page, browser }) => {
  test.setTimeout(180_000)
  const suffix = runSuffix()
  const ROLE_CODE = `E2E_ROLE_${suffix}`
  const ROLE_NAME = `E2E角色${suffix}`
  const ROLE_DESC = `E2E角色描述${suffix}`
  const USERNAME = `e2e_u_${suffix}`
  const DISPLAY = `E2E用户${suffix}`
  const INIT_PWD = `Init1pwd${suffix}a`
  const NEW_PWD = `New2pwd${suffix}b`
  let roleId = 0
  let userId = 0
  let headers: Record<string, string> = {}
  const novices: BrowserContext[] = []

  await login(page)
  headers = await authHeaders(page)
  await sweepLeftovers(page, headers)

  try {
    // ---- 新建角色：编码唯一、创建后不可改；表单里的描述要落库 ----
    await page.goto('/system/roles')
    await page.getByRole('button', { name: '新建角色' }).click()
    let modal = modalTitled(page, /^新建角色$/)
    await modal.getByLabel('角色编码').fill(ROLE_CODE)
    await modal.getByLabel('角色名称').fill(ROLE_NAME)
    await modal.getByLabel('描述').fill(ROLE_DESC)
    const createRoleResp = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/roles') && r.request().method() === 'POST')
    await modal.getByRole('button', { name: /^确\s*定$/ }).click()
    const createdRole = await okData(await createRoleResp, '新建角色')
    roleId = createdRole.id
    expect(createdRole).toMatchObject({ roleCode: ROLE_CODE, roleName: ROLE_NAME, builtin: 0, enabled: 1 })
    await expect(modal).toBeHidden()
    const row = roleRow(page, ROLE_CODE)
    await pageToRoleRow(page, ROLE_CODE)
    await expect(row).toBeVisible()
    await expect(row.getByText('自定义')).toBeVisible()
    await expect(row).toContainText(ROLE_DESC)   // 新建表单里填的描述不能悄悄丢掉
    await row.getByText('编辑').click()
    modal = modalTitled(page, /^编辑角色$/)
    await expect(modal.getByLabel('角色编码')).toHaveCount(0)           // 编码创建后不可改
    await expect(modal.getByLabel('角色名称')).toHaveValue(ROLE_NAME)
    await expect(modal.getByLabel('描述')).toHaveValue(ROLE_DESC)
    await modal.getByRole('button', { name: /^取\s*消$/ }).click()
    await expect(modal).toBeHidden()

    // ---- 权限矩阵：勾选 → 保存（发权限点 id）→ 接口按码位回读 → 重开回显 ----
    const granted = ['material:view', 'menu:dashboard', 'menu:material']   // 已排序：断言两侧都 sort 后比对
    const allPerms = await apiData(page, 'GET', '/api/v1/permissions', '权限点全集', headers)
    const idToCode = new Map<number, string>(allPerms.map((p: { id: number; permCode: string }) => [p.id, p.permCode]))
    await row.getByText('权限配置').click()
    const permModal = modalTitled(page, `权限配置 — ${ROLE_NAME}`)
    for (const name of ['工作台', '物料', '物料查看']) {
      await permModal.getByRole('checkbox', { name, exact: true }).check()
    }
    const savePermResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/roles/${roleId}/permissions`) && r.request().method() === 'PUT')
    await permModal.getByRole('button', { name: '保存配置' }).click()
    const savedPerm = await savePermResp
    await okData(savedPerm, '保存权限配置')
    const permBody = savedPerm.request().postDataJSON() as { permissionIds: number[] }
    expect(permBody.permissionIds.map((id) => idToCode.get(id)).sort(), '保存的是勾选项的权限点 id').toEqual(granted)
    await expect(permModal).toBeHidden()
    const savedCodes = await apiData(page, 'GET', `/api/v1/roles/${roleId}/permissions`, '角色权限码', headers)
    expect([...savedCodes].sort()).toEqual(granted)
    await row.getByText('权限配置').click()
    await expect(permModal.getByRole('checkbox', { name: '工作台', exact: true })).toBeChecked()
    await expect(permModal.getByRole('checkbox', { name: '物料', exact: true })).toBeChecked()
    await expect(permModal.getByRole('checkbox', { name: '物料查看', exact: true })).toBeChecked()
    await expect(permModal.getByRole('checkbox', { name: '变更', exact: true })).not.toBeChecked()
    await permModal.getByRole('button', { name: /^取\s*消$/ }).click()
    await expect(permModal).toBeHidden()

    // ---- 新建用户（暂不给角色）：首登须改密 ----
    await page.goto('/system/users')
    await page.getByRole('button', { name: '新建用户' }).click()
    modal = modalTitled(page, /^新建用户$/)
    await modal.getByLabel('用户名').fill(USERNAME)
    await modal.getByLabel('初始密码').fill(INIT_PWD)
    await modal.getByLabel('姓名').fill(DISPLAY)
    const createUserResp = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/users') && r.request().method() === 'POST')
    await modal.getByRole('button', { name: /^确\s*定$/ }).click()
    const createdUser = await okData(await createUserResp, '新建用户')
    userId = createdUser.id
    expect(createdUser).toMatchObject({ username: USERNAME, displayName: DISPLAY, status: 'ACTIVE', firstLoginChange: 1 })
    expect(createdUser).not.toHaveProperty('passwordHash')   // 实体直出，口令散列不得随响应下发
    await expect(modal).toBeHidden()
    const search = page.getByPlaceholder('按用户名搜索')
    const listResp = page.waitForResponse((r) => r.url().includes('/api/v1/users?')
      && decodeURIComponent(r.url()).includes(`username=${USERNAME}`))
    await search.fill(USERNAME)
    await search.press('Enter')
    await listResp
    const userRow = page.locator('tbody tr', { hasText: USERNAME })
    await expect(userRow).toBeVisible()
    await expect(userRow.getByText('启用', { exact: true })).toBeVisible()

    // ---- 成员弹窗：选中未提交就关掉，重开不得残留；搜索 → 添加 → 成员入列 ----
    await page.goto('/system/roles')
    await pageToRoleRow(page, ROLE_CODE)
    const memberModal = modalTitled(page, `成员 — ${ROLE_NAME}`)
    await row.getByText('成员').click()
    await expect(memberModal).toBeVisible()
    await expect(memberModal.getByText('暂无成员')).toBeVisible()
    const memberSelect = memberModal.locator('.ant-select')
    await searchAndPick(page, memberSelect, USERNAME, '/api/v1/users?')
    await expect(memberSelect.locator('.ant-select-selection-item', { hasText: USERNAME })).toBeVisible()
    await memberModal.locator('.ant-modal-close').click()
    await expect(memberModal).toBeHidden()
    await row.getByText('成员').click()
    await expect(memberModal).toBeVisible()
    await expect(memberModal.locator('.ant-select-selection-item')).toHaveCount(0)   // 上次没点「添加」的选择不残留
    await searchAndPick(page, memberSelect, USERNAME, '/api/v1/users?')
    const addResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/roles/${roleId}/members`) && r.request().method() === 'POST')
    await memberModal.getByRole('button', { name: /^添\s*加$/ }).click()   // 两字按钮 antd 插空格
    const added = await addResp
    await okData(added, '添加成员')
    expect(added.request().postDataJSON()).toEqual({ userIds: [userId] })
    const memberItem = memberModal.locator('.ant-list-item', { hasText: USERNAME })
    await expect(memberItem).toBeVisible()
    await expect(memberItem).toContainText(DISPLAY)
    // 列表里都是已加入的成员：成员行上不该再有「＋」（它调的仍是「添加成员」，点了是空操作）
    await expect(memberItem.getByText('＋')).toHaveCount(0)
    await memberModal.locator('.ant-modal-close').click()
    await expect(memberModal).toBeHidden()

    // ---- 有成员的角色删不掉：二次确认后后端拒绝，角色仍在 ----
    const rejectedDelete = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/roles/${roleId}`) && r.request().method() === 'DELETE')
    await row.getByText('删除', { exact: true }).click()
    const confirm = confirmTitled(page, new RegExp(`删除角色 ${ROLE_NAME}`))
    await expect(confirm).toBeVisible()
    await confirm.getByRole('button', { name: '确认删除' }).click()
    const rejectedBody = await (await rejectedDelete).json()
    // 业务拒绝走 HTTP 200 + 非零业务码（与鉴权 403 / 登录 401 不同），页面据 message 提示
    expect(rejectedBody.code, '有成员的角色删除应被拒').not.toBe(0)
    expect(rejectedBody.message).toContain('请先移除后再删除')
    await expect(page.getByText(/名成员，请先移除后再删除/)).toBeVisible()
    await expect(row).toBeVisible()

    // ---- 新用户首登：强制改密，改不掉就进不了系统 ----
    const noviceCtx = await browser.newContext()
    novices.push(noviceCtx)
    const novice = await noviceCtx.newPage()
    await login(novice, USERNAME, INIT_PWD)
    const forceModal = modalTitled(novice, '密码已过期，请重置后继续使用')
    await expect(forceModal).toBeVisible()
    // 硬强制态（#155）：取消键在 DOM 里但被隐藏，关闭叉不渲染——可见的页脚按钮只有「重置密码」
    await expect(forceModal.locator('.ant-modal-footer .ant-btn:visible')).toHaveCount(1)
    await expect(forceModal.locator('.ant-modal-footer .ant-btn:visible')).toHaveText(/重置密码/)
    await expect(forceModal.locator('.ant-modal-close')).toHaveCount(0)
    await forceModal.getByLabel('当前密码').fill(INIT_PWD)
    await forceModal.getByLabel('新密码', { exact: true }).fill(NEW_PWD)
    await forceModal.getByLabel('确认新密码').fill(`${NEW_PWD}x`)
    await forceModal.getByRole('button', { name: '重置密码' }).click()
    await expect(novice.getByText('两次输入的新密码不一致')).toBeVisible()       // 前端预检：不发请求
    await forceModal.getByLabel('确认新密码').fill(NEW_PWD)
    const changeResp = novice.waitForResponse(
      (r) => r.url().endsWith('/api/v1/users/me/password') && r.request().method() === 'PUT')
    await forceModal.getByRole('button', { name: '重置密码' }).click()
    // 改密成功后页面随即整页跳回登录页：响应体这时已取不到，只断言状态码与请求体，结果以「旧密码失效 / 新密码可登录」为准
    const changed = await changeResp
    expect(changed.status(), '首登改密 HTTP 应 200').toBe(200)
    expect(changed.request().postDataJSON()).toEqual({ oldPassword: INIT_PWD, newPassword: NEW_PWD })
    await novice.waitForURL(/\/login/)
    // 整页跳转会冲掉 message 提示：引导由登录页展示（否则用户突然回到登录页，不知道发生了什么）
    await expect(novice.getByText('密码已重置，请使用新密码重新登录')).toBeVisible()
    // 旧密码已失效（改密后口令不复用）
    await novice.getByPlaceholder('用户名').fill(USERNAME)
    await novice.getByPlaceholder('密码').fill(INIT_PWD)
    await novice.getByRole('button', { name: /^登\s*录$/ }).click()
    await expect(novice.getByText('用户名或密码错误').first()).toBeVisible()
    await login(novice, USERNAME, NEW_PWD)
    await expect(forceModal).toBeHidden()

    // ---- 授权收敛：菜单 = 角色被授予的菜单权限；未授权路由 403；接口越权同样被拒 ----
    const menuItems = novice.locator('.ant-layout-sider .ant-menu-item')
    await expect(menuItems).toHaveText(['工作台', '物料'])
    await novice.goto('/system/users')
    await expect(novice.getByText('无权访问')).toBeVisible()
    await expect(novice.locator('.ant-layout-sider')).not.toContainText('用户管理')
    const noviceHeaders = await authHeaders(novice)
    const denied = await novice.request.get('/api/v1/users?page=1&pageSize=5', { headers: noviceHeaders })
    expect(denied.status(), '无 user:manage 的用户直调用户列表应 403').toBe(403)
    expect((await denied.json()).code).toBe(2004)
    const allowed = await novice.request.get('/api/v1/parts?page=1&pageSize=5', { headers: noviceHeaders })
    await okData(allowed, '有 material:view 的用户取物料列表')

    // ---- 角色停用：成员的权限立即失效（绑定保留）；启用即恢复 ----
    await row.getByText('停用', { exact: true }).click()
    const disableConfirm = confirmTitled(page, new RegExp(`确认停用角色 ${ROLE_NAME}`))
    await expect(disableConfirm).toBeVisible()
    const disableResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/roles/${roleId}/disable`) && r.request().method() === 'POST')
    await disableConfirm.getByRole('button', { name: '确认停用' }).click()
    await okData(await disableResp, '停用角色')
    await expect(row.getByText('已停用')).toBeVisible()
    await novice.goto('/material')
    await expect(novice.getByText('无权访问')).toBeVisible()
    await expect(novice.locator('.ant-layout-sider .ant-menu-item')).toHaveCount(0)
    await row.getByText('成员').click()
    await expect(memberModal.locator('.ant-list-item', { hasText: USERNAME })).toBeVisible()   // 绑定保留
    await memberModal.locator('.ant-modal-close').click()
    await expect(memberModal).toBeHidden()
    await row.getByText('启用', { exact: true }).click()
    await expect(row.getByText('已停用')).toBeHidden()
    await novice.goto('/material')
    await expect(novice.locator('.ant-layout-sider .ant-menu-item')).toHaveText(['工作台', '物料'])
    await novice.goto('/')
    await expect(novice.getByText('无权访问')).toBeHidden()

    // ---- 主动改密：服务端换发新令牌、前端已保存——会话延续，不被登出（v1.39 成文口径「本人改密换发令牌保持会话」）----
    const tokenBefore = await novice.evaluate(() => localStorage.getItem('openforge_token'))
    await novice.locator('.ant-dropdown-trigger').hover()
    await novice.getByText('修改密码').click()
    const voluntary = modalTitled(novice, '修改密码')
    await expect(voluntary).toBeVisible()
    const FINAL_PWD = `Final3pwd${suffix}c`
    await voluntary.getByLabel('当前密码').fill(NEW_PWD)
    await voluntary.getByLabel('新密码', { exact: true }).fill(FINAL_PWD)
    await voluntary.getByLabel('确认新密码').fill(FINAL_PWD)
    const voluntaryResp = novice.waitForResponse(
      (r) => r.url().endsWith('/api/v1/users/me/password') && r.request().method() === 'PUT')
    await voluntary.getByRole('button', { name: '确认修改' }).click()
    expect((await voluntaryResp).status()).toBe(200)
    await expect(voluntary).toBeHidden()
    await expect(novice.getByText('密码修改成功')).toBeVisible()   // 提示留得住：没有整页跳转
    await expect(novice).toHaveURL(/\/$/)
    await expect(novice.locator('.ant-layout-sider')).toBeVisible()
    const tokenAfter = await novice.evaluate(() => localStorage.getItem('openforge_token'))
    expect(tokenAfter, '应换用服务端换发的新令牌').not.toBe(tokenBefore)
    await okData(await novice.request.get('/api/v1/users/me', { headers: { Authorization: `Bearer ${tokenAfter}` } }),
      '改密后新令牌续用会话')

    // ---- 清理：移除成员 → 删用户（二次确认）→ 删角色（二次确认）----
    await row.getByText('成员').click()
    const removeResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/roles/${roleId}/members/${userId}`) && r.request().method() === 'DELETE')
    await memberModal.locator('.ant-list-item', { hasText: USERNAME }).getByText('移除').click()
    await okData(await removeResp, '移除成员')
    await expect(memberModal.getByText('暂无成员')).toBeVisible()
    await memberModal.locator('.ant-modal-close').click()
    await expect(memberModal).toBeHidden()
    // 成员已移除：该用户的授权随之失效（再访问物料页被 403）
    await novice.goto('/material')
    await expect(novice.getByText('无权访问')).toBeVisible()

    await page.goto('/system/users')
    await search.fill(USERNAME)
    await search.press('Enter')
    await expect(userRow).toBeVisible()
    const deleteUserResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/users/${userId}`) && r.request().method() === 'DELETE')
    await userRow.getByRole('button', { name: /^删\s*除$/ }).click()
    // 删除弹窗（2026-12-20 改成受控弹窗）：先查名下在办的审批再给确认——这个用户没有在办的审批，报「没有」
    const deleteUserModal = modalTitled(page, new RegExp(`删除用户 ${USERNAME}`))
    await expect(deleteUserModal.getByText('他名下没有未办理的审批，也没有在途流程会走到他这一步。')).toBeVisible()
    await deleteUserModal.getByRole('button', { name: '确认删除' }).click()
    await okData(await deleteUserResp, '删除用户')
    await expect(userRow).toBeHidden()

    await page.goto('/system/roles')
    await pageToRoleRow(page, ROLE_CODE)
    const deleteRoleResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/roles/${roleId}`) && r.request().method() === 'DELETE')
    await row.getByText('删除', { exact: true }).click()
    const deleteRoleConfirm = confirmTitled(page, new RegExp(`删除角色 ${ROLE_NAME}`))
    await expect(deleteRoleConfirm).toBeVisible()
    await deleteRoleConfirm.getByRole('button', { name: '确认删除' }).click()
    await okData(await deleteRoleResp, '删除角色')
    await expect(row).toBeHidden()
    roleId = 0
    userId = 0
  } finally {
    for (const ctx of novices) await ctx.close().catch(() => null)
    // 失败路径兜底清理（成功路径已清零，此处幂等）：先删用户再删角色
    if (userId) await page.request.delete(`/api/v1/users/${userId}`, { headers, timeout: 5000 }).catch(() => null)
    if (roleId) await page.request.delete(`/api/v1/roles/${roleId}`, { headers, timeout: 5000 }).catch(() => null)
  }
})

// ===== 骨架16：租户开通 → 租户管理员 → 停用 / 启用 =====

/** 固定键（租户无删除入口）：首轮走开通 + 首登改密，之后各轮用改过的密码直接登录。 */
const TENANT_CODE = 'e2e_tenant'
const TENANT_NAME = 'E2E租户'
const ADMIN_NAME = 'e2e_t_admin'
const ADMIN_DISPLAY = 'E2E租户管理员'
const INIT_PWD = 'E2eTenant1init'
const NEW_PWD = 'E2eTenant2changed'

/** 登录失败时页面上的提示（登录页留在原地）。 */
async function expectLoginRejected(page: Page, message: string | RegExp) {
  await expect(page.getByText(message).first()).toBeVisible()
  await expect(page).toHaveURL(/\/login/)
  expect(await page.evaluate(() => localStorage.getItem('openforge_token'))).toBeNull()
}

test('骨架16：租户开通（含初始管理员）→ 租户管理员的平台级操作被拒、只见本租户用户 → 停用后登录被拒 → 启用即恢复', async ({ page, browser }) => {
  test.setTimeout(150_000)
  const contexts: BrowserContext[] = []
  await login(page)
  const headers = await authHeaders(page)
  try {
    const tenants = await apiData(page, 'GET', '/api/v1/tenants', '租户列表', headers)
    let tenant = tenants.find((t: { tenantCode: string }) => t.tenantCode === TENANT_CODE)
    if (tenant && tenant.enabled !== 1) {
      // 上一轮收尾把固定租户停在停用态（见 finally）：进页面之前先启用——进了页面再启用的话，页面自己的
      // 列表请求可能先于启用落库，拿到的还是停用态（续跑轮的时序不要靠运气）
      await apiData(page, 'POST', `/api/v1/tenants/${tenant.id}/enable`, '恢复租户', headers)
      tenant = { ...tenant, enabled: 1 }
    }
    await page.goto('/system/tenants')
    const tenantRow = page.locator('tbody tr', { hasText: TENANT_CODE })
    if (!tenant) {
      // ---- 开通流水线：租户 + 初始管理员（绑 ADMINS、首登强制改密）单事务；凭据一次性展示 ----
      await page.getByRole('button', { name: '开通租户' }).click()
      const onboardModal = modalTitled(page, '开通租户（含初始管理员）')
      await onboardModal.getByLabel('租户编码').fill(TENANT_CODE)
      await onboardModal.getByLabel('租户名称').fill(TENANT_NAME)
      await onboardModal.getByLabel('备注').fill('契约层 e2e 固定租户（无删除入口，按状态续跑）')
      await onboardModal.getByLabel('管理员用户名').fill(ADMIN_NAME)
      await onboardModal.getByLabel('姓名').fill(ADMIN_DISPLAY)
      await onboardModal.getByLabel('初始密码').fill(INIT_PWD)
      const onboardResp = page.waitForResponse(
        (r) => r.url().endsWith('/api/v1/tenants/onboard') && r.request().method() === 'POST')
      await onboardModal.getByRole('button', { name: /^确\s*定$/ }).click()
      const onboarded = await okData(await onboardResp, '开通租户')
      expect(onboarded.tenant).toMatchObject({ tenantCode: TENANT_CODE, tenantName: TENANT_NAME, enabled: 1 })
      expect(onboarded.adminUsername).toBe(ADMIN_NAME)
      tenant = onboarded.tenant
      await expect(onboardModal).toBeHidden()
      const credModal = modalTitled(page, '租户开通成功')
      await expect(credModal).toContainText(TENANT_CODE)
      await expect(credModal).toContainText(ADMIN_NAME)
      await expect(credModal).toContainText(INIT_PWD)   // 展示的就是表单里填的那个
      await credModal.getByRole('button', { name: '我已保存' }).click()
      await expect(credModal).toBeHidden()
    }
    await expect(tenantRow).toBeVisible()
    await expect(tenantRow.locator('.ant-tag', { hasText: /^启用$/ })).toBeVisible()
    const tenantId = tenant.id as number

    // ---- 租户管理员登录：首轮是初始密码 → 强制改密；之后用改过的密码 ----
    const adminCtx = await browser.newContext()
    contexts.push(adminCtx)
    const tadmin = await adminCtx.newPage()
    const probe = await adminCtx.request.post('/api/v1/auth/login', { data: { username: ADMIN_NAME, password: NEW_PWD } })
    const changed = (await probe.json()).code === 0
    await login(tadmin, ADMIN_NAME, changed ? NEW_PWD : INIT_PWD)
    const forceModal = modalTitled(tadmin, '密码已过期，请重置后继续使用')
    if (!changed) {
      await expect(forceModal).toBeVisible()
      await forceModal.getByLabel('当前密码').fill(INIT_PWD)
      await forceModal.getByLabel('新密码', { exact: true }).fill(NEW_PWD)
      await forceModal.getByLabel('确认新密码').fill(NEW_PWD)
      await forceModal.getByRole('button', { name: '重置密码' }).click()
      await tadmin.waitForURL(/\/login/)
      await expect(tadmin.getByText('密码已重置，请使用新密码重新登录')).toBeVisible()
      await login(tadmin, ADMIN_NAME, NEW_PWD)
    }
    await expect(forceModal).toBeHidden()
    await expect(tadmin.locator('.ant-layout-sider .ant-menu-item')).not.toHaveCount(0)   // ADMINS：管理菜单齐备

    // ---- 平台级操作被拒；只见本租户用户 ----
    const tHeaders = await authHeaders(tadmin)
    const denied = await tadmin.request.get('/api/v1/tenants', { headers: tHeaders })
    expect(denied.status(), '租户管理仅平台租户(0)可操作').toBe(403)
    expect((await denied.json()).code).toBe(2004)
    const users = await apiData(tadmin, 'GET', '/api/v1/users?page=1&pageSize=50', '租户内用户列表', tHeaders)
    expect(users.list.length, '至少有初始管理员本人').toBeGreaterThan(0)
    expect(users.list.every((u: { tenantId: number }) => u.tenantId === tenantId), '列表里不得出现其他租户或平台用户').toBe(true)
    expect(users.list.some((u: { username: string }) => u.username === ADMIN_NAME)).toBe(true)

    // ---- 停用租户：二次确认 → 其用户登录被拒（数据保留）----
    await tenantRow.getByRole('button', { name: /^停\s*用$/ }).click()
    const disableConfirm = confirmTitled(page, new RegExp(`停用租户 ${TENANT_NAME}`))
    await expect(disableConfirm).toBeVisible()
    const disableResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/tenants/${tenantId}/disable`) && r.request().method() === 'POST')
    await disableConfirm.getByRole('button', { name: /^确\s*定$/ }).click()
    await okData(await disableResp, '停用租户')
    await expect(tenantRow.locator('.ant-tag', { hasText: /^停用$/ })).toBeVisible()

    const guestCtx = await browser.newContext()
    contexts.push(guestCtx)
    const guest = await guestCtx.newPage()
    await guest.goto('/login')
    await guest.getByPlaceholder('用户名').fill(ADMIN_NAME)
    await guest.getByPlaceholder('密码').fill(NEW_PWD)
    await guest.getByRole('button', { name: /^登\s*录$/ }).click()
    await expectLoginRejected(guest, '所属租户已停用，请联系管理员')

    // ---- 启用即恢复 ----
    await tenantRow.getByRole('button', { name: /^启\s*用$/ }).click()
    const enableConfirm = confirmTitled(page, new RegExp(`启用租户 ${TENANT_NAME}`))
    await expect(enableConfirm).toBeVisible()
    const enableResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/tenants/${tenantId}/enable`) && r.request().method() === 'POST')
    await enableConfirm.getByRole('button', { name: /^确\s*定$/ }).click()
    await okData(await enableResp, '启用租户')
    await expect(tenantRow.locator('.ant-tag', { hasText: /^启用$/ })).toBeVisible()
    await login(guest, ADMIN_NAME, NEW_PWD)
    await expect(guest.locator('.ant-layout').first()).toBeVisible()
  } finally {
    for (const ctx of contexts) await ctx.close().catch(() => null)
    // 收尾：把固定租户停在停用态——固定账号的口令是仓库常量，不带电留存（停用后其用户无法登录）。
    // 中途失败也落到这里：停用态是下一轮的唯一起点，开头先启用再接续
    const current = await apiData(page, 'GET', '/api/v1/tenants', '租户列表', headers)
      .catch(() => [] as Array<{ tenantCode: string; id: number; enabled: number }>)
    const left = current.find((t: { tenantCode: string }) => t.tenantCode === TENANT_CODE)
    if (left && left.enabled === 1) {
      await page.request.post(`/api/v1/tenants/${left.id}/disable`, { headers, timeout: 5000 }).catch(() => null)
    }
  }
})
