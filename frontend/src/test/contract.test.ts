import { describe, expect, it } from 'vitest'
import aiProvidersJson from './contract/ai_providers.json'
import changesJson from './contract/changes.json'
import connectorDetailJson from './contract/connector_detail.json'
import connectorDlqJson from './contract/connector_dlq.json'
import connectorExecLogsJson from './contract/connector_exec_logs.json'
import connectorPresetsJson from './contract/connector_presets.json'
import connectorsJson from './contract/connectors.json'
import credentialsJson from './contract/credentials.json'
import docFilesJson from './contract/doc_files.json'
import docsJson from './contract/docs.json'
import drawingsJson from './contract/drawings.json'
import metaObjectsJson from './contract/meta_objects.json'
import notificationsJson from './contract/notifications.json'
import partsJson from './contract/parts.json'
import recycleDocsJson from './contract/recycle_docs.json'
import recycleDrawingsJson from './contract/recycle_drawings.json'
import recycleKnowledgeJson from './contract/recycle_knowledge.json'
import recyclePartsJson from './contract/recycle_parts.json'
import recycleProjectsJson from './contract/recycle_projects.json'
import tasksJson from './contract/tasks.json'
import workflowDefsJson from './contract/workflow_defs.json'

/**
 * 契约快照对齐（v1.43 契约层回归扩面；2026-12-19 按页扩到文档页与集成页；2026-12-21 扩到集成页的凭据库 / AI 模型、
 * 对象建模、流程定义与回收站）：fixtures 由 scripts/contract-snapshot.sh 从真栈抓取入库，
 * 断言「页面渲染依赖的关键字段 ⊆ 真栈响应形状」——2026-11-24 审查 10 项高严重度契约缺陷的
 * 盲区即"页面 vitest 的 mock 自造形状 vs 真实形状"漂移（ObjectDataPage createdAt/created_at 类）。
 * 形状变化（字段改名/缺失）时本测试先红：刷新快照（GW=<栈> scripts/contract-snapshot.sh）并重跑
 * 受影响页面 vitest，确认渲染面适配后再入库。
 */

type Row = Record<string, unknown>

function rowsOf(fixture: unknown): Row[] {
  const body = fixture as { code?: number; data?: unknown }
  expect(body.code, '快照应为健康响应').toBe(0)
  const data = body.data
  if (Array.isArray(data)) return data as Row[]
  // 分页壳：多数域是 {list, total, …}，对象建模是 {items, total, …}；都不是就是详情类的单对象响应
  const paged = data as { list?: unknown; items?: unknown } | null
  const list = paged?.list ?? paged?.items
  if (list === undefined && data !== null && typeof data === 'object') return [data as Row]
  return Array.isArray(list) ? (list as Row[]) : []
}

const fixtures: Record<string, unknown> = {
  parts: partsJson,
  docs: docsJson,
  doc_files: docFilesJson,
  drawings: drawingsJson,
  changes: changesJson,
  tasks: tasksJson,
  notifications: notificationsJson,
  connectors: connectorsJson,
  connector_detail: connectorDetailJson,
  connector_presets: connectorPresetsJson,
  connector_exec_logs: connectorExecLogsJson,
  connector_dlq: connectorDlqJson,
  credentials: credentialsJson,
  ai_providers: aiProvidersJson,
  meta_objects: metaObjectsJson,
  workflow_defs: workflowDefsJson,
  recycle_parts: recyclePartsJson,
  recycle_docs: recycleDocsJson,
  recycle_drawings: recycleDrawingsJson,
  recycle_knowledge: recycleKnowledgeJson,
  recycle_projects: recycleProjectsJson,
}

/** 各域页面渲染/交互依赖的关键字段（dataIndex 与前端逻辑读取面，缺一即页面功能破损）。
 *  只钉页面真读的字段——前端类型里声明而页面不读的（文档的 lifecycleState、连接器的 versions、
 *  日志行的 connVersion、模板的 name / description 等）不算，钉了只会在与页面无关的契约变动时误红 */
const requiredFields: Record<string, readonly string[]> = {
  parts: ['id', 'partNumber', 'name', 'type', 'lifecycleState', 'categoryId'],
  docs: ['id', 'docNumber', 'title', 'docType', 'versionMajor', 'versionMinor', 'checkedOutBy'],
  // 文件抽屉：表格列 + 预览 / 下载按 id 取文件
  doc_files: ['id', 'fileName', 'fileSize', 'sha256'],
  drawings: ['id', 'drawingNumber', 'title', 'lifecycleState'],
  changes: ['id', 'ecrNumber', 'title', 'state', 'changeType', 'urgency', 'workflowInstanceId'],
  tasks: ['id', 'instanceId', 'nodeName', 'candidateRole', 'action', 'viaDelegation'],
  notifications: ['id', 'title', 'content', 'readFlag', 'eventType', 'createdAt'],
  connectors: ['id', 'connCode', 'connName', 'connType', 'status', 'triggerType', 'currentVersion', 'description'],
  // 编辑抽屉回填：spec 逐字段、触发配置、调用白名单
  connector_detail: ['id', 'connCode', 'connName', 'connType', 'description', 'spec', 'triggerType', 'trigger', 'aclRoles'],
  // 页面只按类型取模板，读它的 spec 与 variables（模板名 / 说明不读）
  connector_presets: ['connType', 'spec', 'variables'],
  // 日志弹窗的表格列 + 展开行的步骤摘要
  connector_exec_logs: ['id', 'triggerType', 'status', 'httpStatus', 'rowsReturned', 'durationMs', 'errorMsg', 'stepsJson', 'createdAt'],
  connector_dlq: ['id', 'connCode', 'connVersion', 'triggerType', 'source', 'payloadJson', 'errorMsg', 'retryCount', 'status', 'createdAt'],
  // 凭据库列表（服务端分页）：表格列 + 编辑抽屉回填的认证类型 / 附加信息
  credentials: ['id', 'credCode', 'credName', 'authType', 'extra'],
  // AI 模型列表（服务端分页）：表格列 + 停用 / 启用按 enabled
  ai_providers: ['id', 'providerCode', 'providerName', 'baseUrl', 'model', 'timeoutMs', 'enabled', 'priority'],
  // 对象列表（分页壳是 items，页面取最新 50 条后客户端分页）：表格列
  meta_objects: ['id', 'objectKey', 'displayName', 'tableName', 'status', 'version', 'fieldCount', 'createdAt'],
  // 流程定义列表：表格列 + 设计器按 definition 回填
  workflow_defs: ['id', 'defKey', 'name', 'version', 'status', 'definition'],
  // 回收站各域的表格列（BOM / 变更两个域的样本要发布父件 / 走完审批才造得出，暂未钉；它们的真栈读取面由 e2e 骨架17 覆盖）
  recycle_parts: ['id', 'partNumber', 'name', 'type'],
  recycle_docs: ['id', 'docNumber', 'title', 'lifecycleState'],
  recycle_drawings: ['id', 'drawingNumber', 'title', 'lifecycleState'],
  recycle_knowledge: ['id', 'title', 'status'],
  recycle_projects: ['id', 'projectNumber', 'name', 'status'],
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

  it('connector_presets: 模板变量带名称与说明、spec.parameterSchema.properties 是对象（「模板变量」提示与触发参数表单的读取面）', () => {
    const presets = rowsOf(connectorPresetsJson)
    expect(presets.length).toBeGreaterThan(0)
    for (const preset of presets) {
      const spec = preset.spec as { parameterSchema?: { properties?: unknown } }
      // 别用 toBeTypeOf('object') 或 expect.any(Object)：前者对 null 通过，后者在 vitest 1.6 对 null 与数组也通过
      const props = spec.parameterSchema?.properties
      expect(props != null && typeof props === 'object' && !Array.isArray(props), `${preset.name} 的 parameterSchema.properties 应为对象`).toBe(true)
      // 页面对「没有变量」是容忍的（`preset?.variables ?? []`），这里不要求每个模板都有变量；有的话每一项都得带名称与说明
      const variables = preset.variables
      expect(Array.isArray(variables), `${preset.name} 的 variables`).toBe(true)
      for (const v of (variables as Array<Record<string, unknown>>).filter((v) => v != null)) {
        expect(v, `${preset.name} 的模板变量 ${String(v?.name)}`).toEqual(
          expect.objectContaining({ name: expect.any(String), description: expect.any(String) }))
      }
    }
  })

  it('connector_detail: 触发配置是对象（抽屉按 trigger.topic / tag / cron / params 回填）', () => {
    const trigger = rowsOf(connectorDetailJson)[0].trigger
    expect(trigger !== null && typeof trigger === 'object', 'trigger 应为对象').toBe(true)
  })
})
