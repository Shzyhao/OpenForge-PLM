import { expect, test, type Page } from '@playwright/test'
import { apiData, authHeaders, formItem, login, okData } from './helpers'

/**
 * 编号规则管理 e2e（#144 模式复制）——此前没有任何自动化覆盖（vitest 只有「列表渲染 / 空态」两条）。
 * 钉的是管理页与取号引擎之间的契约。页面没有取号入口，取号走接口：
 * - 规则键不合规范（大写）被表单拦下、不发请求；
 * - 新建规则（常量 + 日期段 + 流水号，每日重置）→ 列表里段定义的可读描述、重置策略文案、状态标签；
 * - 「取号预览」不消费计数器：连开两次是同一个值，且就是接口真取号拿到的下一个值；
 * - 接口真取号之后计数器水位跟着走、预览顺延一位；
 * - 停用 → 取号被拒（引擎只认启用中的规则）；启用 → 恢复。
 * 规则没有删除入口（页面与接口都没有）：用固定规则键，已存在就复用、不每轮新增；
 * 开头兜底与 finally 都把它恢复成启用——停用后用例中断，不能让它一直停着。
 */

// 规则键在表单里只认小写字母和下划线（e2e 里的数字过不了校验）：ee 即 e2e 去掉数字
const RULE_KEY = 'ee_rule_admin'
const RULE_NAME = 'e2e规则管理'
const PREFIX = 'E2E'

interface NumberRule { id: number; ruleKey: string; status: string }

const modalTitled = (page: Page, title: string | RegExp) =>
  page.locator('.ant-modal:visible').filter({ has: page.locator('.ant-modal-title', { hasText: title }) })

const notice = (page: Page, text: string) =>
  page.locator('.ant-message-notice').filter({ hasText: text })

test('骨架22：编号规则管理——规则键不合规不发请求 → 新建规则（段定义 / 重置策略 / 状态）→ 取号预览不消费 → 接口真取号后水位与预览顺延 → 停用即取不到号 → 启用恢复', async ({ page }) => {
  test.setTimeout(120_000)
  await login(page)
  const headers = await authHeaders(page)

  const rules = async () => (await apiData(page, 'GET', '/api/v1/numbers/rules', '查编号规则', headers)) as NumberRule[]
  const ruleId = async () => (await rules()).find((r) => r.ruleKey === RULE_KEY)?.id ?? 0
  // 取号 / 预览经接口直调：页面只管规则，不发出站请求
  const take = () => page.request.post(`/api/v1/numbers/next/${RULE_KEY}`, { headers, timeout: 30_000 })
  const preview = async () =>
    apiData(page, 'GET', `/api/v1/numbers/preview/${RULE_KEY}`, '预览下一个编号', headers) as Promise<string>
  const ensureActive = async (what: string) => {
    const r = (await rules().catch(() => [] as NumberRule[])).find((x) => x.ruleKey === RULE_KEY)
    if (r && r.status !== 'ACTIVE') await apiData(page, 'POST', `/api/v1/numbers/rules/${r.id}/enable`, what, headers)
  }

  // 开头兜底：历史失败轮次若把它停在停用态，先恢复
  await ensureActive('兜底启用')

  try {
    await page.goto('/system/numbers')
    const rulesTable = page.locator('.ant-table').nth(0)      // 第一张表：规则；第二张表：取号计数器水位
    const countersTable = page.locator('.ant-table').nth(1)
    const ruleRow = rulesTable.locator('tbody tr.ant-table-row').filter({ hasText: RULE_KEY })
    const activeTag = ruleRow.locator('.ant-tag').filter({ hasText: 'ACTIVE' })
    const exists = (await ruleId()) > 0

    // ================= 规则键不合规：表单拦下、不发请求 =================
    await page.getByRole('button', { name: '新建规则' }).click()
    const modal = modalTitled(page, '新建编号规则')
    await formItem(modal, '规则键').locator('input').fill('E2E_RULE_ADMIN')
    await formItem(modal, '名称').locator('input').fill(RULE_NAME)
    let createRequests = 0
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().includes('/api/v1/numbers/rules')) createRequests++
    })
    await modal.locator('.ant-btn-primary').click()
    await expect(modal.locator('.ant-form-item-explain-error').filter({ hasText: '小写字母/下划线' })).toBeVisible()
    await expect(modal).toBeVisible()
    expect(createRequests, '规则键不合规时不应发出创建请求').toBe(0)

    if (!exists) {
      // ================= 新建规则：日期段 / 流水号位数 / 重置策略用表单默认值（yyyyMMdd / 5 位 / 每日）=================
      await formItem(modal, '规则键').locator('input').fill(RULE_KEY)
      await formItem(modal, '常量前缀').locator('input').fill(PREFIX)
      const creating = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/numbers/rules'))
      await modal.locator('.ant-btn-primary').click()
      await okData(await creating, '新建规则')
      await expect(modal).toBeHidden()
      await expect(notice(page, '规则已创建')).toBeVisible()
    } else {
      // 规则已在（往轮建过，没有删除入口）：关掉弹窗直接复用
      await modal.locator('.ant-modal-close').click()
      await expect(modal).toBeHidden()
    }
    await expect(ruleRow).toContainText(`"${PREFIX}" + yyyyMMdd + #####`)
    await expect(ruleRow).toContainText('每日')
    await expect(activeTag).toBeVisible()

    // ================= 取号预览：不消费计数器 =================
    const p1 = await preview()
    expect(p1, '编号 = 常量 + 8 位日期 + 5 位流水').toMatch(new RegExp(`^${PREFIX}\\d{8}\\d{5}$`))
    const infoBox = page.locator('.ant-modal-confirm:visible').filter({ hasText: `预览下一个编号（不消费）：${RULE_KEY}` })
    await ruleRow.getByRole('button', { name: '取号预览' }).click()
    await expect(infoBox.locator('code')).toHaveText(p1)
    await infoBox.locator('.ant-btn-primary').click()
    await expect(infoBox).toBeHidden()
    await ruleRow.getByRole('button', { name: '取号预览' }).click()
    await expect(infoBox.locator('code')).toHaveText(p1)   // 再开一次还是它：预览没有吃掉流水
    await infoBox.locator('.ant-btn-primary').click()
    await expect(infoBox).toBeHidden()

    // ================= 接口真取号：拿到的就是预览的那个，之后水位与预览顺延 =================
    const t1 = await okData(await take(), '接口真取号')
    expect(t1, '真取号拿到的应等于刚才预览的下一个编号').toBe(p1)
    const p2 = await preview()
    expect(p2, '真取号之后预览应顺延一位').not.toBe(p1)
    expect(p2.endsWith(String(Number(t1.slice(-5)) + 1).padStart(5, '0'))).toBe(true)

    await page.goto('/system/numbers')
    const counterRow = countersTable.locator('tbody tr.ant-table-row')
      .filter({ hasText: RULE_KEY })
      .filter({ hasText: t1.slice(PREFIX.length, PREFIX.length + 8) })   // 每日重置：周期 = 取号当天
    await expect(counterRow).toHaveCount(1)
    await expect(counterRow.locator('td').nth(2), '计数器水位应等于刚发出的流水号').toHaveText(t1.slice(-5).replace(/^0+/, ''))

    // ================= 停用 → 取不到号；启用 → 恢复 =================
    await ruleRow.getByRole('button', { name: /^停\s*用$/ }).click()
    await expect(notice(page, '规则已停用')).toBeVisible()
    await expect(activeTag).toHaveCount(0)
    await expect(ruleRow.locator('.ant-tag')).toContainText('DISABLED')
    const rejected = await take()
    expect((await rejected.json()).code, '停用的规则不应还能取号').not.toBe(0)
    await ruleRow.getByRole('button', { name: /^启\s*用$/ }).click()
    await expect(notice(page, '规则已启用')).toBeVisible()
    await expect(activeTag).toBeVisible()
    expect(await okData(await take(), '启用后取号'), '启用后接着原水位往下发').toBe(p2)
  } finally {
    await ensureActive('收尾启用').catch(() => null)
  }
})
