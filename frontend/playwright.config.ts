import { defineConfig, devices } from '@playwright/test'

// 契约层 e2e（issue #144）：真实浏览器走「页面 → vite 代理 → 网关 → mono 全链」，
// 补 vitest(mock API)/smoke(直打后端)/单测(mock 客户端) 三层都绕过的前端拼装面。
// webServer 自动起 vite dev（VITE_API_PROXY 注入代理目标，默认本地网关 8080）。
export default defineConfig({
  testDir: './e2e',
  // 文件名锚 .e2e.ts：vitest 默认匹配 *.test.* / *.spec.*，不冲突
  testMatch: /.*\.e2e\.ts/,
  // ECR 审批链含事务内流程启动（判停观察 #138 的 30s 窗口风险）——单测试给足超时
  timeout: 90_000,
  expect: { timeout: 15_000 },
  // 共享一个栈与一份待办列表，串行最稳（并发会互相干扰审批断言）
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL || 'http://localhost:5173',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:5173',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      // 侧端口本地栈（mono:8091/gateway:18080）时由 E2E_PROXY_TARGET 覆盖；CI 默认 8080
      VITE_API_PROXY: process.env.E2E_PROXY_TARGET || 'http://localhost:8080',
    },
  },
})
