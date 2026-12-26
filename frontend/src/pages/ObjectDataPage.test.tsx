import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ObjectDataPage from './ObjectDataPage'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { fetchLayout, fetchMetaObject, fetchMetaObjects, fetchRecords } from '../api/metadata'
import type { DynamicRecord, LayoutData, MetaFieldDef, MetaObjectDetail, MetaPageData, MetaObjectSummary } from '../api/metadata'

// R14 第五批（v1.28）：动态对象数据页——自动选中首个已发布对象并拉记录
// 2026-12-26 批（用户拍板项）：表单按设计器的「跨列」排栅格；设计过列宽的对象用固定布局、设计器的列宽是定值
// （没设计过列宽的对象仍是自动布局——固定布局下没宽的列会被长文本撑开，独立审查指出的回归）
vi.mock('../api/metadata', () => ({
  FIELD_TYPES: [{ value: 'STRING', label: '字符串' }, { value: 'NUMBER', label: '数值' }],
  fetchMetaObjects: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 50 })),
  fetchMetaObject: vi.fn(async () => ({
    id: 1, objectKey: 'equipment', displayName: '设备台账', tableName: 'obj_equipment',
    status: 'PUBLISHED', version: 1, createdAt: '2026-10-01',
    fields: [
      { id: 1, fieldKey: 'name', displayName: '名称', fieldType: 'STRING', required: true },
    ],
  })),
  fetchRecords: vi.fn(async () => ({ items: [{ id: 1, name: '空压机 A1' }], total: 1, page: 1, pageSize: 20 })),
  createRecord: vi.fn(),
  updateRecord: vi.fn(),
  deleteRecord: vi.fn(async () => undefined),
  fetchLayout: vi.fn(async () => ({ objectId: 1, layoutType: 'LIST', customized: false, fields: [{ fieldKey: 'name', visible: true }] })),
}))

function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

// 全量并发下默认的 1 秒等待 / 5 秒用例超时不够：成对放宽（重用例 30 秒）
configure({ asyncUtilTimeout: 10_000 })

const field = (id: number, fieldKey: string, displayName: string, fieldType: 'STRING' | 'NUMBER' | 'DATE', required = false): MetaFieldDef =>
  ({ id, fieldKey, displayName, fieldType, required, maxLength: null, refObject: null, refField: null, sortOrder: id - 1 })
/** name / price / made_at / note 四个字段 */
const EQUIPMENT_DETAIL: MetaObjectDetail = {
  id: 1, objectKey: 'equipment', displayName: '设备台账', tableName: 'obj_equipment', status: 'PUBLISHED', version: 1, createdAt: '2026-10-01',
  fields: [field(1, 'name', '名称', 'STRING', true), field(2, 'price', '价格', 'NUMBER'), field(3, 'made_at', '投产日期', 'DATE'), field(4, 'note', '备注', 'STRING')],
}
const EQUIPMENT_SUMMARY: MetaObjectSummary = {
  id: 1, objectKey: 'equipment', displayName: '设备台账', tableName: 'obj_equipment', status: 'PUBLISHED', version: 1, fieldCount: 4, createdAt: '2026-10-01',
}
const ONE_ROW: MetaPageData<DynamicRecord> = { items: [{ id: 1, name: '空压机 A1', price: 3200 }], total: 1, page: 1, pageSize: 20 }

beforeEach(() => {
  vi.clearAllMocks()
  // clearAllMocks 不清 mockResolvedValue 之外的持久实现：逐个摆回缺省，免得上一条用例的摆法漏到下一条
  vi.mocked(fetchMetaObjects).mockReset().mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50 })
  vi.mocked(fetchMetaObject).mockReset().mockResolvedValue({
    ...EQUIPMENT_DETAIL, fields: [field(1, 'name', '名称', 'STRING', true)],
  })
  vi.mocked(fetchRecords).mockReset().mockResolvedValue(ONE_ROW)
  vi.mocked(fetchLayout).mockReset().mockResolvedValue({
    objectId: 1, layoutType: 'LIST', customized: false, fields: [{ fieldKey: 'name', visible: true }],
  })
})

function renderPage() {
  return render(<PermContext.Provider value={permOf()}><ObjectDataPage /></PermContext.Provider>)
}

describe('ObjectDataPage', () => {
  it('无对象时空态', async () => {
    const { fetchMetaObjects } = await import('../api/metadata')
    renderPage()
    await waitFor(() => {
      expect(fetchMetaObjects).toHaveBeenCalled()
    })
  })

  it('自动选中首个已发布对象并加载记录', async () => {
    const { fetchMetaObjects, fetchRecords } = await import('../api/metadata')
    vi.mocked(fetchMetaObjects).mockResolvedValue({
      items: [
        { id: 1, objectKey: 'equipment', displayName: '设备台账', tableName: 'obj_equipment', status: 'PUBLISHED', version: 1, fieldCount: 1, createdAt: '2026-10-01' },
      ] as never,
      total: 1, page: 1, pageSize: 50,
    })
    renderPage()
    await waitFor(() => {
      expect(fetchRecords).toHaveBeenCalledWith('equipment', expect.anything())
    })
    expect(await screen.findByText('空压机 A1')).toBeInTheDocument()
  })

  // ===== 2026-12-26 批（用户拍板项）=====

  /** 弹出「新建记录」表单后各字段的（栅格类, 字段键）：按设计顺序。
   *  表单项内部自带一行（label / 控件两个 ant-col）——只取外层直接包着表单项的栅格 */
  const formGrid = () => [...document.querySelectorAll('.ant-modal .ant-row > .ant-col')]
    .filter((col) => col.querySelector(':scope > .ant-form-item'))
    .map((col) => [
      [...col.classList].find((cls) => /^ant-col-\d+$/.test(cls)) ?? '(无栅格)',
      col.querySelector('label')?.getAttribute('for'),
    ])

  it('表单按设计器的「跨列」排栅格：跨 1 / 2 / 3 列 = 占 8 / 16 / 24 栅格；隐藏的字段不出现；越界的值夹到 1~3', { timeout: 30_000 }, async () => {
    vi.mocked(fetchMetaObjects).mockResolvedValue({ items: [EQUIPMENT_SUMMARY], total: 1, page: 1, pageSize: 50 })
    vi.mocked(fetchMetaObject).mockResolvedValue(EQUIPMENT_DETAIL)
    vi.mocked(fetchLayout).mockImplementation(async (_id, type) => (type === 'FORM'
      ? {
          objectId: 1, layoutType: 'FORM', customized: true,
          fields: [
            { fieldKey: 'note', visible: false, colSpan: 3 },
            { fieldKey: 'name', visible: true, colSpan: 2 },
            { fieldKey: 'price', visible: true },
            { fieldKey: 'made_at', visible: true, colSpan: 3 },
          ],
        }
      : { objectId: 1, layoutType: 'LIST', customized: false, fields: EQUIPMENT_DETAIL.fields.map((f) => ({ fieldKey: f.fieldKey, visible: true })) }))
    renderPage()
    await screen.findByText('空压机 A1')
    fireEvent.click(screen.getByRole('button', { name: /新建记录/ }))
    await screen.findByRole('dialog')
    // 此前：不读跨列，一律一行一个（每个字段各占一整行）
    expect(formGrid()).toEqual([['ant-col-16', 'name'], ['ant-col-8', 'price'], ['ant-col-24', 'made_at']])

    // 越界：0 与 9 都夹到 1~3
    vi.mocked(fetchLayout).mockImplementation(async (_id, type) => (type === 'FORM'
      ? {
          objectId: 1, layoutType: 'FORM', customized: true,
          fields: [
            { fieldKey: 'name', visible: true, colSpan: 0 },
            { fieldKey: 'price', visible: true, colSpan: 9 },
          ],
        }
      : { objectId: 1, layoutType: 'LIST', customized: false, fields: EQUIPMENT_DETAIL.fields.map((f) => ({ fieldKey: f.fieldKey, visible: true })) }))
    cleanup()
    renderPage()
    await screen.findByText('空压机 A1')
    fireEvent.click(screen.getByRole('button', { name: /新建记录/ }))
    await screen.findByRole('dialog')
    expect(formGrid()).toEqual([['ant-col-8', 'name'], ['ant-col-24', 'price']])
    // 一格只有约 210 像素，「显示名（字段键）」长了要折行、不能裁（labelWrap）
    const labels = [...document.querySelectorAll('.ant-modal .ant-form-item-label')]
    expect(labels.length).toBeGreaterThan(0)
    expect(labels.every((el) => el.classList.contains('ant-form-item-label-wrap'))).toBe(true)
  })

  /** 默认派生的列表布局：全可见、没有列宽 */
  const DEFAULT_LIST: LayoutData = { objectId: 1, layoutType: 'LIST', customized: false, fields: EQUIPMENT_DETAIL.fields.map((f) => ({ fieldKey: f.fieldKey, visible: true })) }
  const NO_FORM: LayoutData = { objectId: 1, layoutType: 'FORM', customized: false, fields: [] }
  const colWidths = (container: HTMLElement) =>
    [...container.querySelectorAll('.ant-table colgroup col')].map((col) => (col as HTMLElement).style.width)

  it('设计过列宽的对象：列表固定布局、可横向滚动——设计器的列宽原值落在列定义上，没设宽的数据列给默认宽 200，操作列不给定宽', { timeout: 30_000 }, async () => {
    vi.mocked(fetchMetaObjects).mockResolvedValue({ items: [EQUIPMENT_SUMMARY], total: 1, page: 1, pageSize: 50 })
    vi.mocked(fetchMetaObject).mockResolvedValue(EQUIPMENT_DETAIL)
    vi.mocked(fetchLayout).mockImplementation(async (_id, type) => (type === 'LIST'
      ? {
          objectId: 1, layoutType: 'LIST', customized: true,
          fields: [
            { fieldKey: 'price', visible: true, width: 180 },
            { fieldKey: 'name', visible: true, width: 320, label: '设备名' },
            { fieldKey: 'made_at', visible: true },
            { fieldKey: 'note', visible: false },
          ],
        }
      : NO_FORM))
    const { container } = renderPage()
    await screen.findByText('空压机 A1')
    // 此前：自动布局把列宽只当提示（内容一挤列宽就变），也没有横向滚动
    const table = container.querySelector('.ant-table table') as HTMLTableElement
    expect(table.style.tableLayout).toBe('fixed')
    // 设了宽的列 = 设计值；没设宽的数据列（made_at）= 默认宽 200，长文本在这一列里折行；
    // 末列（操作）没设定宽：rc-table 不给它出 <col>，由它吃掉表比卡片窄时的多余宽度
    expect(colWidths(container), '列宽 = ID / price / name / made_at / 创建时间')
      .toEqual(['70px', '180px', '320px', '200px', '170px'])
    // 表宽 = 各列宽度之和（max-content）、至少铺满卡片；合计超出卡片宽度时内容区横向滚动
    expect(table).toHaveStyle({ tableLayout: 'fixed', minWidth: '100%' })
    expect(container.querySelector('.ant-table-content'), '列宽合计超出卡片宽度时可横向滚动')
      .toHaveStyle({ overflowX: 'auto', overflowY: 'hidden' })
    // 设计顺序与自定义标签照旧生效
    expect([...container.querySelectorAll('.ant-table-thead th')].map((th) => th.textContent))
      .toEqual(['ID', '价格', '设备名', '投产日期', '创建时间', '操作'])
  })

  it('没设计过列宽的对象：仍是自动布局、没有横向滚动（固定布局下没宽的列会被长文本撑开，是回归）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchMetaObjects).mockResolvedValue({ items: [EQUIPMENT_SUMMARY], total: 1, page: 1, pageSize: 50 })
    vi.mocked(fetchMetaObject).mockResolvedValue(EQUIPMENT_DETAIL)
    vi.mocked(fetchLayout).mockImplementation(async (_id, type) => (type === 'LIST' ? DEFAULT_LIST : NO_FORM))
    const { container } = renderPage()
    await screen.findByText('空压机 A1')
    // 默认布局（没定制）：与改成固定布局之前相同——自动布局、数据列不给宽、不出滚动容器
    const table = container.querySelector('.ant-table table') as HTMLTableElement
    expect(table.style.tableLayout, '自动布局').not.toBe('fixed')
    expect(table.style.minWidth).not.toBe('100%')
    // 自动布局下 rc-table 给每个数据列出一个不带宽的 <col>（末尾的操作列不出）
    const widths = colWidths(container)
    expect(widths.filter(Boolean), '只有 ID / 创建时间是页面自己的定宽').toEqual(['70px', '170px'])
    expect(widths.filter((w) => w === ''), '四个数据列都没有定宽').toHaveLength(4)
    expect(container.querySelector('.ant-table-content')?.getAttribute('style') ?? '', '没有横向滚动').not.toContain('overflow')

    // 定制过、但只有隐藏的列设了宽：渲染出来的列一个都没设宽，同样走自动布局
    cleanup()
    vi.mocked(fetchLayout).mockImplementation(async (_id, type) => (type === 'LIST'
      ? { objectId: 1, layoutType: 'LIST', customized: true, fields: [{ fieldKey: 'note', visible: false, width: 300 }, ...DEFAULT_LIST.fields.filter((f) => f.fieldKey !== 'note')] }
      : NO_FORM))
    const again = renderPage()
    await screen.findByText('空压机 A1')
    expect((again.container.querySelector('.ant-table table') as HTMLTableElement).style.tableLayout, '设宽的列不可见：自动布局').not.toBe('fixed')
  })
})
