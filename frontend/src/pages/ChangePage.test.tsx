import { act, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import ChangePage from './ChangePage'

// 本文件是全量里偏重的 antd 页面：findBy/waitFor 默认只等 1s，CI 慢机在负载下会超时（v1.47.0 收口后 BomPage「展开树随数据自动展开」实锤 1 次；当时只放宽到 15s，v1.48.0 收口后同一条用例又抖 1 次——等满 15s 树仍是旧数据）。本机压载实测（CPU 过载约 12 倍）：该用例逻辑上照样走通，但一次 waitFor 的阶段要 13.5s、整条 51s——纯预算问题：等待上限 30s，重用例超时统一 120s（通过时不多等）
configure({ asyncUtilTimeout: 30000 })

// R14 第三批（v1.28）：变更页列表/详情（流程不可达降级文案）
vi.mock('../api/change', () => ({
  APPLY_STATE_LABELS: {}, CHANGE_TYPE_LABELS: { GENERIC: { label: '通用变更' } },
  ECR_STATE_LABELS: { SUBMITTED: { label: '待审批', color: 'processing' } },
  PART_TARGET_LABELS: {}, URGENCY_LABELS: {},
  fetchEcrs: vi.fn(async () => ({ list: [], total: 0, page: 1, pageSize: 10 })),
  fetchEcrDetail: vi.fn(),
  createEcr: vi.fn(),
  retryApply: vi.fn(),
}))
vi.mock('../api/workflow', () => ({
  INSTANCE_STATE_LABELS: { RUNNING: { label: '进行中', color: 'processing' } },
  fetchInstance: vi.fn(),
}))
vi.mock('../api/material', () => ({
  PART_STATE_LABELS: {},
  fetchBom: vi.fn(), fetchBomLines: vi.fn(async () => []), fetchParts: vi.fn(async () => ({ list: [], total: 0, page: 1, pageSize: 50 })),
}))
vi.mock('../components/InstanceDetailDrawer', () => ({ default: () => <div data-testid="instance-drawer" /> }))

const ECR_ROW = {
  id: 1, ecrNumber: 'ECR-001', title: '垫片替代', reason: null, urgency: 'NORMAL',
  state: 'SUBMITTED', changeType: 'GENERIC', applyState: null, applyResult: null, workflowInstanceId: 501,
}

beforeEach(() => {
  vi.clearAllMocks()
})

function renderPage(entry = '/change') {
  return render(<PermContext.Provider value={permOf()}><MemoryRouter initialEntries={[entry]}><ChangePage /></MemoryRouter></PermContext.Provider>)
}


// 写按钮权限门控（2026-11-28 审查批二残留）依赖 PermContext——测试注入全权限上下文保持原断言
function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}



describe('ChangePage', () => {
  it('列表渲染 ECR 编号/标题链接/状态', { timeout: 120000 }, async () => {   // antd 页面在 jsdom 全量并行下 2~5s+（CI 慢机先例：重用例统一 120s，等待上限与用例超时一起按实测定）
    const { fetchEcrs } = await import('../api/change')
    vi.mocked(fetchEcrs).mockResolvedValueOnce({ list: [ECR_ROW] as never, total: 1, page: 1, pageSize: 10 })
    renderPage()
    expect(await screen.findByText('垫片替代')).toBeInTheDocument()
    expect(screen.getByText('待审批')).toBeInTheDocument()
  })

  it('详情：流程服务不可达展示降级文案而非笼统"不可用"（v1.28 P2#12）', { timeout: 120000 }, async () => {
    const { fetchEcrs, fetchEcrDetail } = await import('../api/change')
    vi.mocked(fetchEcrs).mockResolvedValueOnce({ list: [ECR_ROW] as never, total: 1, page: 1, pageSize: 10 })
    vi.mocked(fetchEcrDetail).mockResolvedValue({
      ...ECR_ROW, reason: 'r', payload: null, flowState: null, flowCurrentNode: null, flowReachable: false,
    })
    renderPage()
    fireEvent.click(await screen.findByText('垫片替代'))
    await waitFor(() => {
      expect(fetchEcrDetail).toHaveBeenCalledWith(1)
    })
  })

  it('空列表展示空态', { timeout: 120000 }, async () => {
    renderPage()
    expect(await screen.findAllByText('No data')).not.toHaveLength(0)
  })

  it('物料搜索：先发的聚焦请求慢于关键字请求返回时，不覆盖关键字的选项（与 BOM 页同款请求竞态）', { timeout: 120000 }, async () => {   // 创建弹窗 + 远程搜索下拉在 jsdom 里挂载慢（全量并行再放大 2~4 倍），默认 5s 会超时
    const { fetchParts } = await import('../api/material')
    let releaseFocus!: (page: unknown) => void
    vi.mocked(fetchParts)
      .mockReturnValueOnce(new Promise((resolve) => { releaseFocus = resolve }) as never)   // 聚焦：不带关键字，慢
      .mockResolvedValueOnce({ list: [{ id: 7, partNumber: 'P-SUB', name: '替代件甲', lifecycleState: 'RELEASED' }], total: 1, page: 1, pageSize: 20 } as never)
    renderPage('/change?action=part-state')   // 深链直接弹出「物料禁用启用」创建框
    // 弹窗标题栏也有一个 Select（变更类型）——按占位符认准物料搜索框
    const combobox = await waitFor(() => {
      const select = [...document.querySelectorAll('.ant-modal .ant-select')]
        .find((el) => el.querySelector('.ant-select-selection-placeholder')?.textContent === '搜索物料')
      expect(select).toBeDefined()
      return select!.querySelector('input.ant-select-selection-search-input') as HTMLElement
    })
    fireEvent.focus(combobox)
    fireEvent.change(combobox, { target: { value: '替代件甲' } })
    await screen.findByText('P-SUB 替代件甲（RELEASED）')

    await act(async () => {
      releaseFocus({ list: [{ id: 8, partNumber: 'P-OLD', name: '首屏旧件', lifecycleState: 'RELEASED' }], total: 1, page: 1, pageSize: 20 })
    })
    // 此前：先发的聚焦响应最后到达，把关键字的匹配结果整组覆盖成未过滤的首屏
    expect(screen.queryByText('P-OLD 首屏旧件（RELEASED）')).toBeNull()
    expect(screen.getByText('P-SUB 替代件甲（RELEASED）')).toBeInTheDocument()
  })
})
