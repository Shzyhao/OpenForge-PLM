import { forwardRef, useEffect, useImperativeHandle, useMemo } from 'react'
import type { ComponentRef } from 'react'
import { Button, Form, Input, InputNumber, Select, Space, Spin, Switch, Typography, message } from 'antd'
import type { SelectProps } from 'antd'
import { PlusOutlined, DeleteOutlined } from '@ant-design/icons'
import type { ConnType, Credential } from '../api/connector'
import { useCredentialOptions } from './useCredentialOptions'

/**
 * 连接器配置面板（NodeConfigPanel，集成编排器 MVP 设计 §8 关键预留点）：
 * 全部配置表单收于此组件，P3 多步骤编排画布上每个步骤节点直接复用。
 * spec 契约见集成编排器 MVP 设计 §4.1（schemaVersion=1）。
 */

export interface ParamDef {
  name: string
  required: boolean
}

/** 父组件经 ref 调用 collect：表单校验失败返回 null（错误提示由表单自带）。 */
export interface ConnectorConfigPanelHandle {
  collect: () => Promise<Record<string, unknown> | null>
}

interface Props {
  connType: ConnType
  spec: Record<string, unknown>
}

/** 凭据按认证类型分给不同的下拉（后端各连接器类型只认对应的认证类型） */
const HTTP_CRED = (c: Credential) => c.authType !== 'JDBC_PASSWORD'
const JDBC_CRED = (c: Credential) => c.authType === 'JDBC_PASSWORD'
const WEBHOOK_CRED = (c: Credential) => c.authType === 'WEBHOOK_SECRET'

type CredentialOptions = ReturnType<typeof useCredentialOptions>

/**
 * 凭据下拉：输入即按关键字查列表接口（远程搜索），选项 = 当前搜索结果 ∪ 表单已引用的凭据。
 * 凭据库列表是服务端分页的，下拉不能再吃页面的「前 N 条」——否则排在后面的凭据选不到。
 * rest 是 Form.Item 注入给直接子元素的 value / onChange 等，必须原样透传给 Select——
 * 不透传的话下拉显示与选项都对，只是选了也不进表单（单测「已选凭据保标签」抓到过）。
 * ref 同理：React 18 下 Form.Item 会往子元素上挂 ref（scrollToField 定位用），函数组件接不住，
 * 开发态报「Function components cannot be given refs」——用 forwardRef 转给 Select。
 * 搜索在途期间不给可选项：rc-select 在搜索词变化时把首项设为激活项，此时回车会选中旧列表的第一条。
 */
const CredentialSelect = forwardRef<ComponentRef<typeof Select>, {
  creds: CredentialOptions; fits: (c: Credential) => boolean; placeholder: string; allowClear?: boolean
} & Omit<SelectProps, 'options' | 'loading' | 'notFoundContent' | 'showSearch' | 'filterOption' | 'onSearch'
  | 'allowClear' | 'placeholder'>>(function CredentialSelect(
  { creds, fits, placeholder, allowClear = true, ...rest }, ref,
) {
  return (
    <Select ref={ref} {...rest} allowClear={allowClear} placeholder={placeholder} showSearch filterOption={false}
      loading={creds.searching} onSearch={(kw) => creds.search(kw)}
      notFoundContent={creds.searching ? <Spin size="small" />
        : creds.failed ? '凭据列表加载失败，请重新输入' : '无匹配凭据，可输入关键字搜索'}
      options={creds.optionsFor(fits)} />
  )
})

function paramsOf(spec: Record<string, unknown>): ParamDef[] {
  const schema = spec.parameterSchema as { properties?: Record<string, unknown>; required?: string[] } | undefined
  const props = schema?.properties ?? {}
  const required = new Set(schema?.required ?? [])
  const rows = Object.keys(props).map((name) => ({ name, required: required.has(name) }))
  return rows.length > 0 ? rows : [{ name: '', required: false }]
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * 请求体模板回读——requestTemplate 两种形态：设计文档 §4.1 的 {body:{…}}（页面写出/后端模板）
 * 与直连 API 建的扁平 {…}；此前只认 .body，扁平 spec 打开编辑即丢模板。
 * 仅当 body 是唯一键才取 body（与后端 HttpRestConnector.bodyTemplateOf 同一判定）：扁平模板里
 * body 是对象但另有兄弟键时整体进编辑框，保存后外面再包一层 body，出站体保持原样。
 */
function bodyTemplateOf(spec: Record<string, unknown>): Record<string, unknown> {
  const tpl = spec.requestTemplate as Record<string, unknown> | undefined
  const body = tpl?.body
  return tpl && isPlainObject(body) && Object.keys(tpl).length === 1 ? body : (tpl ?? {})
}

/** spec → 表单初始值（纯函数：按内容键控的 memo 入参）。 */
function initialValuesOf(spec: Record<string, unknown>): Record<string, unknown> {
  return {
    method: (spec.method as string) ?? 'POST',
    url: (spec.url as string) ?? '',
    headersText: JSON.stringify(spec.headers ?? {}, null, 2),
    bodyText: JSON.stringify(bodyTemplateOf(spec), null, 2),
    timeoutMs: (spec.timeoutMs as number) ?? 5000,
    maxAttempts: (spec.retry as { maxAttempts?: number })?.maxAttempts ?? 1,
    backoffMs: (spec.retry as { backoffMs?: number })?.backoffMs ?? 500,
    credentialRef: (spec.credentialRef as string) ?? undefined,
    jdbcUrl: (spec.datasource as { jdbcUrl?: string })?.jdbcUrl ?? '',
    username: (spec.datasource as { username?: string })?.username ?? '',
    passwordRef: (spec.passwordRef as string) ?? undefined,
    tablesText: ((spec.allowedTables as string[]) ?? []).join(','),
    sqlTemplate: (spec.sqlTemplate as string) ?? '',
    maxRows: (spec.maxRows as number) ?? 200,
    smtpHost: (spec.host as string) ?? '',
    smtpPort: (spec.port as number) ?? 587,
    smtpStarttls: (spec.starttls as boolean) ?? true,
    smtpFrom: (spec.from as string) ?? '',
    smtpTo: (spec.to as string) ?? '',
    smtpSubject: (spec.subject as string) ?? '',
    smtpBodyText: (spec.bodyText as string) ?? '',
    smtpTimeoutMs: (spec.timeoutMs as number) ?? 10000,
    ddWebhookUrl: (spec.webhookUrl as string) ?? '',
    ddMsgtype: (spec.msgtype as string) ?? 'text',
    ddTitle: (spec.title as string) ?? '',
    ddTextTemplate: (spec.textTemplate as string) ?? '',
    ddAtMobiles: (spec.atMobiles as string) ?? '',
    fsWebhookUrl: (spec.webhookUrl as string) ?? '',
    fsMsgType: (spec.msgType as string) ?? 'text',
    fsTextTemplate: (spec.textTemplate as string) ?? '',
    notifyTimeoutMs: (spec.timeoutMs as number) ?? 5000,
    params: paramsOf(spec),
  }
}

function parseJsonText(text: string, field: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return {}
  try {
    return JSON.parse(trimmed)
  } catch {
    message.error(`${field} 不是合法 JSON`)
    throw new Error(field)
  }
}

const ConnectorConfigPanel = forwardRef<ConnectorConfigPanelHandle, Props>(
  function ConnectorConfigPanel({ connType, spec }, ref) {
    const [form] = Form.useForm()

    // 凭据下拉自己远程搜索（凭据库列表是服务端分页的）；表单里引用到的凭据保证有标签
    const creds = useCredentialOptions()
    const { ensure } = creds
    const credentialRef = Form.useWatch('credentialRef', form)
    const passwordRef = Form.useWatch('passwordRef', form)
    useEffect(() => { ensure(credentialRef) }, [credentialRef, ensure])
    useEffect(() => { ensure(passwordRef) }, [passwordRef, ensure])

    // 表单初始化按 spec 的「内容」键控，不按对象身份：调用方每次渲染可能传等价的新对象
    // （新建态的 {}、画布未配置步骤的 stepSpec ?? {}），按身份判定会在父组件每次重渲染时
    // setFieldsValue 把用户刚填的连接参数整体清空（v1.46 e2e 实锤：填完 URL/请求体/参数后
    // 切一下触发方式即全部丢失）。内容真变（换模板/换步骤）才重置。
    const specKey = JSON.stringify(spec)
    const initialValues = useMemo(
      () => initialValuesOf(spec),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [specKey])

    useEffect(() => {
      form.setFieldsValue(initialValues)
    }, [form, initialValues])

    const buildParams = (rows: ParamDef[]) => {
      const valid = rows.filter((r) => r.name.trim())
      const properties: Record<string, unknown> = {}
      valid.forEach((r) => { properties[r.name.trim()] = { type: 'string' } })
      const required = valid.filter((r) => r.required).map((r) => r.name.trim())
      return required.length > 0
        ? { type: 'object', properties, required }
        : { type: 'object', properties }
    }

    const collect = async (): Promise<Record<string, unknown> | null> => {
      let values
      try {
        values = await form.validateFields()
      } catch {
        return null
      }
      const params = buildParams(values.params as ParamDef[])
      try {
        if (connType === 'SMTP_EMAIL') {
          return {
            schemaVersion: 1,
            host: values.smtpHost.trim(),
            port: values.smtpPort,
            starttls: values.smtpStarttls,
            from: values.smtpFrom.trim(),
            to: values.smtpTo.trim(),
            subject: values.smtpSubject,
            bodyText: values.smtpBodyText,
            timeoutMs: values.smtpTimeoutMs,
            ...(values.credentialRef ? { credentialRef: values.credentialRef } : {}),
            parameterSchema: params,
          } as unknown as Record<string, unknown>
        }
        if (connType === 'DINGTALK_BOT') {
          return {
            schemaVersion: 1,
            webhookUrl: values.ddWebhookUrl.trim(),
            msgtype: values.ddMsgtype,
            ...(values.ddTitle ? { title: values.ddTitle } : {}),
            textTemplate: values.ddTextTemplate,
            ...(values.ddAtMobiles ? { atMobiles: values.ddAtMobiles } : {}),
            timeoutMs: values.notifyTimeoutMs,
            ...(values.credentialRef ? { credentialRef: values.credentialRef } : {}),
            parameterSchema: params,
          } as unknown as Record<string, unknown>
        }
        if (connType === 'FEISHU_BOT') {
          return {
            schemaVersion: 1,
            webhookUrl: values.fsWebhookUrl.trim(),
            msgType: values.fsMsgType,
            textTemplate: values.fsTextTemplate,
            timeoutMs: values.notifyTimeoutMs,
            ...(values.credentialRef ? { credentialRef: values.credentialRef } : {}),
            parameterSchema: params,
          } as unknown as Record<string, unknown>
        }
        if (connType === 'HTTP_REST') {
          const headers = parseJsonText(values.headersText, '请求头') as Record<string, unknown>
          const body = parseJsonText(values.bodyText, '请求体模板') as Record<string, unknown>
          return {
            schemaVersion: 1,
            method: values.method,
            url: values.url.trim(),
            headers,
            timeoutMs: values.timeoutMs,
            ...(values.credentialRef ? { credentialRef: values.credentialRef } : {}),
            parameterSchema: params,
            // GET 无请求体：模板预填后把 Method 改成 GET 是必经路径，带着请求体模板保存会被后端拒（6006）
            ...(values.method !== 'GET' && Object.keys(body).length > 0 ? { requestTemplate: { body } } : {}),
            retry: { maxAttempts: values.maxAttempts, backoffMs: values.backoffMs },
          } as unknown as Record<string, unknown>
        }
      } catch {
        return null
      }
      return {
        schemaVersion: 1,
        datasource: { jdbcUrl: values.jdbcUrl.trim(), username: values.username.trim() },
        ...(values.passwordRef ? { passwordRef: values.passwordRef } : {}),
        allowedTables: String(values.tablesText).split(',').map((t) => t.trim()).filter(Boolean),
        parameterSchema: params,
        sqlTemplate: values.sqlTemplate,
        maxRows: values.maxRows,
        timeoutMs: values.timeoutMs,
      } as unknown as Record<string, unknown>
    }

    useImperativeHandle(ref, () => ({ collect }), [connType])

    return (
      <Form form={form} layout="vertical">
        {/* 凭据列表不可用可能是无 conn:view 权限（2026-11-30 子代理审查：列表端点已门控，下拉静默空）或尚未创建 */}
        {creds.unavailable && (
          <Typography.Text type="warning" style={{ display: 'block', marginBottom: 12, fontSize: 12 }}>
            凭据列表不可用（无权限或尚未创建）——需要认证的连接器请先在集成页创建凭据。
          </Typography.Text>
        )}
        <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
          参数定义（占位符 {connType === 'JDBC_READONLY' ? ':name' : '{{name}}'} 引用；required 为调用方必填）
        </Typography.Text>
        <Form.List name="params">
          {(fields, { add, remove }) => (
            <>
              {fields.map((field) => (
                <Space key={field.key} align="baseline" style={{ display: 'flex', marginBottom: 4 }}>
                  <Form.Item name={[field.name, 'name']} noStyle>
                    <Input placeholder="参数名，如 materialNumber" style={{ width: 240 }} />
                  </Form.Item>
                  <Form.Item name={[field.name, 'required']} valuePropName="checked" noStyle>
                    <Switch size="small" checkedChildren="必填" unCheckedChildren="可选" />
                  </Form.Item>
                  <Button type="text" size="small" icon={<DeleteOutlined />} onClick={() => remove(field.name)} />
                </Space>
              ))}
              <Button block type="dashed" icon={<PlusOutlined />}
                onClick={() => add({ name: '', required: false })}>添加参数</Button>
            </>
          )}
        </Form.List>

        {connType === 'DINGTALK_BOT' || connType === 'FEISHU_BOT' ? (
          <>
            <Typography.Text type="secondary" style={{ display: 'block', margin: '16px 0 12px' }}>
              {connType === 'DINGTALK_BOT'
                ? '钉钉机器人（text/markdown；加签密钥走 WEBHOOK_SECRET 凭据引用，自动追加 timestamp/sign）'
                : '飞书机器人（签名在 payload 内携带，密钥走 WEBHOOK_SECRET 凭据引用）'}
            </Typography.Text>
            <Form.Item name={connType === 'DINGTALK_BOT' ? 'ddWebhookUrl' : 'fsWebhookUrl'}
              label="Webhook URL" rules={[{ required: true, message: '必填' }]}>
              <Input placeholder="https://oapi.dingtalk.com/robot/send?access_token=..."
                style={{ fontFamily: 'monospace' }} />
            </Form.Item>
            {connType === 'DINGTALK_BOT' && (
              <Space size="large" style={{ display: 'flex' }} wrap>
                <Form.Item name="ddMsgtype" label="消息类型" style={{ marginBottom: 0 }}>
                  <Select style={{ width: 130 }} options={[
                    { value: 'text', label: 'text' },
                    { value: 'markdown', label: 'markdown（需标题）' },
                  ]} />
                </Form.Item>
                <Form.Item name="ddTitle" label="标题（markdown 用）" style={{ marginBottom: 0 }}>
                  <Input placeholder="如 库存预警" style={{ width: 200 }} />
                </Form.Item>
                <Form.Item name="ddAtMobiles" label="@手机号（逗号分隔，可选）" style={{ marginBottom: 0 }}>
                  <Input placeholder="13800000000,13900000000" style={{ width: 240 }} />
                </Form.Item>
              </Space>
            )}
            {connType === 'FEISHU_BOT' && (
              <Form.Item name="fsMsgType" label="消息类型" style={{ marginTop: 12 }}>
                <Select style={{ width: 130 }} options={[
                  { value: 'text', label: 'text' },
                  { value: 'interactive', label: 'interactive（降级文本）' },
                ]} />
              </Form.Item>
            )}
            <Form.Item name={connType === 'DINGTALK_BOT' ? 'ddTextTemplate' : 'fsTextTemplate'}
              label={'消息模板（可用 {{参数名}} 占位）'} rules={[{ required: true, message: '必填' }]}
              style={{ marginTop: 12 }}>
              <Input.TextArea rows={3}
                placeholder={'物料 {{partNumber}} 已发布，请关注'} />
            </Form.Item>
            <Space size="large" style={{ display: 'flex' }} wrap>
              <Form.Item name="credentialRef" label="加签密钥凭据（可选）" style={{ minWidth: 220, marginBottom: 0 }}>
                <CredentialSelect creds={creds} fits={WEBHOOK_CRED} placeholder="无加签" />
              </Form.Item>
              <Form.Item name="notifyTimeoutMs" label="超时(ms)" style={{ marginBottom: 0 }}>
                <InputNumber min={1000} max={30000} style={{ width: 120 }} />
              </Form.Item>
            </Space>
          </>
        ) : connType === 'SMTP_EMAIL' ? (
          <>
            <Typography.Text type="secondary" style={{ display: 'block', margin: '16px 0 12px' }}>
              SMTP 邮件出站（主题/正文/收件人可用 {'{{参数名}}'} 占位；认证密码走 SMTP 凭据引用）
            </Typography.Text>
            <Space size="large" style={{ display: 'flex', marginBottom: 0 }} wrap>
              <Form.Item name="smtpHost" label="SMTP 服务器" rules={[{ required: true, message: '必填' }]}
                style={{ marginBottom: 0 }}>
                <Input placeholder="smtp.example.com" style={{ width: 200 }} />
              </Form.Item>
              <Form.Item name="smtpPort" label="端口" style={{ marginBottom: 0 }}>
                <InputNumber min={1} max={65535} style={{ width: 90 }} />
              </Form.Item>
              <Form.Item name="smtpStarttls" label="STARTTLS" valuePropName="checked" style={{ marginBottom: 0 }}>
                <Switch checkedChildren="开" unCheckedChildren="关" defaultChecked />
              </Form.Item>
            </Space>
            <Space size="large" style={{ display: 'flex', marginTop: 12 }} wrap>
              <Form.Item name="smtpFrom" label="发件人" rules={[{ required: true, message: '必填' }]}
                style={{ marginBottom: 0 }}>
                <Input placeholder="plm@example.com" style={{ width: 200 }} />
              </Form.Item>
              <Form.Item name="smtpTo" label="收件人（逗号分隔多个）"
                rules={[{ required: true, message: '必填' }]} style={{ minWidth: 300, marginBottom: 0 }}>
                <Input placeholder="buyer@example.com,plm@example.com" />
              </Form.Item>
            </Space>
            <Form.Item name="smtpSubject" label="邮件主题（可用 {{参数名}} 占位）"
              rules={[{ required: true, message: '必填' }]} style={{ marginTop: 12 }}>
              <Input placeholder="【PLM】{{event}} 通知" />
            </Form.Item>
            <Form.Item name="smtpBodyText" label="邮件正文（可用 {{参数名}} 占位）">
              <Input.TextArea rows={4} placeholder={'物料 {{partNumber}} 已发布'} />
            </Form.Item>
            <Space size="large" style={{ display: 'flex' }} wrap>
              <Form.Item name="credentialRef" label="SMTP 凭据（可选，认证密码）" style={{ minWidth: 220, marginBottom: 0 }}>
                <CredentialSelect creds={creds} fits={HTTP_CRED} placeholder="匿名发送" />
              </Form.Item>
              <Form.Item name="smtpTimeoutMs" label="超时(ms)" style={{ marginBottom: 0 }}>
                <InputNumber min={1000} max={30000} style={{ width: 120 }} />
              </Form.Item>
            </Space>
          </>
        ) : connType === 'HTTP_REST' ? (
          <>
            <Typography.Text type="secondary" style={{ display: 'block', margin: '16px 0 12px' }}>
              连接配置（认证经凭据引用注入 Authorization / 自定义头）
            </Typography.Text>
            <Space size="large" style={{ display: 'flex', marginBottom: 0 }} wrap>
              <Form.Item name="method" label="Method" style={{ marginBottom: 0 }}>
                <Select style={{ width: 110 }}
                  options={['GET', 'POST', 'PUT', 'PATCH'].map((m) => ({ value: m, label: m }))} />
              </Form.Item>
              <Form.Item name="url" label="URL" rules={[{ required: true, message: '必填' }]}
                style={{ minWidth: 420, marginBottom: 0 }}>
                <Input placeholder="https://erp.example.com/api/inventory" />
              </Form.Item>
            </Space>
            <Space size="large" style={{ display: 'flex', marginTop: 12 }} wrap>
              <Form.Item name="credentialRef" label="认证凭据（可选）" style={{ minWidth: 220, marginBottom: 0 }}>
                <CredentialSelect creds={creds} fits={HTTP_CRED} placeholder="无认证" />
              </Form.Item>
              <Form.Item name="timeoutMs" label="超时(ms)" style={{ marginBottom: 0 }}>
                <InputNumber min={100} max={30000} style={{ width: 120 }} />
              </Form.Item>
              <Form.Item name="maxAttempts" label="重试次数" style={{ marginBottom: 0 }}>
                <InputNumber min={1} max={5} style={{ width: 90 }} />
              </Form.Item>
              <Form.Item name="backoffMs" label="重试退避(ms)" style={{ marginBottom: 0 }}>
                <InputNumber min={0} max={10000} style={{ width: 110 }} />
              </Form.Item>
            </Space>
            <Form.Item name="headersText" label="请求头（JSON 对象）" style={{ marginTop: 12 }}>
              <Input.TextArea rows={3} placeholder='{"Accept": "application/json"}'
                style={{ fontFamily: 'monospace' }} />
            </Form.Item>
            <Form.Item name="bodyText" label="请求体模板（JSON；值可用 {{参数名}} 占位）">
              <Input.TextArea rows={5} placeholder={'{"materialNumber": "{{materialNumber}}"}'}
                style={{ fontFamily: 'monospace' }} />
            </Form.Item>
          </>
        ) : connType === 'CHAIN' ? (
          <Typography.Text type="secondary" style={{ display: 'block', margin: '16px 0 12px' }}>
            链连接器通过流程画布（专用编排入口）建模步骤，本表单仅用于命名与凭据引用。
          </Typography.Text>
        ) : connType === 'JDBC_READONLY' ? (
          <>
            <Typography.Text type="secondary" style={{ display: 'block', margin: '16px 0 12px' }}>
              数据源（只读账号；仅 PostgreSQL / MySQL）
            </Typography.Text>
            <Form.Item name="jdbcUrl" label="JDBC URL" rules={[{ required: true, message: '必填' }]}>
              <Input placeholder="jdbc:postgresql://legacy-mes:5432/mes" style={{ fontFamily: 'monospace' }} />
            </Form.Item>
            <Space size="large" style={{ display: 'flex' }} wrap>
              <Form.Item name="username" label="只读用户名" rules={[{ required: true, message: '必填' }]}
                style={{ marginBottom: 0 }}>
                <Input placeholder="readonly_user" />
              </Form.Item>
              <Form.Item name="passwordRef" label="密码凭据" rules={[{ required: true, message: '必填' }]}
                style={{ minWidth: 220, marginBottom: 0 }}>
                <CredentialSelect creds={creds} fits={JDBC_CRED} placeholder="选择 JDBC_PASSWORD 凭据"
                  allowClear={false} />
              </Form.Item>
            </Space>
            <Form.Item name="tablesText" label="表白名单（逗号分隔；SQL 引用表必须全部命中）"
              style={{ marginTop: 12 }} rules={[{ required: true, message: '必填' }]}>
              <Input placeholder="mes_stock, mes_work_order" style={{ fontFamily: 'monospace' }} />
            </Form.Item>
            <Form.Item name="sqlTemplate" label="SQL 模板（仅 SELECT/WITH；命名参数 :参数名 绑定）"
              rules={[{ required: true, message: '必填' }]}>
              <Input.TextArea rows={4}
                placeholder={'SELECT item_code, qty FROM mes_stock WHERE item_code = :materialNumber'}
                style={{ fontFamily: 'monospace' }} />
            </Form.Item>
            <Space size="large" style={{ display: 'flex' }} wrap>
              <Form.Item name="maxRows" label="行数上限" style={{ marginBottom: 0 }}>
                <InputNumber min={1} max={1000} style={{ width: 110 }} />
              </Form.Item>
              <Form.Item name="timeoutMs" label="超时(ms)" style={{ marginBottom: 0 }}>
                <InputNumber min={100} max={30000} style={{ width: 120 }} />
              </Form.Item>
            </Space>
          </>
        ) : null}
      </Form>
    )
  },
)

export default ConnectorConfigPanel
