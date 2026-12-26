import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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

  it('凭据库列表走服务端分页与搜索：搜索、翻页都重新请求，总数显示接口的 total', async () => {
    const { fetchCredentials } = await import('../api/connector')
    vi.mocked(fetchCredentials).mockResolvedValue({
      list: [{ id: 5, credCode: 'cred_demo', credName: 'ERP 主凭据', authType: 'BEARER', extra: null }],
      total: 23, page: 1, pageSize: 10,
    } as never)
    const { container } = render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('凭据库'))
    await waitFor(() => expect(fetchCredentials).toHaveBeenCalledWith(1, 10, undefined))
    // 总数来自接口的 total——此前固定只取前 100 条再做客户端分页，超出的看不见也没有提示
    expect(await screen.findByText('共 23 条')).toBeInTheDocument()

    const pane = () => container.querySelector('.ant-tabs-tabpane-active')!
    fireEvent.change(pane().querySelector('.ant-input-search input')!, { target: { value: 'erp' } })
    fireEvent.click(pane().querySelector('.ant-input-search-button')!)
    await waitFor(() => expect(fetchCredentials).toHaveBeenCalledWith(1, 10, 'erp'))

    fireEvent.click(pane().querySelector('.ant-pagination-item-2')!)
    await waitFor(() => expect(fetchCredentials).toHaveBeenCalledWith(2, 10, 'erp'))
  }, 15000)

  it('AI 模型列表走服务端分页与搜索：搜索、翻页都重新请求，总数显示接口的 total', async () => {
    const { fetchAiProviders } = await import('../api/connector')
    vi.mocked(fetchAiProviders).mockResolvedValue({
      list: [{ id: 3, providerCode: 'a_main', providerName: '主', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', timeoutMs: 60000, enabled: true, priority: 100 }],
      total: 12, page: 1, pageSize: 10,
    } as never)
    const { container } = render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('AI 模型'))
    await waitFor(() => expect(fetchAiProviders).toHaveBeenCalledWith(1, 10, undefined))
    expect(await screen.findByText('共 12 条')).toBeInTheDocument()

    const pane = () => container.querySelector('.ant-tabs-tabpane-active')!
    fireEvent.change(pane().querySelector('.ant-input-search input')!, { target: { value: 'main' } })
    fireEvent.click(pane().querySelector('.ant-input-search-button')!)
    await waitFor(() => expect(fetchAiProviders).toHaveBeenCalledWith(1, 10, 'main'))

    fireEvent.click(pane().querySelector('.ant-pagination-item-2')!)
    await waitFor(() => expect(fetchAiProviders).toHaveBeenCalledWith(2, 10, 'main'))
  }, 15000)

  it('列表末页被删空后退回上一页：接口返回的页码大于 1 且本页为空时，页码减一并重拉，停在第 1 页', async () => {
    const { fetchCredentials } = await import('../api/connector')
    vi.mocked(fetchCredentials).mockImplementation(async (page) => (page === 2
      ? { list: [], total: 10, page: 2, pageSize: 10 }
      : { list: [{ id: 5, credCode: 'cred_demo', credName: 'ERP 主凭据', authType: 'BEARER', extra: null }],
        total: 11, page: 1, pageSize: 10 }) as never)
    const { container } = render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('凭据库'))
    await waitFor(() => expect(fetchCredentials).toHaveBeenCalledWith(1, 10, undefined))
    fireEvent.click(container.querySelector('.ant-tabs-tabpane-active .ant-pagination-item-2')!)
    // 第 2 页取回来是空的 → 页码退回 1 并重拉一次；第 1 页有数据就停住，不会来回打转
    await waitFor(() => {
      const pages = vi.mocked(fetchCredentials).mock.calls.map((c) => c[0])
      const second = pages.lastIndexOf(2)
      expect(second).toBeGreaterThan(0)
      expect(pages.slice(second + 1)).toEqual([1])
    })
  }, 15000)

  it('带搜索条件新建凭据后：回到无过滤的第一页，搜索框里的旧字一起清掉', async () => {
    const { fetchCredentials, createCredential } = await import('../api/connector')
    vi.mocked(fetchCredentials).mockResolvedValue(emptyPage() as never)
    vi.mocked(createCredential).mockResolvedValue({ id: 9 } as never)
    const { container } = render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('凭据库'))
    const searchInput = () =>
      container.querySelector('.ant-tabs-tabpane-active .ant-input-search input') as HTMLInputElement
    await waitFor(() => expect(fetchCredentials).toHaveBeenCalledWith(1, 10, undefined))
    fireEvent.change(searchInput(), { target: { value: 'erp' } })
    fireEvent.click(container.querySelector('.ant-tabs-tabpane-active .ant-input-search-button')!)
    await waitFor(() => expect(fetchCredentials).toHaveBeenCalledWith(1, 10, 'erp'))

    fireEvent.click(screen.getByText('新建凭据'))
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.change(dialog.getByLabelText('Code'), { target: { value: 'cred_new_one' } })
    fireEvent.change(dialog.getByLabelText('名称'), { target: { value: '新建的那条' } })
    // 认证类型（antd Select：mousedown 开启，选项渲染在弹层）
    fireEvent.mouseDown(dialog.getByText('认证类型').closest('.ant-form-item')!.querySelector('.ant-select-selector')!)
    fireEvent.click(await screen.findByText('Basic（填 user:password）', {}, { timeout: 4000 }))
    fireEvent.change(dialog.getByLabelText(/^凭据值/), { target: { value: 's3cr3t-new' } })
    const before = vi.mocked(fetchCredentials).mock.calls.length
    fireEvent.click(dialog.getByRole('button', { name: /^OK$|确\s*定/ }))
    await waitFor(() => expect(createCredential).toHaveBeenCalledWith({
      credCode: 'cred_new_one', credName: '新建的那条', authType: 'BASIC', secret: 's3cr3t-new', extra: undefined,
    }))
    // 新行按 id 倒序排在最前：新建之后不带关键字重拉第一页。框里的「erp」要一并清掉——
    // 此前只清了关键字，列表已是无过滤的、框里还是旧字
    await waitFor(() => {
      expect(vi.mocked(fetchCredentials).mock.calls.slice(before)).toContainEqual([1, 10, undefined])
    })
    expect(searchInput().value).toBe('')
  }, 20000)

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

  it('从模板新建：spec 声明的模板变量及其说明展示在配置面板上方；spec 未声明的变量不提示', async () => {
    const { fetchConnectorPresets } = await import('../api/connector')
    vi.mocked(fetchConnectorPresets).mockResolvedValue([{
      connType: 'HTTP_REST', name: '通用 Webhook', description: '',
      variables: [
        { name: 'title', description: '通知标题' },
        { name: 'content', description: '通知内容' },
        { name: 'ghost', description: '模板已不再声明的变量' },
      ],
      spec: {
        schemaVersion: 1, method: 'POST', url: 'https://example.com/hook/openforge',
        parameterSchema: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' } } },
      },
    }] as never)
    render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    await waitFor(() => expect(fetchConnectorPresets).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    fireEvent.click(await screen.findByRole('button', { name: /新建连接器/ }))
    await screen.findByTestId('config-panel', {}, { timeout: 4000 })
    expect(await screen.findByText('模板变量：触发时由触发入参替换（事件载荷 / 定时参数），写法 {{变量名}}')).toBeInTheDocument()
    expect(screen.getByText('{{title}} 通知标题；{{content}} 通知内容')).toBeInTheDocument()
    expect(screen.queryByText(/ghost/), 'spec 未声明的变量不提示').toBeNull()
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

  // 2026-12-26 批（骨架20 在全新库首跑翻出）：转圈图标是 CSSMotion、没有截止兜底——重放太快返回时「进 → 出」挤在同一两帧里，
  // 离场过渡收不到结束事件，图标留在离场态（可访问名变成「loading 重 放」）。修法：转圈延迟 300ms，快操作根本不进 loading
  it('死信「重放」：快操作不出转圈、可访问名保持「重放」；延迟窗口内连点只发一次；慢操作到点才出转圈、结束后收起', { timeout: 30_000 }, async () => {
    const { fetchDlq, replayDlq } = await import('../api/connector')
    const row = {
      id: 7, connId: 3, connCode: 'e2e_dlq_nail', connVersion: 1, triggerType: 'CRON', source: 'cron',
      payloadJson: '{"title":"T"}', errorMsg: 'Connection refused', retryCount: 0, status: 'PENDING' as const,
      createdAt: '2026-12-26 10:00:00', replayedAt: null,
    }
    vi.mocked(fetchDlq).mockResolvedValue({ list: [row], total: 1, page: 1, pageSize: 15 } as never)
    let finish!: (value: { status: string; retryCount: number }) => void
    vi.mocked(replayDlq).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    render(<PermContext.Provider value={permOf()}><IntegrationPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByText('死信队列'))
    // 页面设计：进入 Tab 不自动拉取，刷新按钮触发
    const reloadButtons = screen.getAllByRole('button').filter((b) => b.querySelector('.anticon-reload'))
    fireEvent.click(reloadButtons[reloadButtons.length - 1])
    await screen.findByText('e2e_dlq_nail')   // 行渲染出来再取按钮
    // 行里的「重放」键按行内文字取：jsdom 里算可访问名很贵（按角色名取一次近 1 秒，这条用例要取十几次，CI 上因此撞破 30 秒上限）；
    // 而且转圈图标的可访问名会并进按钮名（「loading 重 放」），按角色名取在在途阶段会落空，按文字取从头到尾都认得
    const replayBtn = (): HTMLButtonElement => {
      const tr = screen.getByText('e2e_dlq_nail').closest('tr') as HTMLElement
      return within(tr).getByText(/^重\s*放$/).closest('button') as HTMLButtonElement
    }

    // 在途（延迟窗口内）：不出转圈，但按钮禁用——转圈要 300ms 后才出，这段空窗靠 disabled 挡重复提交
    fireEvent.click(replayBtn())
    expect(replayDlq).toHaveBeenCalledTimes(1)
    expect(replayBtn().className).not.toMatch(/ant-btn-loading/)
    expect(replayBtn()).toBeDisabled()
    fireEvent.click(replayBtn())
    expect(replayDlq, '延迟窗口内连点不得再投一次').toHaveBeenCalledTimes(1)

    // 快操作：窗口没到就返回 → 列表重拉完按钮恢复可点
    finish({ status: 'SUCCESS', retryCount: 1 })
    expect(await screen.findByText(/重放成功（e2e_dlq_nail），已标记 RESOLVED/)).toBeInTheDocument()
    await waitFor(() => expect(fetchDlq).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(replayBtn()).toBeEnabled())
    // 过了延迟窗口再看一眼：从头到尾没出过转圈（写错成常驻的 { delay } 会在这里 300ms 后永久 loading）
    await new Promise((resolve) => setTimeout(resolve, 450))
    expect(replayBtn().className).not.toMatch(/ant-btn-loading/)
    expect(replayBtn()).toBeEnabled()

    // 慢操作：到点（300ms）才出转圈，结束后收起、可访问名回到「重放」
    vi.mocked(replayDlq).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    fireEvent.click(replayBtn())
    expect(replayBtn().className, '到点之前不出转圈').not.toMatch(/ant-btn-loading/)
    await waitFor(() => expect(replayBtn().className).toMatch(/ant-btn-loading/))
    finish({ status: 'FAILED', retryCount: 2 })
    expect(await screen.findByText(/重放仍失败（第 2 次），保持 PENDING\s*待处理/)).toBeInTheDocument()
    await waitFor(() => expect(replayBtn().className).not.toMatch(/ant-btn-loading/))
    expect(replayBtn()).toBeEnabled()
    // 收起之后按角色名也认得回来（卡离场态时可访问名是「loading 重 放」）；只在行内核对——角色名查询贵，别放到整页范围、别反复做
    const tr = screen.getByText('e2e_dlq_nail').closest('tr') as HTMLElement
    await waitFor(() => expect(within(tr).getAllByRole('button', { name: /^重\s*放$/ })).toHaveLength(1), { timeout: 5000 })
  })
})
