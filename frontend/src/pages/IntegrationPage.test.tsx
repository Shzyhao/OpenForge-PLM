import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import IntegrationPage from './IntegrationPage'
import { PermContext, type PermContextValue } from '../perm/PermContext'

// v1.27 P4#24 首批：集成页三 Tab 空态 + 单步调用入口（mock API 层，无后端）
// 常量（CONN_TYPES/EVENT_TOPICS/TRIGGER_TYPES）取真实值——模板预填用例要在类型下拉里切类型
vi.mock('../api/connector', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/connector')>(),
  createAiProvider: vi.fn(), createConnector: vi.fn(), createCredential: vi.fn(),
  deleteAiProvider: vi.fn(), deleteConnector: vi.fn(), deleteCredential: vi.fn(),
  disableConnector: vi.fn(), discardDlq: vi.fn(), fetchAiProviders: vi.fn(async () => emptyPage()),
  fetchConnector: vi.fn(), fetchConnectors: vi.fn(async () => emptyPage()),
  fetchConnectorPresets: vi.fn(async () => [] as never),
  fetchCredentials: vi.fn(async () => emptyPage()), fetchDlq: vi.fn(async () => emptyPage()),
  fetchExecLogs: vi.fn(async () => emptyPage()), invokeConnector: vi.fn(async () => ({
    status: 'SUCCESS', httpStatus: 200, durationMs: 12, rowsReturned: 1, body: '{"ok":1}', error: null,
  })),
  publishConnector: vi.fn(), replayDlq: vi.fn(), testAiProvider: vi.fn(), testConnector: vi.fn(),
  updateAiProvider: vi.fn(), updateConnector: vi.fn(), updateCredential: vi.fn(),
}))
vi.mock('../api/user', () => ({ fetchRoles: vi.fn(async () => []) }))
// 面板打桩但透出收到的 spec——「从模板新建」预填的断言面（面板自身行为见 ConnectorConfigPanel.test）
vi.mock('../components/ConnectorConfigPanel', () => ({
  default: ({ spec }: { spec: Record<string, unknown> }) => (
    <div data-testid="config-panel" data-spec={JSON.stringify(spec)} />
  ),
}))
vi.mock('../components/FlowDesigner', () => ({ default: () => <div data-testid="flow-designer" /> }))

function emptyPage() {
  return { list: [], total: 0, page: 1, pageSize: 15 }
}

function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

beforeEach(async () => {
  vi.clearAllMocks()
  // clearAllMocks 不重置实现——模板 / 凭据用例的 mockResolvedValue 会泄漏到后续用例，逐例回到默认空清单
  const { fetchConnectorPresets, fetchCredentials, fetchAiProviders } = await import('../api/connector')
  vi.mocked(fetchConnectorPresets).mockResolvedValue([] as never)
  vi.mocked(fetchCredentials).mockResolvedValue(emptyPage() as never)
  vi.mocked(fetchAiProviders).mockResolvedValue(emptyPage() as never)
})

describe('IntegrationPage', () => {
  it('连接器 Tab 空态渲染（无数据提示 + 新建按钮）', async () => {
    render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    expect((await screen.findAllByText('No data')).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: /新 建|新建/ })).toBeInTheDocument()
  })

  it('死信队列 Tab 空态可见；点刷新触发拉取', async () => {
    render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('死信队列'))
    expect((await screen.findAllByText('No data')).length).toBeGreaterThan(0)
    const { fetchDlq } = await import('../api/connector')
    // 页面设计：进入 Tab 不自动拉取（空态轻量），刷新按钮触发
    const reloadButtons = screen.getAllByRole('button').filter((b) => b.querySelector('.anticon-reload'))
    fireEvent.click(reloadButtons[reloadButtons.length - 1])
    await waitFor(() => {
      expect(fetchDlq).toHaveBeenCalled()
    })
  })

  it('凭据库 Tab 空态渲染', async () => {
    render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('凭据库'))
    expect((await screen.findAllByText('No data')).length).toBeGreaterThan(0)
  })

  it('编辑凭据：凭据值不回填、留空不带 secret；附加信息清空提交空串', async () => {
    const { fetchCredentials, updateCredential } = await import('../api/connector')
    vi.mocked(fetchCredentials).mockResolvedValue({
      list: [{ id: 5, credCode: 'cred_demo', credName: 'ERP 主凭据', authType: 'BEARER', extra: '{"headerName":"X-Old"}' }],
      total: 1, page: 1, pageSize: 100,
    } as never)
    render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('凭据库'))
    fireEvent.click(await screen.findByTitle('编辑凭据（secret 留空=不覆盖）'))
    const extraInput = await screen.findByLabelText('附加信息 JSON（可选）')
    expect(screen.getByLabelText(/^凭据值/)).toHaveValue('')
    expect(extraInput).toHaveValue('{"headerName":"X-Old"}')
    fireEvent.change(extraInput, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: /^OK$|确\s*定/ }))   // 测试环境无中文 locale：弹窗确定键是 OK
    await waitFor(() => {
      // 后端「不传=保持原值、空串=清掉」：清空须提交空串（此前空值被吞成不传，清空存不上而页面仍提示已更新）
      expect(updateCredential).toHaveBeenCalledWith(
        5, { credName: 'ERP 主凭据', authType: 'BEARER', extra: '' })
    })
  }, 15000)

  it('AI 供应商启停的二次确认文案跟着按钮的动作走', async () => {
    const { fetchAiProviders } = await import('../api/connector')
    vi.mocked(fetchAiProviders).mockResolvedValue({
      list: [
        { id: 3, providerCode: 'a_main', providerName: '主', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', timeoutMs: 60000, enabled: true, priority: 100 },
        { id: 4, providerCode: 'b_back', providerName: '备', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', timeoutMs: 60000, enabled: false, priority: 200 },
      ],
      total: 2, page: 1, pageSize: 50,
    } as never)
    render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('AI 模型'))
    // 点「启用」不该被问「停用后……」——此前确认文案写死成停用那一句。
    // 按角色 + 名称查按钮在本页要 1.7 秒一次（DOM 大、无障碍名计算贵）——函数匹配器按「自身文字 + 在按钮里」找
    // （状态标签也是「启用 / 停用」四个字，不能只按文字找）
    const buttonNamed = (re: RegExp) => screen.getAllByText(
      (content, el) => el?.closest('button') != null && re.test(content))[0]
    await waitFor(() => expect(buttonNamed(/^启\s*用$/)).toBeInTheDocument())
    fireEvent.click(buttonNamed(/^启\s*用$/))
    expect(await screen.findByText('启用后 ai-gateway 将恢复调用该供应商，确定？')).toBeInTheDocument()
    fireEvent.click(buttonNamed(/^停\s*用$/))
    expect(await screen.findByText('停用后 ai-gateway 将跳过该供应商，确定？')).toBeInTheDocument()
  }, 15000)

  it('新建连接器：当前类型的模板 spec 进入配置面板（从模板新建预填）', async () => {
    const { fetchConnectorPresets } = await import('../api/connector')
    vi.mocked(fetchConnectorPresets).mockResolvedValue([{
      connType: 'HTTP_REST', name: '通用 Webhook', description: '', variables: [],
      spec: { schemaVersion: 1, method: 'POST', url: 'https://example.com/hook/openforge' },
    }] as never)
    render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    // 等模板清单加载落定（预填读取的是已加载的 presets）
    await waitFor(() => expect(fetchConnectorPresets).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    fireEvent.click(await screen.findByRole('button', { name: /新建连接器/ }))
    const panel = await screen.findByTestId('config-panel', {}, { timeout: 4000 })
    // v1.46 e2e 实锤：此前新建态面板恒收到 {}，模板值从未进表单
    expect(panel.getAttribute('data-spec')).toContain('"url":"https://example.com/hook/openforge"')
  }, 15000)

  it('切换类型换成对应类型的模板；无模板类型回落空 spec', async () => {
    const { fetchConnectorPresets } = await import('../api/connector')
    vi.mocked(fetchConnectorPresets).mockResolvedValue([
      { connType: 'HTTP_REST', name: '通用 Webhook', description: '', variables: [],
        spec: { schemaVersion: 1, method: 'POST', url: 'https://example.com/hook/openforge' } },
      { connType: 'SMTP_EMAIL', name: '邮件通知', description: '', variables: [],
        spec: { schemaVersion: 1, host: 'smtp.example.com' } },
    ] as never)
    render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    await waitFor(() => expect(fetchConnectorPresets).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    fireEvent.click(await screen.findByRole('button', { name: /新建连接器/ }))
    await screen.findByTestId('config-panel', {}, { timeout: 4000 })

    // 类型下拉（antd Select：mousedown 开启，选项渲染在弹层）
    fireEvent.mouseDown(screen.getAllByText('HTTP/REST 接口')[0])
    fireEvent.click(await screen.findByText('邮件通知（SMTP）', {}, { timeout: 4000 }))
    await waitFor(() => {
      expect(screen.getByTestId('config-panel').getAttribute('data-spec')).toContain('smtp.example.com')
    })

    fireEvent.mouseDown(screen.getAllByText('邮件通知（SMTP）')[0])
    fireEvent.click(await screen.findByText('数据库直连（只读）', {}, { timeout: 4000 }))
    await waitFor(() => {
      // JDBC 无模板 → 空 spec（不残留上一类型的 SMTP 模板值）
      expect(screen.getByTestId('config-panel').getAttribute('data-spec')).toBe('{}')
    })
  }, 15000)

  it('已发布连接器行内测试入口打开执行面板并可正式调用', async () => {
    const { fetchConnectors, invokeConnector } = await import('../api/connector')
    vi.mocked(fetchConnectors).mockResolvedValue({
      list: [{
        id: 7, connCode: 'conn_demo', connName: '演示连接器', connType: 'HTTP_REST' as never,
        status: 'PUBLISHED', currentVersion: 3, description: null, triggerType: 'NONE', updatedAt: null,
      }],
      total: 1, page: 1, pageSize: 15,
    })
    render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    const testButtons = await screen.findAllByText('测试', {}, { timeout: 4000 })
    fireEvent.click(testButtons[0])
    expect(await screen.findByText(/执行：演示连接器/, {}, { timeout: 4000 })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /正式调用/ }))
    await waitFor(() => {
      expect(invokeConnector).toHaveBeenCalledWith('conn_demo', {})
    }, { timeout: 4000 })
  }, 15000)
})
