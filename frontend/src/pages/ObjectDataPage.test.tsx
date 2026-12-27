import { act, cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { message } from 'antd'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ObjectDataPage from './ObjectDataPage'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { fetchLayout, fetchMetaObject, fetchMetaObjects, fetchRecords } from '../api/metadata'
import type { DynamicRecord, LayoutData, MetaFieldDef, MetaObjectDetail, MetaPageData, MetaObjectSummary } from '../api/metadata'

// R14 第五批（v1.28）：动态对象数据页——自动选中首个已发布对象并拉记录
// 2026-12-26 批（用户拍板项）：表单按设计器的「跨列」排栅格；设计过列宽的对象用固定布局、设计器的列宽是定值
// （没设计过列宽的对象仍是自动布局——固定布局下没宽的列会被长文本撑开，独立审查指出的回归）
// 2026-12-27 批：切对象的请求序号守卫——定义 / 布局 / 记录三路请求都只认最后一次切对象的那一次；换对象先清旧行
// （独立审查处置：写操作回来后用最新的 load 重拉、期间切了对象就不重拉；定义加载失败与在途分开，失败不转圈、可重试）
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

  // ===== 2026-12-27 批：切对象的请求序号守卫 =====

  /** 手动落定的 Promise：造「先发的请求晚到」的时序。 */
  function deferred<T>() {
    let resolve!: (v: T) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  const MOLD_DETAIL: MetaObjectDetail = {
    id: 2, objectKey: 'mold', displayName: '模具台账', tableName: 'obj_mold', status: 'PUBLISHED', version: 1, createdAt: '2026-10-01',
    fields: [field(1, 'code', '模具编号', 'STRING', true), field(2, 'cavity', '型腔数', 'NUMBER')],
  }
  const MOLD_SUMMARY: MetaObjectSummary = {
    id: 2, objectKey: 'mold', displayName: '模具台账', tableName: 'obj_mold', status: 'PUBLISHED', version: 1, fieldCount: 2, createdAt: '2026-10-01',
  }
  const MOLD_ROWS: MetaPageData<DynamicRecord> = { items: [{ id: 5, code: 'M-005', cavity: 4 }], total: 1, page: 1, pageSize: 20 }

  /** 两个已发布对象（甲 equipment 自动选中 / 乙 mold）：定义与列表布局按对象给——列头一个是「名称」、一个是「模具编号」 */
  function twoObjects() {
    vi.mocked(fetchMetaObjects).mockResolvedValue({ items: [EQUIPMENT_SUMMARY, MOLD_SUMMARY], total: 2, page: 1, pageSize: 50 })
    vi.mocked(fetchMetaObject).mockImplementation(async (id) => (id === 2 ? MOLD_DETAIL : EQUIPMENT_DETAIL))
    vi.mocked(fetchLayout).mockImplementation(async (id, type) => ({
      objectId: id, layoutType: type, customized: false,
      fields: [{ fieldKey: id === 2 ? 'code' : 'name', visible: true }],
    }))
  }

  /** 在卡片右上角的对象下拉里切到另一个对象（下拉是 portal，选项按文字点） */
  const switchTo = async (label: string) => {
    fireEvent.mouseDown(document.querySelector('.ant-card-extra .ant-select-selector')!)
    fireEvent.click(await screen.findByText(label))
  }
  /** 表格的转圈（antd Spin 的出现与收起在 jsdom 里走定时器：用 waitFor 等） */
  const tableSpinning = () => document.querySelector('.ant-table-wrapper .ant-spin-spinning') !== null
  const newRecordBtn = () => screen.getByRole('button', { name: /新建记录/ })

  it('切对象：先点的对象的记录响应晚到，不盖掉后点的对象的行；先发的那一次落定时不收后一次的转圈', { timeout: 30_000 }, async () => {
    twoObjects()
    const equipmentRows = deferred<MetaPageData<DynamicRecord>>()
    const moldRows = deferred<MetaPageData<DynamicRecord>>()
    vi.mocked(fetchRecords).mockImplementation((key) => (key === 'equipment' ? equipmentRows.promise : moldRows.promise))
    renderPage()
    // 甲（自动选中）的记录扣住；此时切到乙，乙的记录也扣住
    await switchTo('模具台账（mold）')
    await screen.findByText('模具编号')   // 乙的定义落定
    await waitFor(() => expect(tableSpinning(), '乙的记录在途：表在转圈').toBe(true))

    // 此前：甲的记录这时候到，直接把乙的行换掉、转圈也被甲那一次收走（乙还在途表就解锁了）
    await act(async () => { equipmentRows.resolve(ONE_ROW) })
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    // 按行数断言：甲的行摆在乙的列下时，名称那列显示的是「-」，按文字找不到不等于行没进来
    expect(document.querySelectorAll('.ant-table-tbody tr.ant-table-row'), '晚到的甲的行不能显示到乙的表里').toHaveLength(0)
    expect(screen.getByText('模具编号'), '列还是乙的').toBeInTheDocument()
    expect(tableSpinning(), '乙还在途：转圈不能被甲那一次收走').toBe(true)

    await act(async () => { moldRows.resolve(MOLD_ROWS) })
    expect(await screen.findByText('M-005')).toBeInTheDocument()
    await waitFor(() => expect(tableSpinning()).toBe(false))
    expect(fetchRecords).toHaveBeenLastCalledWith('mold', expect.anything())
  })

  it('切对象：先点的对象的定义响应晚到，不盖掉后点的对象的列（此前详情与两个布局各改各的，晚到的那一份把列换回去）', { timeout: 30_000 }, async () => {
    twoObjects()
    const equipmentDef = deferred<MetaObjectDetail>()
    let equipmentCalls = 0
    vi.mocked(fetchMetaObject).mockImplementation((id) => {
      if (id === 1 && ++equipmentCalls === 1) return equipmentDef.promise   // 甲（自动选中）的定义扣住
      return Promise.resolve(id === 2 ? MOLD_DETAIL : EQUIPMENT_DETAIL)
    })
    renderPage()
    await switchTo('模具台账（mold）')
    await screen.findByText('模具编号')
    expect(screen.queryByText('名称'), '此刻的列是乙的').not.toBeInTheDocument()

    // 甲的定义这时候才到
    await act(async () => { equipmentDef.resolve(EQUIPMENT_DETAIL) })
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(screen.getByText('模具编号'), '列还是乙的').toBeInTheDocument()
    expect(screen.queryByText('名称'), '晚到的甲的列不能盖掉乙的').not.toBeInTheDocument()
    expect(screen.getByText(/模具台账 → 物理表/), '页头还是乙的').toBeInTheDocument()
  })

  it('切对象后、新对象的定义落定之前：上一个对象的行立刻清空，「新建记录」不可点；落定后恢复', { timeout: 30_000 }, async () => {
    twoObjects()
    renderPage()
    await screen.findByText('空压机 A1')   // 甲（自动选中）：定义与行都到了
    expect(newRecordBtn()).toBeEnabled()

    const moldDef = deferred<MetaObjectDetail>()
    const moldRows = deferred<MetaPageData<DynamicRecord>>()
    vi.mocked(fetchMetaObject).mockImplementation((id) => (id === 2 ? moldDef.promise : Promise.resolve(EQUIPMENT_DETAIL)))
    vi.mocked(fetchRecords).mockImplementation((key) => (key === 'mold' ? moldRows.promise : Promise.resolve(ONE_ROW)))
    await switchTo('模具台账（mold）')
    // 新定义落定之前：甲的行已经清掉，新建不可点（表单会按旧定义的字段渲染、请求却发到新对象上）
    expect(screen.queryByText('空压机 A1'), '甲的行立刻清掉').not.toBeInTheDocument()
    expect(newRecordBtn(), '新对象的定义没落定之前不可点').toBeDisabled()
    expect(screen.getByRole('button', { name: /过\s*滤/ }), '过滤字段还是上一个对象的：不可点').toBeDisabled()

    await act(async () => { moldDef.resolve(MOLD_DETAIL) })
    await waitFor(() => expect(newRecordBtn()).toBeEnabled())
    await act(async () => { moldRows.resolve(MOLD_ROWS) })
    expect(await screen.findByText('M-005')).toBeInTheDocument()
  })

  it('切对象后新对象的记录先到、定义还没到：表格仍罩住（此刻的列还是上一个对象的，乙的行不能摆在甲的列下让人点）；定义落定后收起', { timeout: 30_000 }, async () => {
    twoObjects()
    const moldDef = deferred<MetaObjectDetail>()
    vi.mocked(fetchMetaObject).mockImplementation((id) => (id === 2 ? moldDef.promise : Promise.resolve(EQUIPMENT_DETAIL)))
    vi.mocked(fetchRecords).mockImplementation((key) => Promise.resolve(key === 'mold' ? MOLD_ROWS : ONE_ROW))
    renderPage()
    await screen.findByText('空压机 A1')
    await switchTo('模具台账（mold）')
    await waitFor(() => expect(fetchRecords).toHaveBeenLastCalledWith('mold', expect.anything()))
    // 乙的记录已经落定（响应是立即的）、定义还扣着：转圈不收——罩层拦着指针事件
    await act(async () => { await new Promise((r) => setTimeout(r, 80)) })
    expect(tableSpinning(), '定义没落定：表格仍罩住').toBe(true)
    expect(newRecordBtn()).toBeDisabled()

    await act(async () => { moldDef.resolve(MOLD_DETAIL) })
    expect(await screen.findByText('M-005')).toBeInTheDocument()
    await waitFor(() => expect(tableSpinning()).toBe(false))
  })

  it('被超越的那一次加载失败不弹错误提示（切走之后，甲的记录 / 定义才失败）；当前这一次失败照常提示', { timeout: 30_000 }, async () => {
    twoObjects()
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    const equipmentRows = deferred<MetaPageData<DynamicRecord>>()
    const equipmentDef = deferred<MetaObjectDetail>()
    let equipmentDefCalls = 0
    vi.mocked(fetchMetaObject).mockImplementation((id) => {
      if (id === 1 && ++equipmentDefCalls === 1) return equipmentDef.promise   // 甲（自动选中）的定义也扣住
      return Promise.resolve(id === 2 ? MOLD_DETAIL : EQUIPMENT_DETAIL)
    })
    vi.mocked(fetchRecords).mockImplementation((key) => (key === 'equipment' ? equipmentRows.promise : Promise.resolve(MOLD_ROWS)))
    renderPage()
    await switchTo('模具台账（mold）')
    await screen.findByText('M-005')
    await act(async () => { equipmentRows.reject(new Error('甲的记录加载失败')) })
    await act(async () => { equipmentDef.reject(new Error('甲的定义加载失败')) })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(error, '作废的那两次失败都不提示').not.toHaveBeenCalled()
    expect(screen.getByText('M-005'), '乙的行还在').toBeInTheDocument()
    expect(screen.getByText('模具编号'), '乙的列还在（甲的定义失败不能把列清掉）').toBeInTheDocument()

    // 当前这一次失败：照常提示
    vi.mocked(fetchRecords).mockRejectedValue(new Error('乙的记录加载失败'))
    fireEvent.click(screen.getByRole('button', { name: 'reload' }))
    await waitFor(() => expect(error).toHaveBeenCalledWith('乙的记录加载失败'))
  })

  // ===== 2026-12-27 独立审查处置 =====

  /** 行上的「删除」→ 气泡里的确定（没包 ConfigProvider，antd 默认文案是 OK；两个汉字的按钮文案中间 antd 会插空格） */
  const confirmDelete = async () => {
    fireEvent.click(screen.getByRole('button', { name: /删\s*除/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }))
  }
  const lastRowsQuery = () => vi.mocked(fetchRecords).mock.calls[vi.mocked(fetchRecords).mock.calls.length - 1][1]

  it('删除后按当前的页码重拉（停在第 2 页删一行：重拉的仍是第 2 页——此前行上的删除拿着列定义那一轮的 load，拉回第 1 页的行而分页停在第 2 页）', { timeout: 30_000 }, async () => {
    vi.mocked(fetchMetaObjects).mockResolvedValue({ items: [EQUIPMENT_SUMMARY], total: 1, page: 1, pageSize: 50 })
    const { deleteRecord } = await import('../api/metadata')
    // 31 条、每页 15：有两页
    vi.mocked(fetchRecords).mockImplementation(async (_key, q) => (q.page === 2
      ? { items: [{ id: 7, name: '第 2 页的设备' }], total: 31, page: 2, pageSize: 15 }
      : { ...ONE_ROW, total: 31, pageSize: 15 }))
    renderPage()
    await screen.findByText('空压机 A1')
    await waitFor(() => expect(document.querySelector('.ant-pagination-item-2')).toBeTruthy())
    fireEvent.click(document.querySelector('.ant-pagination-item-2')!)
    expect(await screen.findByText('第 2 页的设备')).toBeInTheDocument()

    await confirmDelete()
    await waitFor(() => expect(deleteRecord).toHaveBeenCalledWith('equipment', 7))
    await waitFor(() => expect(vi.mocked(fetchRecords).mock.calls.length).toBeGreaterThanOrEqual(3))
    expect(lastRowsQuery().page, '重拉的是当前的页码').toBe(2)
  })

  it('删除在途时切到别的对象：删除回来后不重拉（此前旧闭包的 load 抢到最新序号，把甲的行刷进乙的列下）', { timeout: 30_000 }, async () => {
    twoObjects()
    const { deleteRecord } = await import('../api/metadata')
    const deleting = deferred<void>()
    vi.mocked(deleteRecord).mockReturnValue(deleting.promise)
    vi.mocked(fetchRecords).mockImplementation((key) => Promise.resolve(key === 'mold' ? MOLD_ROWS : ONE_ROW))
    renderPage()
    await screen.findByText('空压机 A1')
    await confirmDelete()
    await waitFor(() => expect(deleteRecord).toHaveBeenCalledWith('equipment', 1))

    // 删除还在途：切到乙，乙的定义与行都落定
    await switchTo('模具台账（mold）')
    await screen.findByText('M-005')
    const callsBefore = vi.mocked(fetchRecords).mock.calls.length
    // 甲的删除这时候才回来
    await act(async () => { deleting.resolve(undefined) })
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(screen.getByText('M-005'), '乙的行还在').toBeInTheDocument()
    expect(document.querySelectorAll('.ant-table-tbody tr.ant-table-row'), '甲的行不能被刷回来（按行数断言）').toHaveLength(1)
    expect(fetchRecords, '不为甲重拉').toHaveBeenCalledTimes(callsBefore)
  })

  it('定义加载失败：表格不一直转圈，出一条带「重试」的提示（新建仍不可点）；重试后定义落定、恢复', { timeout: 30_000 }, async () => {
    vi.mocked(fetchMetaObjects).mockResolvedValue({ items: [EQUIPMENT_SUMMARY], total: 1, page: 1, pageSize: 50 })
    const error = vi.spyOn(message, 'error').mockImplementation((() => (() => {})) as never)
    let defCalls = 0
    vi.mocked(fetchMetaObject).mockImplementation(() => (++defCalls === 1
      ? Promise.reject(new Error('定义加载失败')) : Promise.resolve(EQUIPMENT_DETAIL)))
    renderPage()
    await waitFor(() => expect(error).toHaveBeenCalledWith('加载对象定义失败'))
    // 此前：失败后「定义没落定」一直成立，表格一直转圈，也没有重试入口
    await waitFor(() => expect(tableSpinning()).toBe(false))
    expect(screen.getByText('对象定义加载失败')).toBeInTheDocument()
    expect(newRecordBtn(), '定义没落定：新建仍不可点').toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }))
    expect(await screen.findByText('名称')).toBeInTheDocument()
    await waitFor(() => expect(newRecordBtn()).toBeEnabled())
    expect(screen.queryByText('对象定义加载失败')).not.toBeInTheDocument()
    expect(screen.getByText('空压机 A1')).toBeInTheDocument()
  })
})
