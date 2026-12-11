import { act, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import DrawingPage from './DrawingPage'
import { PermContext, type PermContextValue } from '../perm/PermContext'

// 本文件是全量里偏重的 antd 页面：findBy/waitFor 默认只等 1s，CI 慢机在负载下会超时（v1.47.0 收口后 BomPage「展开树随数据自动展开」实锤 1 次；当时只放宽到 15s，v1.48.0 收口后同一条用例又抖 1 次——等满 15s 树仍是旧数据）。本机压载实测（CPU 过载约 12 倍）：该用例逻辑上照样走通，但一次 waitFor 的阶段要 13.5s、整条 51s——纯预算问题：等待上限 30s，重用例超时统一 120s（通过时不多等）
configure({ asyncUtilTimeout: 30000 })

// R14 第二批（v1.28）：图纸页列表/空态
vi.mock('../api/drawing', () => ({
  fetchDrawings: vi.fn(async () => ({ list: [], total: 0, page: 1, pageSize: 10 })),
  fetchDrawing: vi.fn(),
  fetchDrawingFiles: vi.fn(async () => []),
  fetchDrawingVersions: vi.fn(async () => []),
  fetchDrawingParts: vi.fn(async () => []),
  createDrawing: vi.fn(),
  deleteDrawing: vi.fn(async () => undefined),
  drawingAction: vi.fn(async () => undefined),
  uploadDrawingFile: vi.fn(),
  fetchDrawingReviewConfig: vi.fn(async () => ({ workflowReview: false })),
  downloadDrawingFile: vi.fn(async () => ({ blob: new Blob(), fileName: 'd.pdf' })),
  linkPart: vi.fn(async () => undefined),
  unlinkPart: vi.fn(async () => undefined),
}))
vi.mock('../api/material', () => ({
  fetchParts: vi.fn(async () => ({ list: [], total: 0, page: 1, pageSize: 50 })),
}))

function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

function renderPage() {
  return render(<PermContext.Provider value={permOf()}><DrawingPage /></PermContext.Provider>)
}

describe('DrawingPage', () => {
  it('列表渲染图号与状态 Tag（评审中/已发布）', { timeout: 120000 }, async () => {   // antd 页面在 jsdom 全量并行下 2~5s+（CI 慢机先例：重用例统一 120s，等待上限与用例超时一起按实测定）
    const { fetchDrawings } = await import('../api/drawing')
    vi.mocked(fetchDrawings).mockResolvedValueOnce({
      list: [
        { id: 1, drawingNumber: 'DWG-100', title: '壳体', versionMajor: 'A', versionMinor: 0, lifecycleState: 'REVIEWING', checkedOutBy: null },
        { id: 2, drawingNumber: 'DWG-101', title: '端盖', versionMajor: 'A', versionMinor: 2, lifecycleState: 'RELEASED', checkedOutBy: null },
      ] as never,
      total: 2, page: 1, pageSize: 10,
    })
    renderPage()
    expect(await screen.findByText('DWG-100')).toBeInTheDocument()
    expect(screen.getByText('DWG-101')).toBeInTheDocument()
    expect(screen.getByText('评审中')).toBeInTheDocument()
    expect(screen.getByText('已发布')).toBeInTheDocument()
  })

  it('空列表展示空态', { timeout: 120000 }, async () => {
    renderPage()
    expect(await screen.findAllByText('No data')).not.toHaveLength(0)
  })

  it('审签启用时隐藏「直接发布/驳回」并提示走待办（批三-B）', { timeout: 120000 }, async () => {
    const { fetchDrawings, fetchDrawing, fetchDrawingFiles, fetchDrawingReviewConfig } = await import('../api/drawing')
    vi.mocked(fetchDrawingReviewConfig).mockResolvedValueOnce({ workflowReview: true })
    vi.mocked(fetchDrawings).mockResolvedValueOnce({
      list: [{ id: 9, drawingNumber: 'DW202611280004', title: 'review-flow-verify', lifecycleState: 'REVIEWING', versionMajor: 'A', versionMinor: 0, checkedOutBy: null }] as never,
      total: 1, page: 1, pageSize: 10,
    })
    vi.mocked(fetchDrawing).mockResolvedValueOnce({
      id: 9, drawingNumber: 'DW202611280004', title: 'review-flow-verify', lifecycleState: 'REVIEWING', versionMajor: 'A', versionMinor: 0, checkedOutBy: null,
    } as never)
    vi.mocked(fetchDrawingFiles).mockResolvedValueOnce([])
    vi.mocked(await import('../api/drawing')).fetchDrawingVersions.mockResolvedValueOnce([])
    vi.mocked(await import('../api/drawing')).fetchDrawingParts.mockResolvedValueOnce([])
    renderPage()
    fireEvent.click(await screen.findByText('review-flow-verify'))
    // 行内「详情」按钮打开抽屉
    const row = screen.getByText('review-flow-verify').closest('tr')
    const detailBtn = Array.from(row?.querySelectorAll('button') ?? []).find(b => (b.textContent || '').replace(/\s/g, '').includes('详情'))
    fireEvent.click(detailBtn!)
    await waitFor(() => expect(screen.getByText(/审签流程已启用/)).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /发\s*布/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /驳\s*回/ })).toBeNull()
  })

  it('关联物料搜索：抽屉打开时的首屏请求慢于关键字请求返回时，不覆盖关键字的选项（与 BOM 页同款请求竞态）', { timeout: 120000 }, async () => {   // 抽屉 + 页签 + 远程搜索下拉在 jsdom 里挂载慢（全量并行再放大 2~4 倍），默认 5s 会超时
    const { fetchDrawings, fetchDrawing, fetchDrawingVersions, fetchDrawingParts } = await import('../api/drawing')
    const { fetchParts } = await import('../api/material')
    const DRAWING = { id: 9, drawingNumber: 'DWG-RACE', title: 'part-search-race', lifecycleState: 'RELEASED', versionMajor: 'A', versionMinor: 0, checkedOutBy: null }
    vi.mocked(fetchDrawings).mockResolvedValueOnce({ list: [DRAWING], total: 1, page: 1, pageSize: 10 } as never)
    vi.mocked(fetchDrawing).mockResolvedValueOnce({ ...DRAWING } as never)
    vi.mocked(fetchDrawingVersions).mockResolvedValueOnce([])
    vi.mocked(fetchDrawingParts).mockResolvedValueOnce([])
    let releaseInitial!: (page: unknown) => void
    vi.mocked(fetchParts)
      .mockReturnValueOnce(new Promise((resolve) => { releaseInitial = resolve }) as never)   // 打开抽屉时的首屏，慢
      .mockResolvedValueOnce({ list: [{ id: 7, partNumber: 'P-SUB', name: '替代件甲' }], total: 1, page: 1, pageSize: 50 } as never)
    renderPage()
    fireEvent.click(await screen.findByText('part-search-race'))
    const row = screen.getByText('part-search-race').closest('tr')
    fireEvent.click(Array.from(row?.querySelectorAll('button') ?? []).find((b) => (b.textContent || '').replace(/\s/g, '').includes('详情'))!)
    fireEvent.click(await screen.findByText('关联物料（0）'))
    // 「关联物料」页签里还有一个角色 Select——按占位符认准物料搜索框
    const combobox = await waitFor(() => {
      const select = [...document.querySelectorAll('.ant-drawer .ant-select')]
        .find((el) => el.querySelector('.ant-select-selection-placeholder')?.textContent === '选择物料')
      expect(select).toBeDefined()
      return select!.querySelector('input.ant-select-selection-search-input') as HTMLElement
    })
    fireEvent.change(combobox, { target: { value: '替代件甲' } })
    await screen.findByText('P-SUB（替代件甲）')

    await act(async () => {
      releaseInitial({ list: [{ id: 8, partNumber: 'P-OLD', name: '首屏旧件' }], total: 1, page: 1, pageSize: 50 })
    })
    // 此前：先发的首屏响应最后到达，把关键字的匹配结果整组覆盖成未过滤的首屏
    expect(screen.queryByText('P-OLD（首屏旧件）')).toBeNull()
    expect(screen.getByText('P-SUB（替代件甲）')).toBeInTheDocument()
  })

})
