import { configure, fireEvent, render, screen } from '@testing-library/react'
import type { Key, ReactNode } from 'react'
import { PermContext, type PermContextValue } from '../perm/PermContext'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import OrgAdminPage from './OrgAdminPage'

// 第三条用例要开弹窗、渲染成员表：全量并发下默认的 1 秒异步等待 / 5 秒用例超时不够（2026-12-21 全量跑超时过一次）
configure({ asyncUtilTimeout: 5000 })

// R14 第四批（v1.28）：组织页树渲染/空态
// jsdom 里 antd Tree 的虚拟列表零高度、一个节点都不渲染（R14 时只能断言「容器在」）。
// 这里把 Tree 换成一个按 treeData 渲染节点标题、点节点即选中的桩（容器类名保留）——数据面与「选中之后的界面」都能断言了。
vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>()
  type StubNode = { key: Key; title: ReactNode; children?: StubNode[] }
  // 桩是一棵「全部展开」的树：各层节点平铺渲染
  const flatten = (list: StubNode[]): StubNode[] => list.flatMap((n) => [n, ...flatten(n.children ?? [])])
  return {
    ...actual,
    Tree: (props: { treeData?: StubNode[]; onSelect?: (keys: Key[]) => void }) => (
      <div className="ant-tree">
        {flatten(props.treeData ?? []).map((n) => (
          <div key={n.key} className="ant-tree-treenode" role="button" onClick={() => props.onSelect?.([n.key])}>{n.title}</div>
        ))}
      </div>
    ),
  }
})
vi.mock('../api/org', () => ({
  fetchOrgTree: vi.fn(async () => []),
  fetchOrgUsers: vi.fn(async () => []),
  createOrg: vi.fn(),
  updateOrg: vi.fn(),
  deleteOrg: vi.fn(async () => undefined),
}))
vi.mock('../api/user', () => ({
  fetchUsers: vi.fn(async () => ({ list: [], total: 0, page: 1, pageSize: 50 })),
  assignUserOrg: vi.fn(async () => undefined),
}))

beforeEach(() => {
  vi.clearAllMocks()
})


// 写按钮权限门控（2026-11-28 审查批二残留）依赖 PermContext——测试注入全权限上下文保持原断言
function permOf(): PermContextValue {
  return {
    user: { id: 1, username: 'admin', displayName: 'admin', email: null, roles: ['ADMINS'], menus: [], permissions: [], userType: 'NORMAL' },
    hasPerm: () => true,
    hasMenu: () => true,
  }
}

describe('OrgAdminPage', () => {
  it('加载组织树并渲染节点（标题 = 名称（编码））、挂载 Tree 容器', async () => {
    const { fetchOrgTree } = await import('../api/org')
    vi.mocked(fetchOrgTree).mockResolvedValueOnce([
      {
        id: 1, orgCode: 'HQ', orgName: '总部', parentId: null, sortOrder: 1,
        children: [
          { id: 2, orgCode: 'RD', orgName: '研发部', parentId: 1, sortOrder: 1, children: [] },
        ],
      },
    ] as never)
    const { container } = render(<PermContext.Provider value={permOf()}><OrgAdminPage /></PermContext.Provider>)
    await vi.waitFor(() => {
      expect(fetchOrgTree).toHaveBeenCalledTimes(1)
    })
    expect((await screen.findAllByText(/组织/)).length).toBeGreaterThan(0)
    expect(await screen.findByText('总部（HQ）')).toBeTruthy()
    expect(await screen.findByText('研发部（RD）')).toBeTruthy()
    expect(container.querySelector('.ant-tree')).toBeTruthy()
  })

  it('空树时 Tree 容器仍在、无组织节点', async () => {
    const { container } = render(<PermContext.Provider value={permOf()}><OrgAdminPage /></PermContext.Provider>)
    await vi.waitFor(() => {
      expect(container.querySelector('.ant-tree')).toBeTruthy()
    })
    expect(container.querySelectorAll('.ant-tree-treenode')).toHaveLength(0)
  })

  it('重命名后右侧成员卡片的标题跟着变——重新拉树后选中节点换成新树里的那一个', async () => {
    // 2026-12-21 e2e 骨架21 首跑翻出：重命名只重新拉了树，选中节点还是旧对象，卡片标题停在旧名
    const orgApi = await import('../api/org')
    const treeOf = (orgName: string) => [
      { id: 1, orgCode: 'HQ', orgName, parentId: null, sortOrder: 1, children: [] },
    ] as never
    vi.mocked(orgApi.fetchOrgTree).mockResolvedValueOnce(treeOf('总部')).mockResolvedValueOnce(treeOf('集团'))
    vi.mocked(orgApi.updateOrg).mockResolvedValueOnce(undefined as never)
    render(<PermContext.Provider value={permOf()}><OrgAdminPage /></PermContext.Provider>)
    fireEvent.click(await screen.findByRole('button', { name: '总部（HQ）' }))
    await screen.findByText('总部 · 成员')
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    fireEvent.change(await screen.findByLabelText('组织名称'), { target: { value: '集团' } })
    // 单测环境没套 ConfigProvider，Modal 的按钮文案跟默认 locale 走（OK）；真应用是「确定」
    fireEvent.click(screen.getByRole('button', { name: /^(OK|确\s*定)$/ }))
    await screen.findByText('集团 · 成员')
    expect(orgApi.updateOrg).toHaveBeenCalledWith(1, { orgName: '集团', sortOrder: 1 })
  }, 30_000)
})
