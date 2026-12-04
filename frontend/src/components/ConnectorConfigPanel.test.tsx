import { fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { describe, expect, it } from 'vitest'
import ConnectorConfigPanel, { type ConnectorConfigPanelHandle } from './ConnectorConfigPanel'

/**
 * 配置面板契约（v1.46 e2e 实纱回钉）：
 * - 表单初始化按 spec 内容键控：调用方每次渲染传等价新对象不得清空用户已填字段；
 * - spec 内容真变（换模板/换步骤）才重置；
 * - requestTemplate 两种形态回读（单键 {body:{…}} / 扁平 {…}），写出统一为设计文档的 body 包裹形状；
 * - GET 不携带请求体模板。
 */

const HTTP_PRESET = {
  schemaVersion: 1, method: 'POST', url: 'https://example.com/hook/openforge',
  requestTemplate: { body: { title: '{{title}}' } },
}

/** 模拟真实调用方：每次渲染都传「等价的新对象」（集成页/画布传 stepSpec ?? {} 的实况）。 */
function Host({ spec, onCollect }: {
  spec: Record<string, unknown>
  onCollect?: (collected: Record<string, unknown> | null | undefined) => void
}) {
  const panelRef = useRef<ConnectorConfigPanelHandle>(null)
  const [, bump] = useState(0)
  return (
    <>
      <button onClick={() => bump((n) => n + 1)}>rerender</button>
      <button onClick={async () => { onCollect?.(await panelRef.current?.collect()) }}>collect</button>
      <ConnectorConfigPanel ref={panelRef} connType="HTTP_REST" spec={{ ...spec }} credentials={[]} />
    </>
  )
}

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
})

async function waitForCollect(collected: unknown[]) {
  for (let i = 0; i < 20 && collected.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 0))
  }
  expect(collected.length).toBeGreaterThan(0)
}
