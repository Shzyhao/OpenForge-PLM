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
  /** 只在新建 / 编辑 / 上传的响应里、且向量是降级建的（在线模型调用失败或正文超过模型上限）时为 true：这条语义检索可能命不中 */
  embeddingDegraded?: boolean
}

export interface SearchHit {
  itemId: number
  title: string
  summary: string | null
  score: number
}

export function fetchKnowledge(params: { page?: number; pageSize?: number; keyword?: string }): Promise<PageData<KnowledgeItem>> {
  const q = new URLSearchParams()
  if (params.page) q.set('page', String(params.page))
  if (params.pageSize) q.set('pageSize', String(params.pageSize))
  if (params.keyword) q.set('keyword', params.keyword)
  return get<PageData<KnowledgeItem>>(`/api/v1/knowledge/items?${q.toString()}`)
}

export function createKnowledge(body: { title: string; content: string; tags?: string }): Promise<KnowledgeItem> {
  return post<KnowledgeItem>('/api/v1/knowledge/items', body)
}

/** 编辑条目（标题 / 正文 / 标签，整体覆盖：没传的标签清空）。正文变了接口侧重算向量索引 */
export function updateKnowledge(
  id: number,
  body: { title: string; content: string; tags?: string | null },
): Promise<KnowledgeItem> {
  return put<KnowledgeItem>(`/api/v1/knowledge/items/${id}`, body)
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

export function feedbackKnowledge(itemId: number, action: 'CLICK' | 'ADOPT' | 'DISMISS', queryText: string): Promise<void> {
  return post('/api/v1/knowledge/feedback', { itemId, action, queryText })
}
