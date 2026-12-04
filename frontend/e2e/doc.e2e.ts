import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { login, runSuffix } from './helpers'

/**
 * 文档域 e2e（v1.46 扩面，#144 模式复制）：
 * 骨架7 新建（编号引擎取号）→ 文件上传 → SHA256 回显 → 图片内嵌预览 → 下载字节级往返 → 检出/检入。
 *
 * 上传体是固定字节的 1x1 PNG，sha256 在测试进程内复算——文件行回显的前 8 位、下载落盘内容的全量
 * 摘要都与它比对（"页面下载链路 = 原字节"的契约）。
 */

// 1x1 透明 PNG（70 字节，固定 Base64）
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

test('骨架7：文档新建取号 → 上传 → SHA256 回显 → 预览 → 下载往返 → 检出/检入', async ({ page }) => {
  const title = `E2E文档${runSuffix()}`
  const fileName = 'e2e-1x1.png'
  const sha256 = createHash('sha256').update(PNG_1X1).digest('hex')
  await login(page)
  await page.goto('/doc')

  // 新建：标题 + 类型（下拉选「规格书」——验证 docType 透传与列表 label 映射）
  await page.getByRole('button', { name: '新建文档' }).click()
  await page.getByLabel('文档标题').fill(title)
  await page.getByLabel('文档类型').dispatchEvent('mousedown')
  await page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option',
    { hasText: '规格书' }).click()
  // 等创建落库再断言行（列表在创建成功回调里刷新——提交后立即查会打在请求在途上）
  const createResp = page.waitForResponse(
    (r) => r.url().includes('/api/v1/docs') && r.request().method() === 'POST')
  await page.getByRole('button', { name: /^确\s*定$/ }).click()
  const created = await createResp
  expect(created.status(), `文档创建应成功: ${await created.text()}`).toBe(200)
  await expect(page.getByLabel('文档标题')).toBeHidden({ timeout: 30_000 })

  const row = page.locator('tr', { hasText: title }).first()
  await expect(row).toBeVisible()
  await expect(row.getByText('规格书')).toBeVisible()
  // V9 出厂规则 CONST(D)+yyyyMMdd+SEQ4 —— 编号引擎真实取号（不是前端拼的）
  await expect(row.getByText(/^D\d{12}$/)).toBeVisible()
  await expect(row.getByText('可编辑')).toBeVisible()
  await expect(row.getByText('A/0', { exact: true })).toBeVisible()   // 大版本=字母 A，小版本从 0 起

  // 文件抽屉：选择文件（antd Upload 的隐藏 input）→ 上传
  await row.getByRole('button', { name: /文\s*件$/ }).click()
  const drawer = page.locator('.ant-drawer-content')
  await expect(drawer.getByText(`文件 · ${title}`)).toBeVisible()
  await drawer.locator('input[type="file"]').setInputFiles({ name: fileName, mimeType: 'image/png', buffer: PNG_1X1 })
  const uploadResp = page.waitForResponse(
    (r) => r.url().includes('/files') && r.request().method() === 'POST')
  await drawer.getByRole('button', { name: /^上\s*传$/ }).click()
  const uploaded = await uploadResp
  expect(uploaded.status(), `文件上传应成功: ${await uploaded.text()}`).toBe(200)
  const fileRow = drawer.locator('tr', { hasText: fileName }).first()
  await expect(fileRow).toBeVisible()
  // 文件行回显 sha256 前 8 位（后端算的摘要——页面没有本地计算逻辑，对上即字节已完整落盘）
  await expect(drawer.getByText(`${sha256.slice(0, 8)}…`)).toBeVisible()

  // 内嵌预览：blob URL → <img> 真实解码成功（naturalWidth=1）
  await fileRow.getByRole('button', { name: /预\s*览$/ }).click()
  // Modal 标题=文件名，img alt=文件名——按 alt 锚定本轮文件
  const previewImg = page.locator(`.ant-modal:visible img[alt="${fileName}"]`)
  await expect(previewImg).toBeVisible()
  await expect.poll(() => previewImg.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(1)
  await page.locator('.ant-modal:visible .ant-modal-close').click()

  // 下载：页面下载链路（client.download → blob → a[download]）落盘字节与原文件逐位一致
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    fileRow.getByRole('button', { name: 'download' }).click(),
  ])
  expect(download.suggestedFilename()).toBe(fileName)
  const saved = await readFile((await download.path()) as string)
  expect(createHash('sha256').update(saved).digest('hex')).toBe(sha256)

  await drawer.locator('.ant-drawer-close').click()
  await expect(drawer).toBeHidden()

  // 检出 → 状态「已检出(检出人 id)」；检入 → 回「可编辑」且小版本 +1（A/0 → A/1）
  const checkOutResp = page.waitForResponse(
    (r) => r.url().includes('/check-out') && r.request().method() === 'POST')
  await row.getByRole('button', { name: /检\s*出$/ }).click()
  expect((await checkOutResp).status()).toBe(200)
  await expect(row.getByText(/已检出\(\d+\)/)).toBeVisible()
  const checkInResp = page.waitForResponse(
    (r) => r.url().includes('/check-in') && r.request().method() === 'POST')
  await row.getByRole('button', { name: /检\s*入$/ }).click()
  expect((await checkInResp).status()).toBe(200)
  await expect(row.getByText('可编辑')).toBeVisible()
  await expect(row.getByText('A/1', { exact: true })).toBeVisible()
})
