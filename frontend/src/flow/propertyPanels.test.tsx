import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { NODE_PANEL_SLOTS } from './propertyPanels'
import type { FlowDef, FlowNode } from './flowModel'

/**
 * 编排步骤面板契约（编排画布 e2e 首跑实纱回钉，2026-12-06；2026-12-27 链内放开 SMTP_EMAIL）：
 * - 步骤类型只给链内支持的三型——后端 ChainSpecs.parse 的契约，其余类型保存即被拒（6006）。
 *   此前下拉多列了通知三型，选了填完也永远存不上；
 * - 面板改动须「应用到步骤」才写入节点：已配置的步骤同样常驻提示（此前只在 spec 为空时提示，
 *   骨架自带的占位步骤改了直接关抽屉，改动无声丢弃）。
 */

vi.mock('../api/connector', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/connector')>(),
  fetchCredentials: vi.fn(async () => ({ list: [], total: 0, page: 1, pageSize: 100 })),
}))

const StepPanel = NODE_PANEL_SLOTS.STEP
const def: FlowDef = { nodes: [], edges: [] }
const PLACEHOLDER_SPEC = { schemaVersion: 1, method: 'GET', url: 'https://example.com/api' }

function renderStep(node: Partial<FlowNode>) {
  return render(
    <StepPanel node={{ id: 's1', type: 'STEP', stepType: 'HTTP_REST', stepSpec: {}, ...node } as FlowNode}
      def={def} readOnly={false} patch={() => undefined} />,
  )
}

describe('编排步骤面板', () => {
  it('步骤类型只给链内支持的三型（后端 ChainSpecs 契约）', async () => {
    renderStep({})
    // 步骤类型 Select 在带文字的 <label> 里（不是 Form.Item，label 无 for）
    const selector = screen.getByText('步骤类型').closest('label')!.querySelector('.ant-select-selector')!
    fireEvent.mouseDown(selector)
    await waitFor(() => expect(document.querySelectorAll('.ant-select-item-option').length).toBeGreaterThan(0))
    expect([...document.querySelectorAll('.ant-select-item-option')].map((el) => el.textContent))
      .toEqual(['HTTP/REST 接口', '数据库直连（只读）', '邮件通知（SMTP）'])
  })

  it('未配置的步骤提示先配置；已配置的步骤常驻提示「应用到步骤」才写入、关抽屉不保存', async () => {
    const { unmount } = renderStep({})
    expect(await screen.findByText('尚未配置连接参数——配置后点击「应用到步骤」（直接关闭抽屉不会保存）'))
      .toBeInTheDocument()
    expect(screen.queryByText(/面板修改后点击/)).toBeNull()
    unmount()

    renderStep({ stepSpec: PLACEHOLDER_SPEC })
    expect(await screen.findByText('面板修改后点击「应用到步骤」才写入节点；直接关闭抽屉不会保存'))
      .toBeInTheDocument()
  })
})
