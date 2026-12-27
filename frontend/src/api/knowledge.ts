import { del, get, post, put, upload } from './client'
import type { PageData } from './material'

export interface KnowledgeItem {
  id: number
  title: string
  content: string
  summary: string | null
  sourceType: string
  /** 来源明细：上传的条目是文件名（MANUAL 的为空） */
  sourceRef?: string | null
  tags: string | null
  qualityScore: number
  usageCount: number
  createdAt: string
  /** 只在新建 / 编辑 / 上传的响应里、且向量是降级建的（在线模型调用失败、退回词袋）时为 true：这条语义检索可能命不中 */
  embeddingDegraded?: boolean
  /** 只在新建 / 编辑 / 上传的响应里、且正文超出分片上限（后面的部分没进语义索引）时为 true：同时带建了索引的片数与本来该有的片数 */
  embeddingTruncated?: boolean
  embeddingIndexedChunks?: number
  embeddingTotalChunks?: number
}

export interface SearchHit {
  itemId: number
  title: string
  summary: string | null
  score: number
}

/** 重建索引的状态 / 结果（异步执行；页面轮询直到 running=false）。
 *  total 开始时读到的条目数；processed 已处理条数；rebuilt 成功；degraded / truncated 其中降级 / 截断的；failed 失败 / 被并发改掉的。 */
export interface ReindexStatus {
  running: boolean
  total: number
  processed: number
  rebuilt: number
  degraded: number
  truncated: number
  failed: number
}

export function fetchKnowledge(params: { page?: number; pageSize?: number; keyword?: string }): Promise<PageData<KnowledgeItem>> {
  const q = new URLSearchParams()
  if (params.page) q.set('page', String(params.page))
  if (params.pageSize) q.set('pageSize', String(params.pageSize))
  if (params.keyword) q.set('keyword', params.keyword)
  return get<PageData<KnowledgeItem>>(`/api/v1/knowledge/items?${q.toString()}`)
}

/** 建索引的超时：长正文按片调模型（最多 32 片；接口侧另有调模型的总时间预算），与上传同一个口径。
 *  写类请求缺省 30 秒——在线模型下二十来片就超了：页面报失败、服务端照样落库，重试会建出重复条目、编辑则是「报了失败
 *  实际已成功」（2026-12-27 独立审查）。网关的响应超时是 130 秒，120 秒在它以内 */
export const INDEX_TIMEOUT_MS = 120_000

export function createKnowledge(body: { title: string; content: string; tags?: string }): Promise<KnowledgeItem> {
  return post<KnowledgeItem>('/api/v1/knowledge/items', body, { timeoutMs: INDEX_TIMEOUT_MS })
}

/** 编辑条目（标题 / 正文 / 标签，整体覆盖：没传的标签清空）。正文变了接口侧重算向量索引 */
export function updateKnowledge(
  id: number,
  body: { title: string; content: string; tags?: string | null },
): Promise<KnowledgeItem> {
  return put<KnowledgeItem>(`/api/v1/knowledge/items/${id}`, body, { timeoutMs: INDEX_TIMEOUT_MS })
}

/** 删除条目：软删进回收站（可在回收站恢复；彻底删除在回收站里做） */
export function deleteKnowledge(id: number): Promise<void> {
  return del<void>(`/api/v1/knowledge/${id}`)
}

/** 上传支持的扩展名与单文件上限：与接口侧同一口径（页面入口先拦一道，接口侧还会再验） */
export const UPLOAD_EXTENSIONS = ['txt', 'md', 'markdown', 'csv', 'json', 'log']
export const MAX_UPLOAD_BYTES = 1024 * 1024

/** 上传文本文件建条目（multipart）：正文就是文件内容，标题留空取文件名（去掉扩展名） */
export async function uploadKnowledge(file: File, title?: string, tags?: string): Promise<KnowledgeItem> {
  const form = new FormData()
  form.append('file', file)
  if (title) form.append('title', title)
  if (tags) form.append('tags', tags)
  return upload<KnowledgeItem>('/api/v1/knowledge/items/upload', form)
}

export function searchKnowledge(q: string, topK = 5): Promise<SearchHit[]> {
  return get<SearchHit[]>(`/api/v1/knowledge/search?q=${encodeURIComponent(q)}&topK=${topK}`)
}

/** 开始重建当前租户全部知识条目的语义索引（2026-12-27 晚批，异步）：分片前建的整段单向量条目 / 换过模型维度后清空的条目用。
 *  立即返回 running=true 的初始状态；进度 / 结果用 fetchReindexStatus 轮询（POST 很快返回，不需要建索引那样的 120 秒超时） */
export function startReindex(): Promise<ReindexStatus> {
  return post<ReindexStatus>('/api/v1/knowledge/reindex')
}

/** 查重建索引的状态 / 结果（页面轮询，直到 running=false）。 */
export function fetchReindexStatus(): Promise<ReindexStatus> {
  return get<ReindexStatus>('/api/v1/knowledge/reindex')
}

export function feedbackKnowledge(itemId: number, action: 'CLICK' | 'ADOPT' | 'DISMISS', queryText: string): Promise<void> {
  return post('/api/v1/knowledge/feedback', { itemId, action, queryText })
}
