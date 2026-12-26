import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert, Button, Card, Descriptions, Drawer, Form, Input, InputNumber, Modal, Popconfirm, Select, Space,
  Table, Tabs, Tag, theme, Typography, message,
} from 'antd'
import {
  DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined, RocketOutlined, SendOutlined, ThunderboltOutlined,
} from '@ant-design/icons'
import {
  CONN_TYPES, EVENT_TOPICS, TRIGGER_TYPES, createAiProvider, createConnector, createCredential,
  deleteAiProvider, deleteConnector, deleteCredential, disableConnector, discardDlq, fetchAiProviders,
  fetchConnector, fetchConnectors, fetchCredentials, fetchDlq, fetchExecLogs, invokeConnector, publishConnector,
  replayDlq, testAiProvider, testConnector, updateAiProvider, updateConnector, updateCredential,
  type AiProvider, type ConnSummary, type ConnType, type Credential, type DlqRecord, type ExecLog,
  type InvokeResult, type PageData, type TriggerForm, type TriggerType,
} from '../api/connector'
import ConnectorConfigPanel, { type ConnectorConfigPanelHandle } from '../components/ConnectorConfigPanel'
import { fetchConnectorPresets, type ConnectorPreset } from '../api/connector'
import FlowDesigner from '../components/FlowDesigner'
import { ORCHESTRATION_NODE_TYPES } from '../flow/nodeTypes'
import { chainFlowWithLayout, emptyChainFlow, flowToChain } from '../flow/orchestration'
import type { FlowDef } from '../flow/flowModel'
import { usePerm } from '../perm/PermContext'
import { fetchRoles } from '../api/user'

/** 连接器状态标签色（集成编排器 MVP 设计 §8） */
const STATUS_COLORS: Record<string, string> = {
  DRAFT: 'default', PUBLISHED: 'green', DISABLED: 'red',
}

/** 凭据 / AI 供应商列表每页条数（服务端分页） */
const CRED_PAGE_SIZE = 10
const PROV_PAGE_SIZE = 10

interface SpecDraft {
  connCode: string
  connName: string
  connType: ConnType
  description: string
  spec: Record<string, unknown>
  triggerType: TriggerType
  trigger: TriggerForm
}

const EMPTY_DRAFT = (connType: ConnType): SpecDraft => ({
  connCode: '', connName: '', connType, description: '', spec: {},
  triggerType: 'NONE', trigger: {},
})

/**
 * 画布将落库的内容（序列化）。「有没有未保存修改」按它比对，不按画布本身：节点显示名不落库、
 * 勾选再取消写出的 continueOnError:false 与回填节点缺这个键等价、默认分支的表达式清空等价于没填——
 * 这些操作画布的 JSON 变了而落库的 spec 没变，不该当成未保存修改。
 * 结构非法时退回画布本身的序列化（这种画布存不上，试运行前必须先处理）。
 */
function chainSnapshot(flow: FlowDef): string {
  try {
    return JSON.stringify(flowToChain(flow))
  } catch {
    return `invalid:${JSON.stringify(flow)}`
  }
}

export default function IntegrationPage() {
  const { token } = theme.useToken()
  const { hasPerm } = usePerm()
  const canManage = hasPerm('conn:manage')
  // 读/调用码位（2026-11-29 五域审查：后端给凭据、AI 模型列表补了门控，页面预加载须对无权者静默跳过）
  const canView = hasPerm('conn:view')
  const canInvoke = hasPerm('conn:invoke')
  const canManageAi = hasPerm('ai:manage')

  const [data, setData] = useState<ConnSummary[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  // 凭据列表（服务端分页 + 关键字）：此前固定只取前 100 条再做客户端分页，超出的在界面上够不着、也没有提示
  const [credentials, setCredentials] = useState<Credential[]>([])
  const [credTotal, setCredTotal] = useState(0)
  const [credPage, setCredPage] = useState(1)
  const [credKeyword, setCredKeyword] = useState('')
  /** 搜索框里的文字：回车 / 点按钮才生效为 credKeyword（边敲边查会让每次按键都重拉列表）；
   *  受控是为了新建之后能把框里的旧字一起清掉——只清关键字的话，框里还是旧字、列表却是无过滤的 */
  const [credInput, setCredInput] = useState('')
  const [credLoading, setCredLoading] = useState(false)

  // 配置抽屉（NodeConfigPanel 承载全部表单；P3 画布直接复用）
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [editing, setEditing] = useState<ConnSummary | null>(null)
  const [draft, setDraft] = useState<SpecDraft>(EMPTY_DRAFT('HTTP_REST'))
  // 通知渠道连接器模板（v1.26 §3）：新建选类型时自动预填最小合法 spec（用户补连接信息即可）
  const [presets, setPresets] = useState<ConnectorPreset[]>([])
  useEffect(() => {
    fetchConnectorPresets().then((ps) => {
      setPresets(ps)
      applyPreset('HTTP_REST', ps)
    }).catch(() => { /* 注册中心不可达时不预填 */ })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // list 可传参（2026-11-28 复核实锤：mount 时闭包捕获的 presets 尚为空数组——
  // fetch 回来后调 applyPreset 恒不命中，「从模板新建」预填从未生效）
  const applyPreset = (t: ConnType, list?: ConnectorPreset[]) => {
    const preset = (list ?? presets).find((x) => x.connType === t)
    // 无模板的类型（JDBC/CHAIN）回落空 spec——面板按默认值起表单，不残留上一类型的模板值
    setDraft((d) => ({ ...d, spec: preset ? { ...preset.spec } : {} }))
  }
  /**
   * 当前 spec 声明的模板变量（{{var}}）及其说明：说明取自该类型的模板（presets.variables），只展示 spec 的
   * parameterSchema 里确实声明的——直连 API 建的同类连接器没有这些变量，不提示。
   */
  const templateVars = useMemo(() => {
    const declared = new Set(Object.keys(
      (draft.spec.parameterSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}))
    const preset = presets.find((x) => x.connType === draft.connType)
    return (preset?.variables ?? []).filter((v) => declared.has(v.name))
  }, [draft.spec, draft.connType, presets])
  const [newType, setNewType] = useState<ConnType>('HTTP_REST')
  const [triggerParamsText, setTriggerParamsText] = useState('{}')
  const [saving, setSaving] = useState(false)
  const panelRef = useRef<ConnectorConfigPanelHandle>(null)
  const [specForm] = Form.useForm<{ connCode: string; connName: string; description: string; aclRoles?: string[] }>()
  // ACL 白名单角色候选（十轮改进：连接器级调用白名单）
  const [roleOptions, setRoleOptions] = useState<{ value: string; label: string }[]>([])

  // 触发死信（P2-2 §12.2）
  const [dlq, setDlq] = useState<DlqRecord[]>([])
  const [dlqTotal, setDlqTotal] = useState(0)
  const [dlqPage, setDlqPage] = useState(1)
  const [dlqStatus, setDlqStatus] = useState<string>('PENDING')
  const [dlqLoading, setDlqLoading] = useState(false)
  const [dlqBusyId, setDlqBusyId] = useState<number | null>(null)

  // 编排画布（P3 刀3）：CHAIN 连接器的链编辑 + 整链试运行
  const [chainConn, setChainConn] = useState<ConnSummary | null>(null)
  const [chainFlow, setChainFlow] = useState<FlowDef>(emptyChainFlow())
  /** 进入画布 / 上次落库时的链快照（chainSnapshot）：与当前画布不一致 = 有未保存修改 */
  const chainSavedRef = useRef('')
  const [chainSaving, setChainSaving] = useState(false)
  const [chainTestConfirmOpen, setChainTestConfirmOpen] = useState(false)
  /** 画布页脚「整链试运行」按钮：试运行弹窗关闭后把焦点还给它 */
  const chainTestBtnRef = useRef<HTMLButtonElement | HTMLAnchorElement>(null)
  const [chainTestOpen, setChainTestOpen] = useState(false)
  const [chainTestParams, setChainTestParams] = useState('{}')
  const [chainTestBusy, setChainTestBusy] = useState(false)
  const [chainTestResult, setChainTestResult] = useState<InvokeResult | null>(null)

  // 试运行面板
  const [testing, setTesting] = useState<ConnSummary | null>(null)
  const [paramText, setParamText] = useState('{}')
  const [testingBusy, setTestingBusy] = useState(false)
  const [invokingBusy, setInvokingBusy] = useState(false)   // v1.27 P3#16：单步正式调用
  const [testResult, setTestResult] = useState<InvokeResult | null>(null)

  // 执行日志
  const [logsFor, setLogsFor] = useState<ConnSummary | null>(null)
  const [logs, setLogs] = useState<ExecLog[]>([])
  const [logsLoading, setLogsLoading] = useState(false)

  // AI 模型（P2-1 AI API 配置器）；列表同样是服务端分页 + 关键字（此前固定只取前 50 条）
  const [providers, setProviders] = useState<AiProvider[]>([])
  const [provTotal, setProvTotal] = useState(0)
  const [provPage, setProvPage] = useState(1)
  const [provKeyword, setProvKeyword] = useState('')
  const [provInput, setProvInput] = useState('')
  const [provLoading, setProvLoading] = useState(false)
  const [provModalOpen, setProvModalOpen] = useState(false)
  const [provSaving, setProvSaving] = useState(false)
  const [provForm] = Form.useForm<{
    providerCode: string; providerName: string; baseUrl: string; apiKey: string
    model: string; timeoutMs: number; priority: number
  }>()
  const [provTestBusyId, setProvTestBusyId] = useState<number | null>(null)

  // 凭据
  const [credModalOpen, setCredModalOpen] = useState(false)
  const [credSaving, setCredSaving] = useState(false)
  const [credForm] = Form.useForm<{
    credCode: string; credName: string; authType: string; secret: string; extra: string
  }>()
  // 凭据编辑（v1.27 P3#17）：secret 不回填不展示，留空=不覆盖
  const [editingCred, setEditingCred] = useState<Credential | null>(null)
  const [credEditForm] = Form.useForm<{ credName: string; authType: string; secret?: string; extra?: string }>()

  const load = useCallback(async (targetPage = page) => {
    setLoading(true)
    try {
      const result: PageData<ConnSummary> = await fetchConnectors(targetPage, 15)
      setData(result.list)
      setTotal(result.total)
      setPage(result.page)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [page])

  // 凭据 / 供应商列表：页码、关键字变了就重新取；只采纳最后一次请求（先发的慢响应不得盖掉后发的）
  const credSeq = useRef(0)
  const provSeq = useRef(0)
  const loadCredentials = useCallback(async () => {
    if (!canView) return
    const mine = ++credSeq.current
    setCredLoading(true)
    try {
      const result = await fetchCredentials(credPage, CRED_PAGE_SIZE, credKeyword.trim() || undefined)
      if (mine !== credSeq.current) return
      if (result.list.length === 0 && result.page > 1) {
        setCredPage(result.page - 1)   // 末页删空了：退回上一页（页码变化会触发重载）
        return
      }
      setCredentials(result.list)
      setCredTotal(result.total)
    } catch (e) {
      if (mine !== credSeq.current) return
      message.error(e instanceof Error ? e.message : '凭据加载失败')
    } finally {
      if (mine === credSeq.current) setCredLoading(false)
    }
  }, [canView, credKeyword, credPage])
  useEffect(() => { void loadCredentials() }, [loadCredentials])
  /** 新建之后回到第一页、清掉搜索：新行按 id 倒序排在最前，带着搜索条件可能看不到它。 */
  const resetCredView = () => {
    setCredInput('')
    if (credKeyword || credPage !== 1) {
      setCredKeyword('')
      setCredPage(1)
    } else {
      void loadCredentials()
    }
  }

  const loadDlq = useCallback(async (targetPage = 1, status = dlqStatus) => {
    setDlqLoading(true)
    try {
      const result = await fetchDlq(status || undefined, targetPage, 15)
      setDlq(result.list)
      setDlqTotal(result.total)
      setDlqPage(result.page)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '死信加载失败')
    } finally {
      setDlqLoading(false)
    }
  }, [dlqStatus])

  useEffect(() => { void load(1) /* eslint-disable-line react-hooks/exhaustive-deps */ }, [])
  useEffect(() => {
    fetchRoles().then((roles) => setRoleOptions(roles.map((r) => ({ value: r.roleCode, label: r.roleCode }))))
      .catch(() => undefined)
  }, [])

  const loadProviders = useCallback(async () => {
    if (!canManageAi) return
    const mine = ++provSeq.current
    setProvLoading(true)
    try {
      const result = await fetchAiProviders(provPage, PROV_PAGE_SIZE, provKeyword.trim() || undefined)
      if (mine !== provSeq.current) return
      if (result.list.length === 0 && result.page > 1) {
        setProvPage(result.page - 1)
        return
      }
      setProviders(result.list)
      setProvTotal(result.total)
    } catch (e) {
      if (mine !== provSeq.current) return
      message.error(e instanceof Error ? e.message : 'AI 模型加载失败')
    } finally {
      if (mine === provSeq.current) setProvLoading(false)
    }
  }, [canManageAi, provKeyword, provPage])
  useEffect(() => { void loadProviders() }, [loadProviders])
  /** 新建之后清掉搜索、回到第一页：供应商按优先级升序排，带着搜索条件新行多半不在结果里。
   *  同优先级的新行排在后面、不一定落在第一页——这里只保证「不带搜索条件」，不保证新行在眼前。 */
  const resetProvView = () => {
    setProvInput('')
    if (provKeyword || provPage !== 1) {
      setProvKeyword('')
      setProvPage(1)
    } else {
      void loadProviders()
    }
  }

  const openCreate = () => {
    setEditing(null)
    setDraft(EMPTY_DRAFT('HTTP_REST'))
    applyPreset('HTTP_REST')   // 模板预填（presets 此刻已加载）
    setTriggerParamsText('{}')
    specForm.resetFields()
    setNewType('HTTP_REST')
    setDrawerOpen(true)
  }

  /** 触发表单 → 请求体（NONE = 无触发；EVENT/CRON 的 params 取文本框 JSON）。返回 null = 入参不是合法 JSON。 */
  const resolveTrigger = (): TriggerForm | undefined | null => {
    if (draft.triggerType === 'NONE') return undefined
    let triggerParams: Record<string, unknown> | undefined
    if (triggerParamsText.trim()) {
      try {
        triggerParams = JSON.parse(triggerParamsText)
      } catch {
        message.warning('触发参数须为合法 JSON 对象')
        return null
      }
    }
    return { ...draft.trigger, params: triggerParams ?? {} }
  }

  /** 新建保存：CHAIN 类型走骨架创建 + 编排画布，其余走配置抽屉。 */
  const saveNew = async () => {
    const basic = await specForm.validateFields()
    if (newType === 'CHAIN') {
      const trigger = resolveTrigger()
      if (trigger === null) return
      setSaving(true)
      try {
        // 表单里的描述/触发/ACL 一并落到骨架（2026-11-29 五域审查：原只取编码与名称，其余三项被静默丢弃）
        await createChain(basic.connCode, basic.connName, {
          description: basic.description, triggerType: draft.triggerType, trigger,
          aclRoles: basic.aclRoles?.length ? basic.aclRoles : null,
        })
        setDrawerOpen(false)
      } catch (e) {
        message.error(e instanceof Error ? e.message : '创建失败')
      } finally {
        setSaving(false)
      }
      return
    }
    await save()
  }

  const openEdit = async (row: ConnSummary) => {
    try {
      const detail = await fetchConnector(row.id)
      setEditing(row)
      setDraft({
        connCode: detail.connCode,
        connName: detail.connName,
        connType: detail.connType,
        description: detail.description ?? '',
        spec: detail.spec,
        triggerType: detail.triggerType ?? 'NONE',
        trigger: detail.trigger ?? {},
      })
      specForm.setFieldsValue({
        connCode: detail.connCode, connName: detail.connName, description: detail.description ?? '',
        aclRoles: detail.aclRoles ?? [],
      })
      setTriggerParamsText(detail.trigger?.params && Object.keys(detail.trigger.params).length
        ? JSON.stringify(detail.trigger.params, null, 2) : '{}')
      setDrawerOpen(true)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载失败')
    }
  }

  const save = async () => {
    const basic = await specForm.validateFields()
    const spec = await panelRef.current?.collect()
    if (!spec) return
    // 触发入参 JSON 校验（EVENT/CRON 才需要）
    let triggerParams: Record<string, unknown> | undefined
    if (draft.triggerType !== 'NONE' && triggerParamsText.trim()) {
      try {
        triggerParams = JSON.parse(triggerParamsText)
      } catch {
        message.warning('触发参数须为合法 JSON 对象')
        return
      }
    }
    const trigger: TriggerForm | undefined = draft.triggerType === 'NONE' ? undefined
      : draft.triggerType === 'EVENT'
        ? { ...draft.trigger, params: triggerParams ?? {} }
        : { ...draft.trigger, params: triggerParams ?? {} }
    setSaving(true)
    try {
      if (editing) {
        await updateConnector(editing.id, {
          connName: basic.connName, connType: draft.connType,
          description: basic.description, spec,
          triggerType: draft.triggerType, trigger,
          aclRoles: basic.aclRoles?.length ? basic.aclRoles : null,
        })
        message.success('已保存')
      } else {
        await createConnector({
          connCode: basic.connCode, connName: basic.connName, connType: draft.connType,
          description: basic.description, spec,
          triggerType: draft.triggerType, trigger,
          aclRoles: basic.aclRoles?.length ? basic.aclRoles : null,
        })
        message.success('连接器已创建（草稿）')
      }
      setDrawerOpen(false)
      await load(1)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const publish = async (row: ConnSummary) => {
    try {
      const r = await publishConnector(row.id)
      message.success(`已发布（版本 v${r.version}）：invoke API 立即可用`)
      await load()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '发布失败')
    }
  }

  const disable = async (row: ConnSummary) => {
    try {
      await disableConnector(row.id)
      message.success('已停用')
      await load()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '停用失败')
    }
  }

  const remove = async (row: ConnSummary) => {
    try {
      await deleteConnector(row.id)
      message.success('已删除')
      await load()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '删除失败')
    }
  }

  const openTest = (row: ConnSummary) => {
    setTesting(row)
    setTestResult(null)
    setParamText('{}')
  }

  const runTest = async () => {
    if (!testing) return
    let params: Record<string, unknown>
    try {
      params = paramText.trim() ? JSON.parse(paramText) : {}
    } catch {
      message.warning('参数须为合法 JSON')
      return
    }
    setTestingBusy(true)
    try {
      setTestResult(await testConnector(testing.id, params))
    } catch (e) {
      message.error(e instanceof Error ? e.message : '试运行失败')
    } finally {
      setTestingBusy(false)
    }
  }

  /** 单步正式调用（v1.27 P3#16）：按 connCode 走已发布版本——计执行日志/触发统计，与试运行（/test 草稿语义）区分。 */
  const runInvoke = async () => {
    if (!testing) return
    let params: Record<string, unknown>
    try {
      params = paramText.trim() ? JSON.parse(paramText) : {}
    } catch {
      message.warning('参数须为合法 JSON')
      return
    }
    setInvokingBusy(true)
    try {
      setTestResult(await invokeConnector(testing.connCode, params))
      message.success('正式调用完成')
    } catch (e) {
      message.error(e instanceof Error ? e.message : '调用失败')
    } finally {
      setInvokingBusy(false)
    }
  }

  const openLogs = async (row: ConnSummary) => {
    setLogsFor(row)
    setLogsLoading(true)
    try {
      const result = await fetchExecLogs(row.id, 1, 20)
      setLogs(result.list)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '日志加载失败')
    } finally {
      setLogsLoading(false)
    }
  }

  const saveProvider = async () => {
    const v = await provForm.validateFields()
    setProvSaving(true)
    try {
      await createAiProvider({
        providerCode: v.providerCode, providerName: v.providerName, baseUrl: v.baseUrl,
        apiKey: v.apiKey, model: v.model, timeoutMs: v.timeoutMs || undefined,
        priority: v.priority ?? undefined, enabled: 1,
      })
      message.success('AI 供应商已创建（key 密文落库）')
      setProvModalOpen(false)
      provForm.resetFields()
      resetProvView()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '创建失败')
    } finally {
      setProvSaving(false)
    }
  }

  const testProvider = async (row: AiProvider) => {
    setProvTestBusyId(row.id)
    try {
      const r = await testAiProvider(row.id)
      if (r.status === 'SUCCESS') {
        message.success(`连通正常（${r.httpStatus}，${r.durationMs}ms）`)
      } else {
        message.warning(`连通失败：${r.error ?? '未知错误'}`)
      }
      await loadProviders()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '测试失败')
    } finally {
      setProvTestBusyId(null)
    }
  }

  const saveCredential = async () => {
    const values = await credForm.validateFields()
    setCredSaving(true)
    try {
      await createCredential({
        credCode: values.credCode, credName: values.credName, authType: values.authType,
        secret: values.secret, extra: values.extra || undefined,
      })
      message.success('凭据已创建（密文落库，不回显）')
      setCredModalOpen(false)
      credForm.resetFields()
      resetCredView()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '凭据创建失败')
    } finally {
      setCredSaving(false)
    }
  }

  /** 保存凭据编辑（v1.27 P3#17）：secret 留空=保持原密文不覆盖；附加信息按表单原样提交（后端：不传=保持原值、空串=清掉）。 */
  const saveCredentialEdit = async () => {
    if (!editingCred) return
    const values = await credEditForm.validateFields()
    setCredSaving(true)
    try {
      await updateCredential(editingCred.id, {
        credName: values.credName, authType: values.authType,
        secret: values.secret || undefined,
        // 清空附加信息要提交空串——此前空值被吞成不传，清空存不上而页面仍提示已更新
        extra: values.extra ?? undefined,
      })
      message.success('凭据已更新（secret 留空则保持原密文）')
      setEditingCred(null)
      await loadCredentials()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '凭据更新失败')
    } finally {
      setCredSaving(false)
    }
  }

  const replayDlqRow = async (row: DlqRecord) => {
    setDlqBusyId(row.id)
    try {
      const r = await replayDlq(row.id)
      if (r.status === 'SUCCESS') {
        message.success(`重放成功（${row.connCode}），已标记 RESOLVED`)
      } else {
        message.warning(`重放仍失败（第 ${r.retryCount} 次），保持 PENDING 待处理`)
      }
      await loadDlq(dlqPage)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '重放失败')
    } finally {
      setDlqBusyId(null)
    }
  }

  const discardDlqRow = async (row: DlqRecord) => {
    setDlqBusyId(row.id)
    try {
      await discardDlq(row.id)
      message.success('已丢弃（保留记录供追溯）')
      await loadDlq(dlqPage)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '丢弃失败')
    } finally {
      setDlqBusyId(null)
    }
  }

  // ===== 编排画布（P3 刀3）=====

  /** 画布之外的连接器属性（描述/触发/ACL）：后端更新为全量覆盖，画布保存时必须原样带回——
   *  2026-11-29 五域审查实锤：原请求体不带触发与 ACL，改一次链就把已配的 CRON/EVENT 触发和白名单清空。 */
  const [chainMeta, setChainMeta] = useState<{
    description?: string; triggerType: string; trigger?: TriggerForm; aclRoles?: string[] | null
  } | null>(null)

  const openChainEditor = async (row: ConnSummary) => {
    try {
      const detail = await fetchConnector(row.id)
      const spec = detail.spec as Record<string, unknown>
      const flow = chainFlowWithLayout(spec)
      // 存最新详情而不是列表行：行是加载列表时的快照，状态/名称可能已被别的页面改过
      // （「已发布」判断与保存时带回的名称都以它为准）
      setChainConn(detail)
      setChainFlow(flow)
      chainSavedRef.current = chainSnapshot(flow)
      setChainMeta({
        description: detail.description ?? undefined,
        triggerType: detail.triggerType ?? 'NONE',
        trigger: detail.trigger ?? {},
        aclRoles: detail.aclRoles ?? null,
      })
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载失败')
    }
  }

  /** 新建编排链：先落一个最小合法链骨架（s1 占位步骤），随即进入画布编辑。 */
  const createChain = async (code: string, name: string, extras: {
    description?: string; triggerType: string; trigger?: TriggerForm; aclRoles?: string[] | null
  }) => {
    const spec = {
      schemaVersion: 2,
      steps: [{
        key: 's1', type: 'HTTP_REST',
        spec: { schemaVersion: 1, method: 'GET', url: 'https://example.com/api' }, // 占位 URL，用户必改（v1.27 P1#6：不再默认指向本地）
      }],
    }
    const resp = await createConnector({
      connCode: code, connName: name, connType: 'CHAIN',
      description: extras.description, spec: spec as unknown as Record<string, unknown>,
      triggerType: extras.triggerType as TriggerType, trigger: extras.trigger, aclRoles: extras.aclRoles,
    })
    message.success('编排链已创建（骨架）——请编辑步骤后发布')
    const row: ConnSummary = {
      id: resp.id, connCode: resp.connCode, connName: resp.connName,
      connType: 'CHAIN', status: resp.status, currentVersion: resp.currentVersion,
      description: resp.description ?? null, triggerType: resp.triggerType ?? 'NONE',
      updatedAt: resp.updatedAt ?? null,
    }
    const flow = chainFlowWithLayout(spec)
    setChainConn(row)
    setChainFlow(flow)
    chainSavedRef.current = chainSnapshot(flow)
    setChainMeta(extras)
  }

  /**
   * 画布 → 链 spec 落库（「保存」与「保存并试运行」共用）。成功返回 true；
   * 结构非法 / 后端拒绝各自提示后返回 false。
   */
  const persistChain = async (): Promise<boolean> => {
    if (!chainConn) return false
    let spec: Record<string, unknown>
    try {
      spec = flowToChain(chainFlow)
    } catch (e) {
      message.warning(e instanceof Error ? e.message : '链结构不合法')
      return false
    }
    setChainSaving(true)
    try {
      await updateConnector(chainConn.id, {
        connName: chainConn.connName, connType: 'CHAIN', spec,
        // 后端全量覆盖：描述/触发/ACL 取进入画布时的最新详情原样带回
        description: chainMeta?.description ?? chainConn.description ?? undefined,
        triggerType: (chainMeta?.triggerType ?? 'NONE') as TriggerType,
        trigger: chainMeta?.trigger,
        aclRoles: chainMeta?.aclRoles?.length ? chainMeta.aclRoles : null,
      } as never)
      chainSavedRef.current = chainSnapshot(chainFlow)
      return true
    } catch (e) {
      message.error(e instanceof Error ? e.message : '保存失败')
      return false
    } finally {
      setChainSaving(false)
    }
  }

  const saveChain = async () => {
    if (!(await persistChain())) return
    message.success('编排链已保存')
    setChainConn(null)
    await load(1)
  }

  const openChainTest = () => {
    // 整链试运行执行的是服务端已保存的链。画布有未保存修改时直接放行，跑出来的是上一次保存的链、
    // 结果却显示在当前画布之下（2026-12-06 e2e 实锤）——先保存再试
    if (chainSnapshot(chainFlow) !== chainSavedRef.current) {
      if (chainConn?.status === 'PUBLISHED') {
        // 已发布链的修改存不上（后端拒绝，须先停用）：没有「保存并试运行」这条路，说明白而不是让保存去报错
        message.warning('已发布的编排链不能保存修改：要试运行画布上的修改，请先停用')
        return
      }
      setChainTestConfirmOpen(true)
      return
    }
    setChainTestOpen(true)
    setChainTestResult(null)
  }

  /** 确认框「保存并试运行」：存不上（结构非法 / 后端拒绝，已各自提示）就回到画布。 */
  const saveChainAndTest = async () => {
    if (!(await persistChain())) {
      setChainTestConfirmOpen(false)
      return
    }
    setChainTestConfirmOpen(false)
    void load(1)
    setChainTestOpen(true)
    setChainTestResult(null)
  }

  /**
   * 关画布：上面还压着确认框 / 试运行弹窗时不关。弹窗入场动画的约 0.3 秒里焦点仍留在画布页脚，
   * 此刻按 Esc 由画布处理——画布关了，试运行弹窗留下成为没有链的孤儿（「执行」静默无反应）。
   */
  const closeChainEditor = () => {
    if (chainTestOpen || chainTestConfirmOpen) return
    setChainConn(null)
  }

  const runChainTest = async () => {
    if (!chainConn) return
    let params: Record<string, unknown>
    try {
      params = chainTestParams.trim() ? JSON.parse(chainTestParams) : {}
    } catch {
      message.warning('参数须为合法 JSON')
      return
    }
    setChainTestBusy(true)
    try {
      setChainTestResult(await testConnector(chainConn.id, params))
    } catch (e) {
      message.error(e instanceof Error ? e.message : '试运行失败')
    } finally {
      setChainTestBusy(false)
    }
  }

  const columns = [
    { title: 'Code', dataIndex: 'connCode', width: 150 },
    { title: '名称', dataIndex: 'connName', width: 160 },
    {
      title: '类型', dataIndex: 'connType', width: 130,
      render: (t: string) => CONN_TYPES.find((c) => c.value === t)?.label ?? t,
    },
    {
      title: '状态', dataIndex: 'status', width: 100,
      render: (s: string) => <Tag color={STATUS_COLORS[s]}>{s}</Tag>,
    },
    {
      title: '触发', dataIndex: 'triggerType', width: 90,
      render: (t: string) => t && t !== 'NONE'
        ? <Tag color={t === 'EVENT' ? 'geekblue' : 'purple'}>{t}</Tag> : <Typography.Text type="secondary">-</Typography.Text>,
    },
    { title: '版本', dataIndex: 'currentVersion', width: 70, render: (v: number) => `v${v}` },
    { title: '描述', dataIndex: 'description', ellipsis: true },
    {
      title: '操作', width: 340,
      render: (_: unknown, row: ConnSummary) => (
        <Space>
          {row.connType === 'CHAIN' ? (
            <Button size="small" disabled={!canManage}
              onClick={() => void openChainEditor(row)}>编排</Button>
          ) : (
            row.status !== 'PUBLISHED' && (
              <Button size="small" disabled={!canManage} onClick={() => openEdit(row)}>编辑</Button>
            )
          )}
          {row.status !== 'PUBLISHED' && (
            <Popconfirm title="发布该连接器？" description="生成不可变版本快照并开放 invoke 调用。"
              onConfirm={() => publish(row)} disabled={!canManage}>
              <Button size="small" type="primary" icon={<RocketOutlined />} disabled={!canManage}>发布</Button>
            </Popconfirm>
          )}
          {row.status === 'PUBLISHED' && (
            <Popconfirm title="停用后 invoke 立即失败，确定？" onConfirm={() => disable(row)} disabled={!canManage}>
              <Button size="small" danger disabled={!canManage}>停用</Button>
            </Popconfirm>
          )}
          {/* 试运行走 conn:manage、正式调用走 conn:invoke、执行日志走 conn:manage（此前均未门控） */}
          <Button size="small" icon={<SendOutlined />} disabled={!canManage && !canInvoke} onClick={() => openTest(row)}>测试</Button>
          <Button size="small" disabled={!canManage} onClick={() => openLogs(row)}>日志</Button>
          {row.status !== 'PUBLISHED' && (
            <Popconfirm title="删除该连接器？" onConfirm={() => remove(row)} disabled={!canManage}>
              <Button size="small" danger icon={<DeleteOutlined />} disabled={!canManage} />
            </Popconfirm>
          )}
        </Space>
      ),
    },
  ]

  return (
    <Card
      title={<Typography.Text strong>集成编排器</Typography.Text>}
      extra={
        <Space>
          <Button type="primary" icon={<PlusOutlined />} disabled={!canManage} onClick={openCreate}>
            新建连接器
          </Button>
          <Button icon={<ReloadOutlined />} onClick={() => load(1)} />
        </Space>
      }
    >
      <Tabs defaultActiveKey="connectors" items={[
        {
          key: 'connectors', label: '连接器',
          children: (
            <Table rowKey="id" size="middle" loading={loading} dataSource={data} columns={columns}
              pagination={{
                current: page, total, pageSize: 15, showSizeChanger: false,
                onChange: (p) => load(p),
              }} />
          ),
        },
        {
          key: 'ai', label: 'AI 模型',
          children: (
            <Card title={<Typography.Text strong>AI 供应商（降级链按优先级升序；ai-gateway 30s 热加载）</Typography.Text>}
              extra={
                <Space>
                  <Input.Search placeholder="按 Code / 名称搜索" allowClear style={{ width: 220 }}
                    disabled={!canManageAi} value={provInput} onChange={(e) => setProvInput(e.target.value)}
                    onSearch={(v) => { setProvKeyword(v.trim()); setProvPage(1) }} />
                  <Button type="primary" size="small" icon={<PlusOutlined />} disabled={!canManageAi}
                    onClick={() => setProvModalOpen(true)}>新建供应商</Button>
                </Space>
              } styles={{ body: { paddingInline: 0 } }}>
              <Table rowKey="id" size="small" dataSource={providers} loading={provLoading}
                pagination={{ current: provPage, pageSize: PROV_PAGE_SIZE, total: provTotal, showSizeChanger: false,
                  showTotal: (t) => `共 ${t} 条`, onChange: (p) => setProvPage(p) }}
                columns={[
                  { title: 'Code', dataIndex: 'providerCode', width: 140 },
                  { title: '名称', dataIndex: 'providerName', width: 160 },
                  { title: 'Base URL', dataIndex: 'baseUrl', ellipsis: true },
                  { title: '模型', dataIndex: 'model', width: 140 },
                  { title: '优先级', dataIndex: 'priority', width: 80 },
                  {
                    title: '状态', dataIndex: 'enabled', width: 90,
                    render: (v: boolean) => <Tag color={v ? 'green' : 'default'}>{v ? '启用' : '停用'}</Tag>,
                  },
                  {
                    title: '操作', width: 190,
                    render: (_: unknown, row: AiProvider) => (
                      <Space>
                        <Button size="small" loading={provTestBusyId === row.id}
                          onClick={() => void testProvider(row)}>测试</Button>
                        {/* 确认文案跟着按钮的动作走：此前写死成停用那一句，点「启用」也被问「停用后……」 */}
                        <Popconfirm title={row.enabled ? '停用后 ai-gateway 将跳过该供应商，确定？'
                          : '启用后 ai-gateway 将恢复调用该供应商，确定？'}
                          onConfirm={() => {
                            void updateAiProvider(row.id, { enabled: row.enabled ? 0 : 1 })
                              .then(loadProviders)
                              .catch((e: unknown) => message.error(e instanceof Error ? e.message : '操作失败'))
                          }} disabled={!canManageAi}>
                          <Button size="small" disabled={!canManageAi}>{row.enabled ? '停用' : '启用'}</Button>
                        </Popconfirm>
                        <Popconfirm title="删除该供应商？" onConfirm={() => {
                          void deleteAiProvider(row.id).then(loadProviders)
                            .catch((e: unknown) => message.error(e instanceof Error ? e.message : '删除失败'))
                        }} disabled={!canManageAi}>
                          <Button size="small" danger icon={<DeleteOutlined />} disabled={!canManageAi} />
                        </Popconfirm>
                      </Space>
                    ),
                  },
                ]} />
            </Card>
          ),
        },
        {
          key: 'credentials', label: '凭据库',
          children: (
            <Card title={<Typography.Text strong>凭据（密文落库，仅写不读）</Typography.Text>}
              extra={
                <Space>
                  <Input.Search placeholder="按 Code / 名称搜索" allowClear style={{ width: 220 }}
                    disabled={!canView} value={credInput} onChange={(e) => setCredInput(e.target.value)}
                    onSearch={(v) => { setCredKeyword(v.trim()); setCredPage(1) }} />
                  <Button type="primary" size="small" icon={<PlusOutlined />} disabled={!canManage}
                    onClick={() => setCredModalOpen(true)}>新建凭据</Button>
                </Space>
              } styles={{ body: { paddingInline: 0 } }}>
              <Table rowKey="id" size="small" dataSource={credentials} loading={credLoading}
                pagination={{ current: credPage, pageSize: CRED_PAGE_SIZE, total: credTotal, showSizeChanger: false,
                  showTotal: (t) => `共 ${t} 条`, onChange: (p) => setCredPage(p) }}
                columns={[
                  { title: 'Code', dataIndex: 'credCode', width: 160 },
                  { title: '名称', dataIndex: 'credName', width: 180 },
                  { title: '认证类型', dataIndex: 'authType', width: 160 },
                  {
                    title: '附加信息', dataIndex: 'extra', ellipsis: true,
                    render: (v: string | null) => v ? <Typography.Text code>{v}</Typography.Text> : '-',
                  },
                  {
                    title: '操作', width: 130,
                    render: (_: unknown, row: Credential) => (
                      <Space>
                        <Button size="small" icon={<EditOutlined />} disabled={!canManage}
                          title="编辑凭据（secret 留空=不覆盖）"
                          onClick={() => {
                            setEditingCred(row)
                            credEditForm.setFieldsValue({
                              credName: row.credName, authType: row.authType, secret: undefined, extra: row.extra ?? undefined,
                            })
                          }} />
                        <Popconfirm title="删除凭据？引用它的连接器将无法发布。" onConfirm={() => {
                          void deleteCredential(row.id).then(loadCredentials)
                            .catch((e: unknown) => message.error(e instanceof Error ? e.message : '删除失败'))
                        }} disabled={!canManage}>
                          <Button size="small" danger icon={<DeleteOutlined />} disabled={!canManage} />
                        </Popconfirm>
                      </Space>
                    ),
                  },
                ]} />
            </Card>
          ),
        },
        {
          key: 'dlq', label: '死信队列',
          children: (
            <Card title={<Typography.Text strong>触发死信（EVENT/CRON 执行失败；重放原样重投入参）</Typography.Text>}
              extra={
                <Space>
                  <Select style={{ width: 150 }} value={dlqStatus}
                    onChange={(v) => { setDlqStatus(v); void loadDlq(1, v) }}
                    options={[
                      { value: 'PENDING', label: '待重放' },
                      { value: 'RESOLVED', label: '已恢复' },
                      { value: 'DISCARDED', label: '已丢弃' },
                      { value: '', label: '全部' },
                    ]} />
                  <Button icon={<ReloadOutlined />} onClick={() => void loadDlq(dlqPage)} />
                </Space>
              }
              styles={{ body: { paddingInline: 0 } }}>
              <Table rowKey="id" size="small" loading={dlqLoading} dataSource={dlq}
                pagination={{
                  current: dlqPage, total: dlqTotal, pageSize: 15, showSizeChanger: false,
                  onChange: (p) => void loadDlq(p),
                }}
                expandable={{
                  expandedRowRender: (row) => (
                    <div style={{ display: 'grid', gap: 8 }}>
                      <div>
                        <Typography.Text type="secondary">入参（重放原样重投）：</Typography.Text>
                        <pre style={{ margin: '4px 0 0', padding: 8, fontSize: 12, background: token.colorFillQuaternary }}>
                          {row.payloadJson}
                        </pre>
                      </div>
                      {row.errorMsg && (
                        <div>
                          <Typography.Text type="secondary">失败原因：</Typography.Text>
                          <Typography.Text type="danger" style={{ marginLeft: 8 }}>{row.errorMsg}</Typography.Text>
                        </div>
                      )}
                    </div>
                  ),
                }}
                columns={[
                  { title: 'ID', dataIndex: 'id', width: 70 },
                  { title: '连接器', dataIndex: 'connCode', width: 160 },
                  { title: '版本', dataIndex: 'connVersion', width: 70, render: (v: number) => `v${v}` },
                  {
                    title: '触发', dataIndex: 'triggerType', width: 80,
                    render: (t: string) => <Tag color={t === 'EVENT' ? 'geekblue' : 'purple'}>{t}</Tag>,
                  },
                  { title: '来源', dataIndex: 'source', width: 190, ellipsis: true },
                  {
                    title: '状态', dataIndex: 'status', width: 90,
                    render: (s: string) => (
                      <Tag color={s === 'PENDING' ? 'red' : s === 'RESOLVED' ? 'green' : 'default'}>
                        {s === 'PENDING' ? '待重放' : s === 'RESOLVED' ? '已恢复' : '已丢弃'}
                      </Tag>
                    ),
                  },
                  { title: '重试', dataIndex: 'retryCount', width: 60 },
                  { title: '时间', dataIndex: 'createdAt', width: 165 },
                  {
                    title: '操作', width: 170,
                    render: (_: unknown, row: DlqRecord) => (
                      <Space>
                        {row.status === 'PENDING' && (
                          // 转圈延迟出：目标不可达时重放几十毫秒就返回，立即出现又消失的加载图标会卡在离场态；
                          // 这段空窗里靠 disabled 挡重复提交（否则 300ms 内连点会投两次）
                          <Button size="small" loading={dlqBusyId === row.id ? { delay: 300 } : false}
                            disabled={!canManage || dlqBusyId === row.id}
                            onClick={() => void replayDlqRow(row)}>重放</Button>
                        )}
                        {row.status === 'PENDING' && (
                          <Popconfirm title="丢弃该死信？保留记录供追溯。" onConfirm={() => void discardDlqRow(row)}
                            disabled={!canManage}>
                            <Button size="small" danger disabled={!canManage}>丢弃</Button>
                          </Popconfirm>
                        )}
                      </Space>
                    ),
                  },
                ]} />
            </Card>
          ),
        },
      ]} />

      <Drawer
        title={editing ? `编辑连接器：${editing.connName}` : '新建连接器'}
        width={760} open={drawerOpen} onClose={() => setDrawerOpen(false)}
        extra={<Button type="primary" loading={saving} disabled={!canManage} onClick={saveNew}>保存</Button>}
        destroyOnClose
      >
        <Form form={specForm} layout="vertical">
          <Space size="large" style={{ display: 'flex' }} wrap>
            <Form.Item name="connCode" label="Code（租户内唯一，invoke 路径段）"
              rules={[
                { required: true, message: '必填' },
                { pattern: /^[a-z][a-z0-9_]{2,63}$/, message: '小写字母开头，仅小写字母/数字/下划线，3~64 位' },
              ]}
              style={{ marginBottom: 0 }}>
              <Input placeholder="如 erp_stock" disabled={!!editing} style={{ width: 240 }} />
            </Form.Item>
            <Form.Item name="connName" label="名称" rules={[{ required: true, message: '必填' }]}
              style={{ marginBottom: 0 }}>
              <Input placeholder="如 ERP 库存查询" style={{ width: 200 }} />
            </Form.Item>
          </Space>
          <Space size="large" style={{ display: 'flex', marginTop: 12 }} wrap>
            <Form.Item label="类型" style={{ marginBottom: 0 }}>
              <Select style={{ width: 200 }} value={editing ? draft.connType : newType}
                disabled={!!editing}
                onChange={(t) => { setNewType(t); setDraft((d) => ({ ...d, connType: t as ConnType })); applyPreset(t as ConnType) }}
                options={CONN_TYPES} />
            </Form.Item>
            {newType === 'CHAIN' && !editing && (
              <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
                保存后将进入编排画布：沿主线添加步骤节点，步骤间以上游输出传参。
              </Typography.Text>
            )}
            <Form.Item name="description" label="描述" style={{ marginBottom: 0, minWidth: 320 }}>
              <Input placeholder="用途说明（可选）" />
            </Form.Item>
            <Form.Item name="aclRoles" label="调用白名单角色"
              tooltip="留空=租户内所有持有调用权限的用户可运行时 invoke；填写角色代码（如 ADMINS）后仅命中角色可调用"
              style={{ marginBottom: 0, minWidth: 260 }}>
              <Select mode="tags" placeholder="留空=不限制" tokenSeparators={[',']}
                options={roleOptions} />
            </Form.Item>
          </Space>
        </Form>
        {templateVars.length > 0 && (
          <Alert type="info" showIcon style={{ marginTop: 12 }}
            message={'模板变量：触发时由触发入参替换（事件载荷 / 定时参数），写法 {{变量名}}'}
            description={templateVars.map((v) => `{{${v.name}}} ${v.description}`).join('；')} />
        )}
        <div style={{ marginTop: 20 }}>
          <ConnectorConfigPanel
            ref={panelRef} connType={draft.connType}
            // 新建态=draft.spec 承载当前类型的模板（v1.46 e2e 实锤：此前新建态恒传 {}，
            // 「从模板新建」预填从未进表单；且每次渲染新对象致面板重置——见 ConnectorConfigPanel）
            spec={draft.spec} />
        </div>
        <Card size="small" title="触发（P2-2：发布后生效；随版本快照不可变）" style={{ marginTop: 16 }}>
          <Space size="large" style={{ display: 'flex' }} wrap>
            <Form.Item label="触发方式" style={{ marginBottom: 0 }}>
              <Select style={{ width: 200 }} value={draft.triggerType}
                onChange={(t) => setDraft((d) => ({ ...d, triggerType: t }))}
                options={TRIGGER_TYPES} />
            </Form.Item>
            {draft.triggerType === 'EVENT' && (
              <>
                <Form.Item label="订阅主题（平台既有）" style={{ marginBottom: 0 }}>
                  <Select style={{ width: 220 }} showSearch value={draft.trigger.topic}
                    onChange={(v) => setDraft((d) => ({
                      ...d, trigger: { ...d.trigger, topic: v, tag: undefined },
                    }))}
                    options={Object.keys(EVENT_TOPICS).map((t) => ({ value: t, label: t }))} />
                </Form.Item>
                <Form.Item label="事件（tag）" style={{ marginBottom: 0 }}>
                  <Select style={{ width: 240 }} showSearch value={draft.trigger.tag}
                    onChange={(v) => setDraft((d) => ({ ...d, trigger: { ...d.trigger, tag: v } }))}
                    options={(draft.trigger.topic ? EVENT_TOPICS[draft.trigger.topic] : [])
                      .map((t) => ({ value: t, label: t }))} />
                </Form.Item>
              </>
            )}
            {draft.triggerType === 'CRON' && (
              <Form.Item label="Cron（Spring 6 段：秒 分 时 日 月 周）" style={{ marginBottom: 0 }}>
                <Input style={{ width: 240, fontFamily: 'monospace' }} placeholder="0 */5 * * * *"
                  value={draft.trigger.cron}
                  onChange={(e) => setDraft((d) => ({ ...d, trigger: { ...d.trigger, cron: e.target.value } }))} />
              </Form.Item>
            )}
          </Space>
          {draft.triggerType !== 'NONE' && (
            <div style={{ marginTop: 12 }}>
              <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>
                触发入参默认值 JSON（EVENT 触发时事件 payload 覆盖同名键；可用 {'{{param}}'} 渲染进 URL/模板）
              </Typography.Text>
              <Input.TextArea rows={3} value={triggerParamsText} style={{ fontFamily: 'monospace' }}
                onChange={(e) => setTriggerParamsText(e.target.value)} />
            </div>
          )}
        </Card>
      </Drawer>

      <Modal
        title={`执行：${testing?.connName ?? ''}`}
        open={!!testing} onCancel={() => setTesting(null)} footer={null} width={680}>
        <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
          参数（JSON 对象；必填参数须齐备）——试运行按当前 spec 执行（草稿亦可，计日志 trigger=MANUAL）；正式调用按编码走已发布版本（计日志 trigger=API）
        </Typography.Text>
        <Input.TextArea rows={4} value={paramText} onChange={(e) => setParamText(e.target.value)}
          style={{ fontFamily: 'monospace' }} />
        <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
          <Button type="primary" icon={<SendOutlined />} loading={testingBusy} disabled={!canManage}
            onClick={runTest}>试运行（草稿语义）</Button>
          <Button icon={<ThunderboltOutlined />} loading={invokingBusy}
            disabled={testing?.status !== 'PUBLISHED' || !canInvoke}
            title={testing?.status !== 'PUBLISHED' ? '仅已发布连接器可正式调用'
              : !canInvoke ? '需要 conn:invoke 权限' : '按编码调用已发布版本，计执行日志'}
            onClick={runInvoke}>正式调用</Button>
        </div>
        {testResult && (
          <>
          <Button size="small" style={{ marginTop: 12 }} loading={testingBusy} disabled={!canManage}
            onClick={runTest}>重放（同参重试）</Button>
          <Descriptions size="small" column={2} style={{ marginTop: 8 }} bordered>
            <Descriptions.Item label="状态">
              <Tag color={testResult.status === 'SUCCESS' ? 'green' : 'red'}>{testResult.status}</Tag>
            </Descriptions.Item>
            <Descriptions.Item label="耗时">{testResult.durationMs}ms</Descriptions.Item>
            <Descriptions.Item label="HTTP">{testResult.httpStatus ?? '-'}</Descriptions.Item>
            <Descriptions.Item label="行数">{testResult.rowsReturned ?? '-'}</Descriptions.Item>
          </Descriptions>
          </>
        )}
        {testResult?.body && (
          <pre style={{
            maxHeight: 280, overflow: 'auto', marginTop: 12, padding: 12, fontSize: 12,
            background: token.colorFillQuaternary,
          }}>{testResult.body}</pre>
        )}
        {testResult?.error && (
          <Typography.Text type="danger" style={{ display: 'block', marginTop: 12 }}>
            {testResult.error}
          </Typography.Text>
        )}
      </Modal>

      <Modal
        title={`执行日志：${logsFor?.connName ?? ''}`}
        open={!!logsFor} onCancel={() => setLogsFor(null)} footer={null} width={860}>
        <Table rowKey="id" size="small" loading={logsLoading} dataSource={logs}
          pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
          columns={[
            { title: '时间', dataIndex: 'createdAt', width: 165 },
            { title: '触发', dataIndex: 'triggerType', width: 80 },
            {
              title: '状态', dataIndex: 'status', width: 95,
              render: (s: string) => (
                <Tag color={s === 'SUCCESS' ? 'green' : s === 'BLOCKED' ? 'orange' : 'red'}>{s}</Tag>
              ),
            },
            { title: 'HTTP', dataIndex: 'httpStatus', width: 70, render: (v: number | null) => v ?? '-' },
            { title: '行数', dataIndex: 'rowsReturned', width: 70, render: (v: number | null) => v ?? '-' },
            { title: '耗时(ms)', dataIndex: 'durationMs', width: 90 },
            { title: '错误', dataIndex: 'errorMsg', ellipsis: true },
          ]}
          expandable={{
            rowExpandable: (l) => !!l.stepsJson,
            expandedRowRender: (l) => (
              <pre style={{ margin: 0, padding: 8, fontSize: 12, background: token.colorFillQuaternary }}>
                {l.stepsJson}
              </pre>
            ),
          }} />
      </Modal>

      <Modal
        title={chainConn ? `编排：${chainConn.connName}` : '编排'}
        open={!!chainConn} onCancel={closeChainEditor} width={1100}
        footer={
          <Space>
            <Button onClick={closeChainEditor}>取消</Button>
            {/* 保存在途时禁用：画布随后会因保存成功而关闭，此刻打开的试运行弹窗会成为没有链的孤儿 */}
            <Button icon={<SendOutlined />} ref={chainTestBtnRef} disabled={chainSaving} onClick={openChainTest}>
              整链试运行
            </Button>
            <Button type="primary" loading={chainSaving} disabled={!canManage} onClick={saveChain}>保存</Button>
          </Space>
        }>
        <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
          沿主线连线决定执行顺序；步骤节点右下橙色圆点拖出条件分支（SpEL 按序求值，命中跳转；
          留空 = 默认分支）。点击步骤节点配置连接参数与入参；上游步骤输出经
          {'{{steps.步骤key.body.字段}}'} 引用。保存后重新发布生效。
        </Typography.Text>
        <FlowDesigner value={chainFlow} onChange={setChainFlow}
          nodeTypes={ORCHESTRATION_NODE_TYPES} height={430} />
      </Modal>

      <Modal
        title="画布有未保存的修改"
        open={chainTestConfirmOpen}
        onOk={saveChainAndTest} onCancel={() => setChainTestConfirmOpen(false)}
        okText="保存并试运行" cancelText="取消"
        confirmLoading={chainSaving}
        // 保存请求在途时不给关：关了保存照常落库、试运行弹窗照样弹出，确认框与保存各走各的
        cancelButtonProps={{ disabled: chainSaving }}
        closable={!chainSaving} keyboard={!chainSaving} maskClosable={false}
        width={416}>
        整链试运行执行的是已保存的链。要按画布当前内容试运行，需先保存。
      </Modal>

      <Modal
        title={`整链试运行：${chainConn?.connName ?? ''}`}
        open={chainTestOpen} onCancel={() => setChainTestOpen(false)} footer={null} width={640}
        // 关闭后焦点还给画布页脚按钮：经确认框打开时，弹窗库记下的「打开前元素」是确认框的确定键
        // （那时它还在离场），焦点还过去落空——之后 Esc 关不掉画布
        afterOpenChange={(open) => { if (!open) chainTestBtnRef.current?.focus() }}>
        <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
          调用入参（JSON 对象；覆盖步骤静态入参）
        </Typography.Text>
        <Input.TextArea rows={4} value={chainTestParams} style={{ fontFamily: 'monospace' }}
          onChange={(e) => setChainTestParams(e.target.value)} />
        <Button type="primary" icon={<SendOutlined />} loading={chainTestBusy}
          onClick={runChainTest} style={{ marginTop: 12 }}>执行</Button>
        {chainTestResult && (
          <>
            <Descriptions size="small" column={2} style={{ marginTop: 16 }} bordered>
              <Descriptions.Item label="状态">
                <Tag color={chainTestResult.status === 'SUCCESS' ? 'green' : 'red'}>
                  {chainTestResult.status}
                </Tag>
              </Descriptions.Item>
              <Descriptions.Item label="耗时">{chainTestResult.durationMs}ms</Descriptions.Item>
              <Descriptions.Item label="HTTP">{chainTestResult.httpStatus ?? '-'}</Descriptions.Item>
              <Descriptions.Item label="错误">{chainTestResult.error ?? '-'}</Descriptions.Item>
            </Descriptions>
            {chainTestResult.body && (
              <pre style={{
                maxHeight: 220, overflow: 'auto', marginTop: 12, padding: 12, fontSize: 12,
                background: token.colorFillQuaternary,
              }}>{chainTestResult.body}</pre>
            )}
          </>
        )}
      </Modal>

      <Modal
        title="新建 AI 供应商" open={provModalOpen} onCancel={() => setProvModalOpen(false)}
        onOk={saveProvider} confirmLoading={provSaving} destroyOnClose>
        <Form form={provForm} layout="vertical">
          <Form.Item name="providerCode" label="Code"
            rules={[
              { required: true, message: '必填' },
              { pattern: /^[a-z][a-z0-9_]{2,63}$/, message: '小写字母开头，仅小写字母/数字/下划线，3~64 位' },
            ]}>
            <Input placeholder="如 glm_main" />
          </Form.Item>
          <Form.Item name="providerName" label="名称" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 智谱主模型" />
          </Form.Item>
          <Form.Item name="baseUrl" label="Base URL（OpenAI 兼容）" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="https://open.bigmodel.cn/api/paas/v4" style={{ fontFamily: 'monospace' }} />
          </Form.Item>
          <Form.Item name="apiKey" label="API Key（保存后不可查看，仅可覆盖更新）" rules={[{ required: true, message: '必填' }]}>
            <Input.Password placeholder="sk-..." autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="model" label="默认模型" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 glm-4-flash" />
          </Form.Item>
          <Space size="large" style={{ display: 'flex' }} wrap>
            <Form.Item name="priority" label="降级优先级（越小越先）" initialValue={100} style={{ marginBottom: 0 }}>
              <InputNumber min={1} max={999} style={{ width: 140 }} />
            </Form.Item>
            <Form.Item name="timeoutMs" label="超时(ms)" initialValue={60000} style={{ marginBottom: 0 }}>
              <InputNumber min={1000} max={120000} step={1000} style={{ width: 130 }} />
            </Form.Item>
          </Space>
        </Form>
      </Modal>

      <Modal
        title="新建凭据" open={credModalOpen} onCancel={() => setCredModalOpen(false)}
        onOk={saveCredential} confirmLoading={credSaving} destroyOnClose>
        <Form form={credForm} layout="vertical">
          <Form.Item name="credCode" label="Code"
            rules={[
              { required: true, message: '必填' },
              { pattern: /^[a-z][a-z0-9_]{2,63}$/, message: '小写字母开头，仅小写字母/数字/下划线，3~64 位' },
            ]}>
            <Input placeholder="如 cred_erp_main" />
          </Form.Item>
          <Form.Item name="credName" label="名称" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 ERP 主凭据" />
          </Form.Item>
          <Form.Item name="authType" label="认证类型" rules={[{ required: true, message: '必填' }]}>
            <Select options={[
              { value: 'BEARER', label: 'Bearer Token' },
              { value: 'BASIC', label: 'Basic（填 user:password）' },
              { value: 'API_KEY_HEADER', label: 'API Key（自定义头）' },
              { value: 'JDBC_PASSWORD', label: '数据库密码（JDBC 连接器用）' },
              { value: 'SMTP', label: 'SMTP 密码（邮件连接器用）' },
              { value: 'WEBHOOK_SECRET', label: 'Webhook 加签密钥（钉钉/飞书机器人）' },
            ]} />
          </Form.Item>
          <Form.Item name="secret" label="凭据值（保存后不可查看，仅可覆盖）"
            rules={[{ required: true, message: '必填' }]}>
            <Input.Password placeholder="Token / user:password / 密码" autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="extra" label={'附加信息 JSON（如 {"headerName":"X-Api-Key"}，可选）'}>
            <Input placeholder='{"headerName":"X-Api-Key"}' style={{ fontFamily: 'monospace' }} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`编辑凭据：${editingCred?.credCode ?? ''}`} open={!!editingCred} onCancel={() => setEditingCred(null)}
        onOk={saveCredentialEdit} confirmLoading={credSaving} destroyOnClose>
        <Form form={credEditForm} layout="vertical">
          <Form.Item name="credName" label="名称" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 ERP 主凭据" />
          </Form.Item>
          <Form.Item name="authType" label="认证类型" rules={[{ required: true, message: '必填' }]}>
            <Select options={[
              { value: 'BEARER', label: 'Bearer Token' },
              { value: 'BASIC', label: 'Basic（填 user:password）' },
              { value: 'API_KEY_HEADER', label: 'API Key（自定义头）' },
              { value: 'JDBC_PASSWORD', label: '数据库密码（JDBC 连接器用）' },
              { value: 'SMTP', label: 'SMTP 密码（邮件连接器用）' },
              { value: 'WEBHOOK_SECRET', label: 'Webhook 加签密钥（钉钉/飞书机器人）' },
            ]} />
          </Form.Item>
          <Form.Item name="secret" label="凭据值（留空=保持原密文；填写则覆盖，仍不回显）">
            <Input.Password placeholder="不修改请留空" autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="extra" label={'附加信息 JSON（可选）'} style={{ marginBottom: 0 }}>
            <Input placeholder='{"headerName":"X-Api-Key"}' style={{ fontFamily: 'monospace' }} />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  )
}
