import { describe, expect, it, vi } from 'vitest'

vi.mock('./client', () => ({ del: vi.fn(), get: vi.fn(), post: vi.fn(), put: vi.fn(), upload: vi.fn() }))

import { INDEX_TIMEOUT_MS, createKnowledge, fetchReindexStatus, startReindex, updateKnowledge } from './knowledge'
import { get, post, put } from './client'

/** 知识条目的新建 / 编辑要在接口侧按片调模型建索引（最多 32 片）：超时与上传同一个口径。 */
describe('knowledge api', () => {
  it('新建 / 编辑带建索引专用的超时（120 秒；写类缺省 30 秒在在线模型下二十来片就超了——页面报失败、服务端照样落库）', async () => {
    vi.mocked(post).mockResolvedValue({ id: 1 } as never)
    vi.mocked(put).mockResolvedValue({ id: 1 } as never)

    await createKnowledge({ title: '标题', content: '正文' })
    await updateKnowledge(1, { title: '标题', content: '正文' })

    expect(INDEX_TIMEOUT_MS).toBe(120_000)
    expect(vi.mocked(post).mock.calls[0][2]).toEqual({ timeoutMs: INDEX_TIMEOUT_MS })
    expect(vi.mocked(put).mock.calls[0][2]).toEqual({ timeoutMs: INDEX_TIMEOUT_MS })
  })

  it('重建索引（2026-12-27 晚批）：POST 同路径开始、GET 同路径查状态（异步执行，不带建索引的 120 秒超时）', async () => {
    vi.mocked(post).mockResolvedValue({ running: true } as never)
    vi.mocked(get).mockResolvedValue({ running: false } as never)

    await startReindex()
    await fetchReindexStatus()

    expect(vi.mocked(post)).toHaveBeenCalledWith('/api/v1/knowledge/reindex')
    expect(vi.mocked(get)).toHaveBeenCalledWith('/api/v1/knowledge/reindex')
  })
})
