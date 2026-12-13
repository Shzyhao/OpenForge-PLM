import { act, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ConnectorConfigPanel, { type ConnectorConfigPanelHandle } from './ConnectorConfigPanel'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { fetchCredentials, type ConnType, type Credential, type PageData } from '../api/connector'

/**
 * 配置面板契约（v1.46 e2e 实纱回钉）：
 * - 表单初始化按 spec 内容键控：调用方每次渲染传等价新对象不得清空用户已填字段；
 * - spec 内容真变（换模板/换步骤）才重置；
 * - requestTemplate 两种形态回读（单键 {body:{…}} / 扁平 {…}），写出统一为设计文档的 body 包裹形状；
 * - GET 不携带请求体模板。
 * 凭据下拉（凭据库列表改服务端分页之后）：按关键字远程搜索、搜索在途不给可选项、表单已引用的凭据保标签、
 * 按认证类型分给不同下拉。
 */

vi.mock('../api/connector', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/connector')>(),
  fetchCredentials: vi.fn(),
}))

// 本页 DOM 大，默认 1s 的等待在满载时不够
configure({ asyncUtilTimeout: 10000 })

const HTTP_PRESET = {
  schemaVersion: 1, method: 'POST', url: 'https://example.com/hook/openforge',
  requestTemplate: { body: { title: '{{title}}' } },
}

function permOf(canView: boolean): PermContextValue {
  return { user: null, hasPerm: (code) => canView || code !== 'conn:view', hasMenu: () => false }
}

function credential(id: number, credCode: string, credName: string, authType: string): Credential {
  return { id, credCode, credName, authType: authType as Credential['authType'], extra: null }
}

/** 模拟真实调用方：每次渲染都传「等价的新对象」（集成页/画布传 stepSpec ?? {} 的实况）。 */
function Host({ spec, connType = 'HTTP_REST', canView = true, onCollect }: {
  spec: Record<string, unknown>
  connType?: ConnType
  canView?: boolean
  onCollect?: (collected: Record<string, unknown> | null | undefined) => void
}) {
  const panelRef = useRef<ConnectorConfigPanelHandle>(null)
  const [, bump] = useState(0)
  return (
    <PermContext.Provider value={permOf(canView)}>
      <button onClick={() => bump((n) => n + 1)}>rerender</button>
      <button onClick={async () => { onCollect?.(await panelRef.current?.collect()) }}>collect</button>
      <ConnectorConfigPanel ref={panelRef} connType={connType} spec={{ ...spec }} />
    </PermContext.Provider>
  )
}

/** 某个表单项里的 Select（label 文字 → 所在表单项 → 其中的 Select）。 */
function selectOf(label: string) {
  return screen.getByText(label).closest('.ant-form-item')!.querySelector('.ant-select')!
}

beforeEach(() => {
  vi.mocked(fetchCredentials).mockReset()
  vi.mocked(fetchCredentials).mockResolvedValue({ list: [], total: 0, page: 1, pageSize: 200 })
})

describe('ConnectorConfigPanel', () => {
  it('调用方重渲染传入等价的新对象时，不清空已填字段', () => {
    render(<Host spec={{}} />)
    const url = screen.getByLabelText('URL')
    fireEvent.change(url, { target: { value: 'https://erp.example.com/api' } })
    fireEvent.click(screen.getByText('rerender'))
    expect(screen.getByLabelText('URL')).toHaveValue('https://erp.example.com/api')
  })

  it('spec 内容真变（换模板）时表单重置为新模板值', () => {
    const { rerender } = render(<Host spec={{}} />)
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://typed.example.com' } })
    rerender(<Host spec={HTTP_PRESET} />)
    expect(screen.getByLabelText('URL')).toHaveValue('https://example.com/hook/openforge')
  })

  it('requestTemplate：单键 body 包裹形态与扁平形态都能回读，写出统一为 body 包裹形状', async () => {
    const collected: Array<Record<string, unknown> | null | undefined> = []
    // 扁平 spec（直连 API 建的）：此前只认 .body，打开即丢模板
    const { unmount } = render(
      <Host spec={{ ...HTTP_PRESET, requestTemplate: { title: '{{title}}' } }} onCollect={(s) => collected.push(s)} />)
    expect(screen.getByLabelText(/请求体模板/)).toHaveValue(JSON.stringify({ title: '{{title}}' }, null, 2))
    fireEvent.click(screen.getByText('collect'))
    await waitForCollect(collected)
    expect(collected[0]?.requestTemplate).toEqual({ body: { title: '{{title}}' } })

    unmount()
    // body 包裹 spec（页面写出/后端模板）：回显与原值一致
    render(<Host spec={HTTP_PRESET} onCollect={(s) => collected.push(s)} />)
    expect(screen.getByLabelText(/请求体模板/)).toHaveValue(JSON.stringify({ title: '{{title}}' }, null, 2))
  })

  it('扁平模板里 body 是对象但另有兄弟键：整体进编辑框，保存后出站内容不变（审查 P2）', async () => {
    const collected: Array<Record<string, unknown> | null | undefined> = []
    const flat = { body: { text: 'hi' }, title: '{{title}}' }
    render(<Host spec={{ ...HTTP_PRESET, requestTemplate: flat }} onCollect={(s) => collected.push(s)} />)
    // 不得只取 .body——否则 title 静默丢失
    expect(screen.getByLabelText(/请求体模板/)).toHaveValue(JSON.stringify(flat, null, 2))
    fireEvent.click(screen.getByText('collect'))
    await waitForCollect(collected)
    // 页面统一写单键 body 包络；后端对单键 {body} 取 body，出站体仍是原扁平对象
    expect(collected[0]?.requestTemplate).toEqual({ body: flat })
  })

  it('Method 为 GET 时不携带请求体模板（后端对 GET+requestTemplate 一律 6006）', async () => {
    const collected: Array<Record<string, unknown> | null | undefined> = []
    render(<Host spec={{ ...HTTP_PRESET, method: 'GET' }} onCollect={(s) => collected.push(s)} />)
    fireEvent.click(screen.getByText('collect'))
    await waitForCollect(collected)
    expect(collected[0]?.method).toBe('GET')
    expect(collected[0]?.requestTemplate).toBeUndefined()
  })

  it('凭据下拉按关键字远程搜索：输入即以关键字查列表接口，选项是接口返回的那一页', async () => {
    render(<Host spec={{}} />)
    const select = selectOf('认证凭据（可选）')
    fireEvent.mouseDown(select.querySelector('.ant-select-selector')!)
    vi.mocked(fetchCredentials).mockResolvedValue({
      list: [credential(9, 'cred_erp_main', 'ERP 主凭据', 'BEARER')], total: 1, page: 1, pageSize: 200,
    })
    fireEvent.change(select.querySelector('input')!, { target: { value: 'erp_m' } })
    // 取满服务端单页上限：按编码片段搜会被「包含这段文字」的其它编码挤，取 5 条不够
    await waitFor(() => expect(fetchCredentials).toHaveBeenCalledWith(1, 200, 'erp_m'))
    expect(await screen.findByText('ERP 主凭据（cred_erp_main）')).toBeInTheDocument()
  })

  it('搜索在途期间不给可选项：键入的那一刻旧选项就撤下，响应落地后才给新的', async () => {
    let resolveSearch: (page: PageData<Credential>) => void = () => undefined
    const home = { list: [credential(1, 'cred_old', '列表首页的旧凭据', 'BEARER')], total: 1, page: 1, pageSize: 200 }
    vi.mocked(fetchCredentials).mockImplementation(async (_page, _size, keyword) => (keyword
      ? new Promise<PageData<Credential>>((resolve) => { resolveSearch = resolve })
      : home))
    render(<Host spec={{}} />)
    const select = selectOf('认证凭据（可选）')
    fireEvent.mouseDown(select.querySelector('.ant-select-selector')!)
    await screen.findByText('列表首页的旧凭据（cred_old）')
    fireEvent.change(select.querySelector('input')!, { target: { value: 'erp_m' } })
    // rc-select 在搜索词变化时把首项设为激活项——在途期间还摆着旧选项的话，此刻回车选中的就是旧列表的第一条
    await waitFor(() => expect(screen.queryByText('列表首页的旧凭据（cred_old）')).toBeNull())
    await act(async () => {
      resolveSearch({ list: [credential(9, 'cred_erp_main', 'ERP 主凭据', 'BEARER')], total: 1, page: 1, pageSize: 200 })
    })
    expect(await screen.findByText('ERP 主凭据（cred_erp_main）')).toBeInTheDocument()
  }, 15000)

  it('带关键字的搜索失败时：清空旧结果并提示加载失败（不把上一次的结果冒充成这次的匹配项）', async () => {
    vi.mocked(fetchCredentials).mockImplementation(async (_page, _size, keyword) => {
      if (keyword) throw new Error('boom')
      return { list: [credential(1, 'cred_old', '列表首页的旧凭据', 'BEARER')], total: 1, page: 1, pageSize: 200 }
    })
    render(<Host spec={{}} />)
    const select = selectOf('认证凭据（可选）')
    fireEvent.mouseDown(select.querySelector('.ant-select-selector')!)
    await screen.findByText('列表首页的旧凭据（cred_old）')
    fireEvent.change(select.querySelector('input')!, { target: { value: 'erp_m' } })
    expect(await screen.findByText('凭据列表加载失败，请重新输入')).toBeInTheDocument()
    expect(screen.queryByText('列表首页的旧凭据（cred_old）')).toBeNull()
  }, 15000)

  it('凭据编码撞上对象原型上的名字（constructor）也照样取得到、配得上标签', async () => {
    vi.mocked(fetchCredentials).mockResolvedValue({
      list: [credential(77, 'constructor', '构造凭据', 'BEARER')], total: 1, page: 1, pageSize: 200,
    })
    render(<Host spec={{ credentialRef: 'constructor' }} />)
    expect(await screen.findByTitle('构造凭据（constructor）')).toBeInTheDocument()
  })

  it('表单已引用的凭据不在列表首页时，下拉框上仍有它的标签（按编码单独取一次）', async () => {
    // 列表首页（不带关键字）里没有它——有 120 条凭据、它排在后面
    vi.mocked(fetchCredentials).mockImplementation(async (_page, _size, keyword) => (keyword === 'cred_far_away'
      ? { list: [credential(77, 'cred_far_away', '排在很后面的凭据', 'BEARER')], total: 1, page: 1, pageSize: 200 }
      : { list: [], total: 120, page: 1, pageSize: 200 }))
    render(<Host spec={{ credentialRef: 'cred_far_away' }} />)
    await waitFor(() => expect(fetchCredentials).toHaveBeenCalledWith(1, 200, 'cred_far_away'))
    // 选中项显示名称与编码，而不是退化成裸编码
    expect(await screen.findByTitle('排在很后面的凭据（cred_far_away）')).toBeInTheDocument()
  })

  it('选中的凭据写进表单：收集到的 spec 带 credentialRef（下拉必须接住 Form.Item 注入的 value / onChange）', async () => {
    const collected: Array<Record<string, unknown> | null | undefined> = []
    vi.mocked(fetchCredentials).mockResolvedValue({
      list: [credential(9, 'cred_erp_main', 'ERP 主凭据', 'BEARER')], total: 1, page: 1, pageSize: 200,
    })
    render(<Host spec={HTTP_PRESET} onCollect={(s) => collected.push(s)} />)
    fireEvent.mouseDown(selectOf('认证凭据（可选）').querySelector('.ant-select-selector')!)
    fireEvent.click(await screen.findByText('ERP 主凭据（cred_erp_main）'))
    fireEvent.click(screen.getByText('collect'))
    await waitForCollect(collected)
    expect(collected[0], '表单校验应通过').not.toBeNull()
    expect(collected[0]?.credentialRef).toBe('cred_erp_main')
  })

  it('凭据按认证类型分给不同下拉：JDBC 的密码凭据只列 JDBC_PASSWORD', async () => {
    vi.mocked(fetchCredentials).mockResolvedValue({
      list: [credential(1, 'cred_api', '接口凭据', 'BEARER'), credential(2, 'cred_db', '库密码', 'JDBC_PASSWORD')],
      total: 2, page: 1, pageSize: 50,
    })
    render(<Host spec={{}} connType="JDBC_READONLY" />)
    fireEvent.mouseDown(selectOf('密码凭据').querySelector('.ant-select-selector')!)
    await waitFor(() => expect(screen.getByText('库密码（cred_db）')).toBeInTheDocument())
    expect(screen.queryByText('接口凭据（cred_api）')).toBeNull()
  })

  it('没有 conn:view 权限时不请求凭据列表，并提示列表不可用', async () => {
    render(<Host spec={{}} canView={false} />)
    expect(await screen.findByText(/凭据列表不可用/)).toBeInTheDocument()
    expect(fetchCredentials).not.toHaveBeenCalled()
  })
})

async function waitForCollect(collected: unknown[]) {
  for (let i = 0; i < 20 && collected.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 0))
  }
  expect(collected.length).toBeGreaterThan(0)
}
