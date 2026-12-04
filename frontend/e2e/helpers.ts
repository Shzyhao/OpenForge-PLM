import { expect, type Page } from '@playwright/test'

/**
 * 契约层 e2e 公共助手（frontend/e2e/，CI stack-smoke 回归）。
 * testMatch 只收 *.e2e.ts——本文件不被当作用例执行。
 */

/**
 * 每次调用取一个新的唯一后缀：断言只锚定本轮创建的数据，多次运行/CI retries 重试互不污染。
 * 在用例体内调用——不依赖模块加载时机，同文件多用例与重试各自取新值，带唯一键的数据（connCode）不撞车。
 */
export function runSuffix(): string {
  return Date.now().toString(36)
}

/**
 * 登录 → 离开登录页、应用骨架渲染。
 * admin 密码用公开默认值（与 smoke.sh 一致，见 README/部署约束）；Seed 步骤已把 admin / e2e-agent
 * 置为免首登强改密（first_login_change=0）。
 */
export async function login(page: Page, username = 'admin', password = 'smoke-test-2026') {
  await page.goto('/login')
  await page.getByPlaceholder('用户名').fill(username)
  await page.getByPlaceholder('密码').fill(password)
  await page.getByRole('button', { name: /^登\s*录$/ }).click()   // antd 两字按钮插空格：登 录
  await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 30_000 })
  // antd Layout 嵌套（外层 sider + 内层 content），取首个即可
  await expect(page.locator('.ant-layout').first()).toBeVisible()
}
