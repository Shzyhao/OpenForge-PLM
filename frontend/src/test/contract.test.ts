import { describe, expect, it } from 'vitest'
import changesJson from './contract/changes.json'
import docsJson from './contract/docs.json'
import drawingsJson from './contract/drawings.json'
import notificationsJson from './contract/notifications.json'
import partsJson from './contract/parts.json'
import tasksJson from './contract/tasks.json'

/**
 * 契约快照对齐（v1.43 契约层回归扩面）：fixtures 由 scripts/contract-snapshot.sh 从真栈抓取入库，
 * 断言「页面渲染依赖的关键字段 ⊆ 真栈响应形状」——2026-11-24 审查 10 项高严重度契约缺陷的
 * 盲区即"页面 vitest 的 mock 自造形状 vs 真实形状"漂移（ObjectDataPage createdAt/created_at 类）。
 * 形状变化（字段改名/缺失）时本测试先红：刷新快照（GW=<栈> scripts/contract-snapshot.sh）并重跑
 * 受影响页面 vitest，确认渲染面适配后再入库。
 */

function rowsOf(fixture: unknown): Array<Record<string, unknown>> {
  const body = fixture as { code?: number; data?: unknown }
  expect(body.code, '快照应为健康响应').toBe(0)
  const data = body.data
  if (Array.isArray(data)) return data
  const list = (data as { list?: unknown } | null)?.list
  return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : []
}

/** 各域页面渲染/交互依赖的关键字段（dataIndex 与前端逻辑读取面，缺一即页面功能破损） */
const fixtures: Record<string, unknown> = {
  parts: partsJson,
  docs: docsJson,
  drawings: drawingsJson,
  changes: changesJson,
  tasks: tasksJson,
  notifications: notificationsJson,
}
const requiredFields: Record<string, readonly string[]> = {
  parts: ['id', 'partNumber', 'name', 'type', 'lifecycleState', 'categoryId'],
  docs: ['id', 'docNumber', 'title', 'lifecycleState'],
  drawings: ['id', 'drawingNumber', 'title', 'lifecycleState'],
  changes: ['id', 'ecrNumber', 'title', 'state', 'changeType', 'urgency', 'workflowInstanceId'],
  tasks: ['id', 'instanceId', 'nodeName', 'candidateRole', 'action', 'viaDelegation'],
  notifications: ['id', 'title', 'content', 'readFlag', 'eventType', 'createdAt'],
}

describe('契约快照对齐（fixtures 由 scripts/contract-snapshot.sh 从真栈抓取）', () => {
  for (const [name, fields] of Object.entries(requiredFields)) {
    it(`${name}: 真栈行包含页面渲染依赖的关键字段`, () => {
      const rows = rowsOf(fixtures[name])
      expect(rows.length, `${name} 快照无样本数据——栈内先造数再抓取`).toBeGreaterThan(0)
      for (const field of fields) {
        expect(rows[0], `${name} 缺字段 ${field}——接口形状漂移，页面渲染将破损`).toHaveProperty(field)
      }
    })
  }
})
