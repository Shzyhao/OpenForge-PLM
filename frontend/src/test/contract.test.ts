import { describe, expect, it } from 'vitest'
import aiProvidersJson from './contract/ai_providers.json'
import auditLogsJson from './contract/audit_logs.json'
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
import knowledgeJson from './contract/knowledge.json'
import knowledgeSearchJson from './contract/knowledge_search.json'
import knowledgeUpdateJson from './contract/knowledge_update.json'
import knowledgeUploadJson from './contract/knowledge_upload.json'
import layoutResetJson from './contract/layout_reset.json'
import loginLogsJson from './contract/login_logs.json'
import metaLayoutFormJson from './contract/meta_layout_form.json'
import metaLayoutListJson from './contract/meta_layout_list.json'
import metaObjectJson from './contract/meta_object.json'
import metaObjectsJson from './contract/meta_objects.json'
import modulesAdminJson from './contract/modules_admin.json'
import notificationsJson from './contract/notifications.json'
import numberCountersJson from './contract/number_counters.json'
import numberPreviewJson from './contract/number_preview.json'
import numberRulesJson from './contract/number_rules.json'
import orgsJson from './contract/orgs.json'
import partsJson from './contract/parts.json'
import projectTasksJson from './contract/project_tasks.json'
import projectsJson from './contract/projects.json'
import projectTaskUpdateJson from './contract/project_task_update.json'
import projectUpdateJson from './contract/project_update.json'
import recycleDocsJson from './contract/recycle_docs.json'
import recycleDrawingsJson from './contract/recycle_drawings.json'
import recycleKnowledgeJson from './contract/recycle_knowledge.json'
import recyclePartsJson from './contract/recycle_parts.json'
import recycleProjectsJson from './contract/recycle_projects.json'
import tasksJson from './contract/tasks.json'
import workflowDefsJson from './contract/workflow_defs.json'

/**
 * 契约快照对齐（v1.43 契约层回归扩面；2026-12-19 按页扩到文档页与集成页；2026-12-21 扩到集成页的凭据库 / AI 模型、
 * 对象建模、流程定义与回收站；2026-12-22 扩到项目页、知识库页、机构页与编号规则页；2026-12-25 扩到安全日志页与模块管理页；
 * 2026-12-26 扩到界面设计器页，同日的用户拍板项落地批扩到四个写端点——项目编辑、知识编辑、知识上传、布局「恢复默认」的响应；
 * 2026-12-27 扩到任务编辑端点的响应）：
 * fixtures 由 scripts/contract-snapshot.sh 从真栈抓取入库，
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
  projects: projectsJson,
  project_tasks: projectTasksJson,
  knowledge: knowledgeJson,
  knowledge_search: knowledgeSearchJson,
  // 2026-12-26 用户拍板项落地批：四个写端点的响应（单对象）
  project_update: projectUpdateJson,
  // 2026-12-27：任务编辑端点的响应（单对象）
  project_task_update: projectTaskUpdateJson,
  knowledge_update: knowledgeUpdateJson,
  knowledge_upload: knowledgeUploadJson,
  layout_reset: layoutResetJson,
  orgs: orgsJson,
  number_rules: numberRulesJson,
  number_counters: numberCountersJson,
  login_logs: loginLogsJson,
  audit_logs: auditLogsJson,
  modules_admin: modulesAdminJson,
  meta_object: metaObjectJson,
  meta_layout_list: metaLayoutListJson,
  meta_layout_form: metaLayoutFormJson,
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
  // 项目列表：列表项（编号 / 名称 / 描述 / 计划区间）+「打开 / 编辑 / 结项」按 status 分支 + 任务面板标题取 name
  // + 编辑弹窗回填（负责人按 ownerId 找选项、计划起止转成日期）
  projects: ['id', 'projectNumber', 'name', 'description', 'ownerId', 'status', 'plannedStart', 'plannedEnd'],
  // 打开项目后的任务列表：状态标签的文案与颜色、流转按钮按 status 分支；编辑弹窗回填执行人按 assigneeId 找选项、截止日期转成日期
  project_tasks: ['id', 'title', 'status', 'assigneeId', 'dueDate'],
  // 知识条目列表：标题 / 来源标签 / 星级按 qualityScore / 引用数 / 摘要（没有摘要时回落到正文前 100 字）
  // + 编辑弹窗回填（正文 / 标签）
  knowledge: ['id', 'title', 'content', 'summary', 'sourceType', 'tags', 'qualityScore', 'usageCount'],
  // 语义检索结果：百分比标签按 score，摘要，反馈按 itemId
  knowledge_search: ['itemId', 'title', 'summary', 'score'],
  // 机构树：节点标题（名称 + 编码）、编辑弹窗回填的排序、子节点
  orgs: ['id', 'orgCode', 'orgName', 'sortOrder', 'children'],
  // 编号规则列表：表格列 + 段定义的可读描述、停启用按 status
  number_rules: ['id', 'ruleKey', 'ruleName', 'segments', 'resetPolicy', 'status'],
  // 编号计数器水位表（行键是 ruleKey + period）
  number_counters: ['ruleKey', 'period', 'currentValue'],
  // 登录日志列表（服务端分页 + 用户名筛选）：表格列；结果列按 success === 1 显示成功 / 失败
  login_logs: ['id', 'username', 'success', 'reason', 'ip', 'createdAt'],
  // 操作审计列表（服务端分页 + 动作筛选）：表格列；对象列拼 targetType#targetId（系统动作的 operatorId 为空）；
  // 「操作人」列显示「姓名（用户名）#id」——接口按 operatorId 批量带出两个名字字段，没有操作人时两值为 null
  audit_logs: ['id', 'operatorId', 'operatorName', 'operatorDisplayName', 'action', 'targetType', 'targetId', 'detail', 'createdAt'],
  // 模块注册表（不分页）：表格列 + 启停键按 moduleType / status 分支；路由前缀与依赖是 JSON 字符串，页面要解析
  modules_admin: ['id', 'moduleKey', 'displayName', 'moduleType', 'status', 'version', 'routes', 'dependencies', 'serviceUri', 'heartbeatAt'],
  // 对象详情（界面设计器 / 数据页）：页头的显示名与物理表；字段的显示名 / 类型 / 必填——设计器的行标题、数据页的列与表单控件都从这里来
  meta_object: ['id', 'objectKey', 'displayName', 'tableName', 'fields'],
  // 两类布局（界面设计器的列表 / 表单页签；数据页按它排列）：定制标记按 customized，行顺序与显隐按 fields；
  // 自定义标签 / 列宽 / 跨列是没设就不出现的可选属性，不在这里钉
  meta_layout_list: ['objectId', 'layoutType', 'customized', 'fields'],
  meta_layout_form: ['objectId', 'layoutType', 'customized', 'fields'],
  // —— 2026-12-26 用户拍板项落地批：四个写端点的响应 ——
  // 项目编辑：成功提示后列表重拉、任务面板标题换成返回的 name——与项目列表的读取面同一组字段
  project_update: ['id', 'projectNumber', 'name', 'description', 'ownerId', 'status', 'plannedStart', 'plannedEnd'],
  // 知识编辑：返回的是落库后的条目（与列表同一组字段——页面编辑弹窗回填读列表行，这里钉住两种响应形状一致）
  knowledge_update: ['id', 'title', 'content', 'summary', 'sourceType', 'tags', 'qualityScore', 'usageCount'],
  // 知识上传：成功提示读返回的 title；来源文件名 sourceRef 是上传条目才有的
  knowledge_upload: ['id', 'title', 'content', 'summary', 'sourceType', 'sourceRef', 'tags'],
  // 布局「恢复默认」：返回恢复后的默认布局，设计器按它回填表里的行（字段键 / 显隐）与定制标记
  layout_reset: ['objectId', 'layoutType', 'customized', 'fields'],
  // —— 2026-12-27：任务编辑 ——
  // 任务编辑：返回落库后的任务——与任务列表同一组字段（页面按列表重读；执行人按 assigneeId 找选项、截止日期转成日期）
  project_task_update: ['id', 'projectId', 'title', 'status', 'assigneeId', 'dueDate'],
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

  it('number_rules: segments 是能解析成数组的 JSON 字符串，每段带 type（页面要逐段渲染可读描述）', () => {
    const segments = rowsOf(numberRulesJson)[0].segments
    expect(typeof segments === 'string' && segments.length > 0, 'segments 应是非空字符串').toBe(true)
    const parsed = JSON.parse(segments as string) as unknown
    expect(Array.isArray(parsed), 'segments 解析后应是数组').toBe(true)
    const segs = parsed as Row[]
    expect(segs.length, '至少一段').toBeGreaterThan(0)
    for (const seg of segs) expect(seg, `段 ${JSON.stringify(seg)} 应带 type`).toHaveProperty('type')
  })

  it('number_preview: 取号预览是字符串响应（页面原样显示在信息框里），与样本规则的段定义、计数器水位对得上', () => {
    const body = numberPreviewJson as { code?: number; data?: unknown }
    expect(body.code, '快照应为健康响应').toBe(0)
    expect(typeof body.data === 'string', '预览应是字符串').toBe(true)
    // 样本规则 = 常量 SAMPLE- + 5 位流水：预览是计数器水位的下一个号。水位是几不钉（只钉形状与关系）——
    // 样本规则被经接口多取一次号后重抓快照，两份文件一起变、这条不该红
    expect(body.data, '预览应是「SAMPLE-」加 5 位流水').toMatch(/^SAMPLE-\d{5}$/)
    const counter = rowsOf(numberCountersJson)[0]
    const level = counter.currentValue
    expect(typeof level === 'number', '计数器水位应是数字（规则建好后取过一个号，计数器才有一行）').toBe(true)
    expect(Number((body.data as string).slice('SAMPLE-'.length)), '预览的流水应是计数器水位的下一个').toBe((level as number) + 1)
  })

  it('knowledge: 正文是不为空的字符串（没有摘要的条目回落到正文前 100 字）', () => {
    const content = rowsOf(knowledgeJson)[0].content
    expect(typeof content === 'string' && content.length > 0, 'content 应是非空字符串').toBe(true)
  })

  it('orgs: children 是数组（页面按它递归建树；叶子节点的空数组即没有子组织）', () => {
    expect(Array.isArray(rowsOf(orgsJson)[0].children), 'children 应是数组').toBe(true)
  })

  it('login_logs: success 是 0 / 1（页面按 === 1 显示成功 / 失败，字符串 "1" 会被显示成失败）', () => {
    for (const row of rowsOf(loginLogsJson)) expect([0, 1], `id=${String(row.id)} 的 success`).toContain(row.success)
  })

  it('modules_admin: routes / dependencies 是能解析成数组的 JSON 字符串（页面逐条渲染路由标签、拼依赖；解析不了会显示成「-」）', () => {
    const row = rowsOf(modulesAdminJson)[0]
    for (const field of ['routes', 'dependencies'] as const) {
      const raw = row[field]
      expect(typeof raw === 'string' && raw.length > 0, `${field} 应是非空字符串`).toBe(true)
      expect(Array.isArray(JSON.parse(raw as string)), `${field} 解析后应是数组`).toBe(true)
    }
  })

  it('meta_object: fields 是数组，每个字段带键 / 显示名 / 类型 / 必填（设计器的行标题、数据页的列与表单控件都从这里来）', () => {
    const fields = rowsOf(metaObjectJson)[0].fields
    expect(Array.isArray(fields), 'fields 应是数组').toBe(true)
    expect(fields as Row[], '样本对象至少有一个字段（空数组时下面的逐项断言是空过的）').toHaveLength(1)
    for (const f of fields as Row[]) {
      expect(f).toEqual(expect.objectContaining({ fieldKey: expect.any(String), displayName: expect.any(String), fieldType: expect.any(String), required: expect.any(Boolean) }))
    }
  })

  it('meta_layout_list / meta_layout_form: fields 每项带字段键与显隐（布尔）；定制过的项带可选的标签 / 列宽（列表）/ 跨列（表单）', () => {
    for (const [json, type, extras] of [
      [metaLayoutListJson, 'LIST', ['label', 'width']], [metaLayoutFormJson, 'FORM', ['colSpan']],
    ] as const) {
      const row = rowsOf(json)[0]
      expect(row.layoutType, 'layoutType 与域一致').toBe(type)
      expect(row.customized, '样本是设计过的').toBe(true)
      expect(Array.isArray(row.fields), `${type} 的 fields 应是数组`).toBe(true)
      const fields = row.fields as Row[]
      expect(fields.length).toBeGreaterThan(0)
      for (const f of fields) {
        expect(f, `${type} 的字段项应带 fieldKey / visible（页面按 visible 显示开关、没设的属性整个不出现）`)
          .toEqual(expect.objectContaining({ fieldKey: expect.any(String), visible: expect.any(Boolean) }))
      }
      // 样本的每一项可选属性至少出现一次（未定制的布局里这些键整个不出现，页面按 ?? 取默认值）
      for (const key of extras) expect(fields.some((f) => key in f), `${type} 的样本应有一项带 ${key}`).toBe(true)
    }
    const width = (rowsOf(metaLayoutListJson)[0].fields as Row[]).find((f) => 'width' in f)!.width
    expect(typeof width === 'number', '列宽应是数字（页面原样传给表格列）').toBe(true)
  })

  // ===== 2026-12-26 用户拍板项落地批 =====

  it('project_update: 响应 = 列表里同一条样本项目（含计划起止）——编辑成功后面板标题与列表项的计划区间读的是同一组字段', () => {
    const updated = rowsOf(projectUpdateJson)[0]
    const listed = rowsOf(projectsJson).find((r) => r.id === updated.id)
    expect(listed, '编辑的样本项目应在项目列表快照里').toBeDefined()
    // 样本按固定日期重写：两个日期是字符串（YYYY-MM-DD），页面用 dayjs 解析后回填日期框
    expect(updated.plannedStart, '计划开始应是 YYYY-MM-DD 字符串').toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(updated.plannedEnd, '计划结束应是 YYYY-MM-DD 字符串').toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(updated, '编辑响应与列表行的字段取值一致').toEqual(listed)
  })

  it('knowledge_update: 编辑不改来源与分值——sourceType 仍是 MANUAL，摘要 = 正文首行；响应的键集合与列表行一致', () => {
    const updated = rowsOf(knowledgeUpdateJson)[0]
    expect(updated.sourceType, '编辑不改来源').toBe('MANUAL')
    expect(updated.summary, '摘要 = 正文首行').toBe(String(updated.content).split('\n')[0])
    const shapeOf = (r: Row) => Object.keys(r).sort()
    expect(shapeOf(updated), '编辑响应与列表行是同一种形状（页面两处按同一个类型读）')
      .toEqual(shapeOf(rowsOf(knowledgeJson)[0]))
  })

  it('knowledge_upload: 上传的条目来源是 UPLOAD、sourceRef 是文件名、正文 = 文件内容（首行即摘要）', () => {
    const uploaded = rowsOf(knowledgeUploadJson)[0]
    expect(uploaded.sourceType).toBe('UPLOAD')
    expect(uploaded.sourceRef, '来源文件名').toMatch(/\.md$/)
    expect(uploaded.summary).toBe(String(uploaded.content).split('\n')[0])
    expect(typeof uploaded.title === 'string' && uploaded.title.length > 0, '标题非空（成功提示读它）').toBe(true)
    // 新建类接口返回的是插入前的内存对象：创建时间 / 删除标记这两列由数据库默认值填，响应里是 null（页面不读）
    expect(uploaded, '新建响应的 createdAt / deleted 为 null 是全仓新建接口的既有写法').toMatchObject({ createdAt: null, deleted: null })
  })

  it('layout_reset: 返回的是默认布局——未定制、字段按建模顺序全可见、不带标签 / 列宽 / 跨列；对象与已定制的列表布局快照是同一个', () => {
    const reset = rowsOf(layoutResetJson)[0]
    expect(reset.layoutType).toBe('LIST')
    expect(reset.customized, '恢复默认之后不再是已定制').toBe(false)
    const fields = reset.fields as Row[]
    expect(fields.length).toBeGreaterThan(0)
    for (const f of fields) {
      expect(f).toEqual(expect.objectContaining({ fieldKey: expect.any(String), visible: true }))
      for (const key of ['label', 'width', 'colSpan']) expect(key in f, `默认布局的字段不应带 ${key}`).toBe(false)
    }
    expect(reset.objectId, '恢复的是同一个样本对象的布局').toBe(rowsOf(metaLayoutListJson)[0].objectId)
  })

  // ===== 2026-12-27 =====

  it('project_task_update: 响应 = 任务列表里同一条样本任务（状态没动）；截止日期是 YYYY-MM-DD 字符串；两种响应的键集合一致', () => {
    const updated = rowsOf(projectTaskUpdateJson)[0]
    const listed = rowsOf(projectTasksJson).find((r) => r.id === updated.id)
    expect(listed, '编辑的样本任务应在任务列表快照里').toBeDefined()
    expect(updated.dueDate, '截止日期应是 YYYY-MM-DD 字符串（页面用 dayjs 解析后回填日期框）').toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(updated.status, '编辑不改状态').toBe('TODO')
    const shapeOf = (r: Row) => Object.keys(r).sort()
    expect(shapeOf(updated), '编辑响应与列表行的键集合一致（页面两处按同一个类型读）').toEqual(shapeOf(listed!))
    expect(updated, '编辑响应与列表行的字段取值一致').toEqual(listed)
  })
})
