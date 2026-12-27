import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import {
  Button, Card, Form, Input, List, Modal, Popconfirm, Rate, Space, Tag, Typography, Upload, message,
} from 'antd'
import type { UploadFile } from 'antd'
import { PlusOutlined, ReloadOutlined, SearchOutlined, SyncOutlined, UploadOutlined } from '@ant-design/icons'
import { usePerm } from '../perm/PermContext'
import {
  MAX_UPLOAD_BYTES, UPLOAD_EXTENSIONS, createKnowledge, deleteKnowledge, feedbackKnowledge, fetchKnowledge,
  fetchReindexStatus, searchKnowledge, startReindex, updateKnowledge, uploadKnowledge,
  type KnowledgeItem, type ReindexStatus, type SearchHit,
} from '../api/knowledge'

/** 无管理权限时列表项的写入口：置灰且不响应 */
const MUTED: CSSProperties = { color: '#bbb', pointerEvents: 'none' }

/** 向量是降级建的（接口在响应里带 embeddingDegraded）：说清楚，别让用户以为这条检索得到 */
const DEGRADED_NOTICE = '向量索引是降级建的（模型调用失败），语义检索可能命不中这条'

/** 建索引的结果说明（新建 / 编辑 / 上传的响应里带标记时才说；都正常返回 null，照旧提示成功）：
 *  降级 → 警示；正文超出分片上限（接口按片算向量、片数有上限）→ 警示并说清只覆盖了前多少片；
 *  两样都有就两句都说（此前只说降级、截断那半被吞——2026-12-27 独立审查） */
const indexNoticeOf = (item: KnowledgeItem): string | null => {
  const notices: string[] = []
  if (item.embeddingDegraded) notices.push(DEGRADED_NOTICE)
  if (item.embeddingTruncated) {
    notices.push(`正文较长：语义索引只建了前 ${item.embeddingIndexedChunks} 片（共 ${item.embeddingTotalChunks} 片），后面的内容语义检索可能命不中`)
  }
  return notices.length ? notices.join('；') : null
}

/** 知识库页（M5）：语义搜索（带采纳/无感反馈）+ 条目管理 */
export default function KnowledgePage() {
  const { hasPerm } = usePerm()
  const canManage = hasPerm('knowledge:manage')
  const [items, setItems] = useState<KnowledgeItem[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const creatingRef = useRef(false)   // 防双击双建（审查 P2：五页新建弹窗双击双建实纱）
  const doCreateKnowledge = async () => {
    if (creatingRef.current) return
    creatingRef.current = true
    try {
      // 校验不过时 validateFields 抛的是表单的错误对象（不是 Error）：表单自己标红，这里接住、不弹提示、不发请求
      // （此前只包了 finally、没接——空表单点确定会留下一个未处理的 Promise 拒绝）
      const values = await form.validateFields().catch(() => null)
      if (!values) return
      const created = await createKnowledge(values)
      const notice = created && indexNoticeOf(created)
      if (notice) message.warning(`已入库。${notice}`)
      else message.success('已入库并建立向量索引')
      setCreateOpen(false)
      form.resetFields()
      // 新建的条目排在第 1 页（按 id 倒序）：停在后页时留在原页看不到它
      if (page !== 1) setPage(1)
      else load()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '创建失败')
    } finally {
      creatingRef.current = false
    }
  }

  const [form] = Form.useForm()

  // 编辑 / 上传弹窗（2026-12-26 批：此前知识库页只有新增、没有编辑 / 删除 / 上传入口）
  const [editOpen, setEditOpen] = useState(false)
  const [editing, setEditing] = useState<KnowledgeItem | null>(null)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)   // 防双击双提交（与新建同一个口径）
  const [editForm] = Form.useForm()
  const deletingRef = useRef(new Set<number>())
  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploadFiles, setUploadFiles] = useState<UploadFile[]>([])
  const [uploadTitle, setUploadTitle] = useState('')
  const [uploadTags, setUploadTags] = useState('')
  const [uploading, setUploading] = useState(false)
  const uploadingRef = useRef(false)

  // 重建全部索引（2026-12-27 晚批）：分片前建的整段单向量条目、换过模型维度后清空的条目用；接口异步执行、页面轮询状态
  const REINDEX_POLL_MS = 1000
  const [reindexing, setReindexing] = useState(false)
  const reindexingRef = useRef(false)
  const reindexTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (reindexTimer.current) clearTimeout(reindexTimer.current)
    }
  }, [])

  const finishReindex = (r: ReindexStatus) => {
    if (!aliveRef.current) return
    const notes: string[] = []
    if (r.truncated > 0) notes.push(`${r.truncated} 条正文截断`)
    if (r.degraded > 0) notes.push(`${r.degraded} 条向量降级（模型调用失败，退回词袋）`)
    if (r.failed > 0) notes.push(`${r.failed} 条失败`)
    if (notes.length) message.warning(`索引重建完成：共 ${r.total} 条，重建 ${r.rebuilt} 条（${notes.join('；')}）`)
    else message.success(`索引已重建：共 ${r.total} 条`)
    reindexingRef.current = false
    setReindexing(false)
    refreshHits()
  }

  const pollReindex = () => {
    fetchReindexStatus().then((r) => {
      if (!aliveRef.current) return
      if (r.running) {
        reindexTimer.current = setTimeout(pollReindex, REINDEX_POLL_MS)
      } else {
        finishReindex(r)
      }
    }).catch((e) => {
      if (!aliveRef.current) return
      message.error(e instanceof Error ? e.message : '重建索引失败')
      reindexingRef.current = false
      setReindexing(false)
    })
  }

  const doReindex = async () => {
    if (reindexingRef.current) return
    reindexingRef.current = true
    setReindexing(true)
    try {
      const started = await startReindex()
      if (!aliveRef.current) return
      if (started.running) reindexTimer.current = setTimeout(pollReindex, REINDEX_POLL_MS)
      else finishReindex(started)
    } catch (e) {
      if (!aliveRef.current) return
      message.error(e instanceof Error ? e.message : '重建索引失败')
      reindexingRef.current = false
      setReindexing(false)
    }
  }

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await fetchKnowledge({ page, pageSize: 10 })
      setItems(result.list)
      setTotal(result.total)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [page])

  useEffect(() => { load() }, [load])

  // 检索的令牌：只认最后一次发出的那一次——按钮转圈时输入框里回车仍能再发一次，先发的响应晚到不能盖掉后发的结果
  const searchSeq = useRef(0)
  const search = async () => {
    const q = query.trim()
    if (!q) return
    const seq = ++searchSeq.current
    setSearching(true)
    try {
      const rows = await searchKnowledge(q)
      if (seq === searchSeq.current) setHits(rows)
    } catch (e) {
      if (seq === searchSeq.current) message.error(e instanceof Error ? e.message : '搜索失败')
    } finally {
      if (seq === searchSeq.current) setSearching(false)
    }
  }

  // 反馈不幂等（「有帮助」每次 +1 引用）：在途时再点不重复提交
  const feedbackingRef = useRef(new Set<number>())
  const feedback = async (hit: SearchHit, action: 'ADOPT' | 'DISMISS') => {
    if (feedbackingRef.current.has(hit.itemId)) return
    feedbackingRef.current.add(hit.itemId)
    try {
      await feedbackKnowledge(hit.itemId, action, query)
      message.success(action === 'ADOPT' ? '已反馈：这条知识有帮助' : '已反馈：将继续优化排序')
      load()   // 引用数与星级取自条目：反馈之后重拉列表，它们跟着变（此前停在旧值，要点刷新才变）
    } catch { /* 静默 */ } finally {
      feedbackingRef.current.delete(hit.itemId)
    }
  }

  // ===== 编辑 / 删除 / 上传 =====

  /** 写操作成功之后：结果区显示着的话重跑一次检索——否则结果里还是改之前的标题与摘要，已删的条目也还列着 */
  const refreshHits = () => {
    if (hits !== null && query.trim()) void search()
  }

  const openEdit = (item: KnowledgeItem) => {
    setEditing(item)
    // 表单显式回填这一条的值（清掉上一次的校验痕迹）：表单仓库跨弹窗留存，initialValues 只在表单第一次挂载时生效——
    // 只靠它的话，关掉甲再打开乙，标题是乙的、字段带出的还是甲的，一保存就把甲的内容写进乙
    editForm.resetFields()
    editForm.setFieldsValue({ title: item.title, content: item.content, tags: item.tags ?? undefined })
    setEditOpen(true)
  }

  const doSave = async () => {
    if (!editing || savingRef.current) return
    // 在途标记先于校验占上：校验是异步的，这期间连点的第二下不能漏过去（与新建同一口径）
    savingRef.current = true
    setSaving(true)
    try {
      const values: { title: string; content: string; tags?: string } = await editForm.validateFields()
      const saved = await updateKnowledge(editing.id, { title: values.title.trim(), content: values.content, tags: values.tags?.trim() || null })
      const savedNotice = saved && indexNoticeOf(saved)
      if (savedNotice) message.warning(`已更新。${savedNotice}`)
      else message.success('已更新，向量索引已重建')
      setEditOpen(false)
      load()
      refreshHits()
    } catch (e) {
      // 校验不过时 validateFields 抛的是表单的错误对象（不是 Error）：表单自己标红，这里不弹提示
      if (e instanceof Error) message.error(e.message)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  /** 删掉之后的重拉：删的是本页最后一条且不在第 1 页 → 退回上一页（否则停在一个空页上） */
  const reloadAfterRemove = (): Promise<void> => {
    if (page !== 1 && items.length <= 1) {
      setPage(page - 1)
      return Promise.resolve()
    }
    return load()
  }

  const remove = async (item: KnowledgeItem) => {
    if (deletingRef.current.has(item.id)) return
    deletingRef.current.add(item.id)
    try {
      await deleteKnowledge(item.id)
      message.success(`已删除：${item.title}（可在回收站恢复）`)
      // 等重拉回来再解在途标记：这中间再点同一条的删除，不会多发一次请求、弹「知识条目不存在」（与项目页同一口径）
      await reloadAfterRemove()
      refreshHits()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '删除失败')
    } finally {
      deletingRef.current.delete(item.id)
    }
  }

  const openUpload = () => {
    setUploadFiles([]); setUploadTitle(''); setUploadTags('')
    setUploadOpen(true)
  }

  /** 选中的文件名去掉扩展名（标题留空时提示「将取什么」） */
  const uploadBaseName = (uploadFiles[0]?.name ?? '').replace(/\.[^.]+$/, '')

  const doUpload = async () => {
    if (uploadingRef.current) return
    const file = uploadFiles[0]?.originFileObj as File | undefined
    if (!file) {
      message.error('请先选择文件')
      return
    }
    // 入口先按接口同一口径拦一道（省一次上传）；接口侧还会再验
    const name = file.name.trim()
    const dot = name.lastIndexOf('.')
    const ext = dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
    if (file.size === 0) {
      message.error('上传文件为空')
      return
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      message.error(`文件超过上限 ${MAX_UPLOAD_BYTES / 1024} KB`)
      return
    }
    if (!UPLOAD_EXTENSIONS.includes(ext)) {
      message.error(`只支持文本文件（${UPLOAD_EXTENSIONS.join(' / ')}），收到：${ext || '无扩展名'}`)
      return
    }
    uploadingRef.current = true
    setUploading(true)
    try {
      const created = await uploadKnowledge(file, uploadTitle.trim() || undefined, uploadTags.trim() || undefined)
      const notice = created && indexNoticeOf(created)
      if (notice) message.warning(`已上传：${created.title}。${notice}`)
      else message.success(`已上传并建立向量索引：${created.title}`)
      setUploadOpen(false)
      // 新条目排在第 1 页（按 id 倒序）：停在后页时留在原页看不到它
      if (page !== 1) setPage(1)
      else load()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '上传失败')
    } finally {
      uploadingRef.current = false
      setUploading(false)
    }
  }

  return (
    <Card
      title={<Typography.Text strong>知识库</Typography.Text>}
      extra={
        <Space>
          <Button icon={<ReloadOutlined />} onClick={() => { setHits(null); load() }} />
          <Popconfirm title="重建全部索引？" description="会为当前租户的全部知识条目重新计算向量索引；条目较多或模型较慢时会花一些时间。"
            okText="重建" cancelText="取消" onConfirm={doReindex} disabled={!canManage}>
            <Button icon={<SyncOutlined />} disabled={!canManage || reindexing}
              loading={reindexing ? { delay: 300 } : false}>重建索引</Button>
          </Popconfirm>
          <Button icon={<UploadOutlined />} disabled={!canManage} onClick={openUpload}>上传文本</Button>
          <Button type="primary" icon={<PlusOutlined />} disabled={!canManage} onClick={() => setCreateOpen(true)}>新增知识</Button>
        </Space>
      }
    >
      <Space.Compact style={{ width: '100%', marginBottom: 16 }}>
        <Input
          placeholder="语义搜索：如「高温密封件怎么选型」" value={query} allowClear
          onChange={(e) => setQuery(e.target.value)} onPressEnter={search}
        />
        <Button type="primary" icon={<SearchOutlined />} loading={searching} onClick={search}>搜索</Button>
      </Space.Compact>

      {hits !== null && (
        <>
          <Typography.Title level={5}>语义检索结果</Typography.Title>
          <List<SearchHit>
            dataSource={hits} rowKey="itemId" size="small" style={{ marginBottom: 24 }}
            locale={{ emptyText: '未命中知识（反馈将驱动知识盲区检测）' }}
            renderItem={(hit) => (
              <List.Item
                actions={[
                  <a key="adopt" onClick={() => feedback(hit, 'ADOPT')}>有帮助</a>,
                  <a key="dismiss" onClick={() => feedback(hit, 'DISMISS')}>无帮助</a>,
                ]}
              >
                <List.Item.Meta
                  title={<Space>{hit.title}<Tag color="orange">{(hit.score * 100).toFixed(0)}%</Tag></Space>}
                  description={hit.summary}
                />
              </List.Item>
            )}
          />
          <Typography.Title level={5}>全部条目</Typography.Title>
        </>
      )}

      <List<KnowledgeItem>
        loading={loading} dataSource={items} rowKey="id"
        pagination={{ current: page, total, pageSize: 10, onChange: setPage, size: 'small', showTotal: (t) => `共 ${t} 条` }}
        renderItem={(item) => (
          <List.Item
            actions={[
              // 无权限时置灰，处理器里也判一次
              <a key="edit" style={canManage ? undefined : MUTED}
                onClick={() => { if (canManage) openEdit(item) }}>编辑</a>,
              <Popconfirm key="del" title="删除该条知识？" description="移入回收站，可在回收站恢复。"
                okText="删除" cancelText="取消" okButtonProps={{ danger: true }}
                onConfirm={() => remove(item)} disabled={!canManage}>
                <Typography.Link type={canManage ? 'danger' : undefined}
                  style={canManage ? undefined : { ...MUTED }}>删除</Typography.Link>
              </Popconfirm>,
            ]}
          >
            <List.Item.Meta
              title={<Space>{item.title}
                <Tag>{item.sourceType}</Tag>
                <Rate disabled value={item.qualityScore / 20} style={{ fontSize: 12 }} />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>引用 {item.usageCount} 次</Typography.Text>
              </Space>}
              description={item.summary ?? item.content.slice(0, 100)}
            />
          </List.Item>
        )}
      />

      <Modal
        title="新增知识条目" open={createOpen} destroyOnClose
        onOk={doCreateKnowledge}
        onCancel={() => setCreateOpen(false)}
      >
        <Form form={form} layout="vertical">
          <Form.Item name="title" label="标题"
            rules={[{ required: true, message: '请输入标题' }, { max: 255, message: '标题不超过 255 个字符' }]}>
            <Input maxLength={255} placeholder="如：密封件选型规范" />
          </Form.Item>
          <Form.Item name="content" label="内容" rules={[{ required: true, message: '请输入内容' }]}>
            <Input.TextArea rows={6} placeholder="知识正文（入库后自动生成摘要与向量索引）" />
          </Form.Item>
          <Form.Item name="tags" label="标签">
            <Input placeholder="逗号分隔，如：密封,选型" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={editing ? `编辑知识条目 #${editing.id}` : '编辑知识条目'} open={editOpen} destroyOnHidden
        onOk={doSave}
        onCancel={() => setEditOpen(false)}
        okText="保存" cancelText="取消"
        // 在途时确定键禁点挡重复提交；转圈延迟出（快操作立即出现又消失的加载图标会卡在离场态）
        okButtonProps={{ disabled: saving, loading: saving ? { delay: 300 } : false }}
        cancelButtonProps={{ disabled: saving }}
        closable={!saving} keyboard={!saving} maskClosable={!saving}
      >
        <Form form={editForm} layout="vertical"
          initialValues={editing ? { title: editing.title, content: editing.content, tags: editing.tags ?? undefined } : undefined}>
          <Form.Item name="title" label="标题"
            rules={[{ required: true, whitespace: true, message: '请输入标题' }, { max: 255, message: '标题不超过 255 个字符' }]}>
            <Input maxLength={255} />
          </Form.Item>
          <Form.Item name="content" label="内容" rules={[{ required: true, whitespace: true, message: '请输入内容' }]}>
            <Input.TextArea rows={8} placeholder="知识正文（保存后自动重算摘要与向量索引）" />
          </Form.Item>
          <Form.Item name="tags" label="标签">
            <Input placeholder="逗号分隔，如：密封,选型（留空即清空标签）" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="上传文本文件" open={uploadOpen} destroyOnHidden
        onOk={doUpload}
        onCancel={() => setUploadOpen(false)}
        okText="上传" cancelText="取消"
        okButtonProps={{ disabled: uploading, loading: uploading ? { delay: 300 } : false }}
        cancelButtonProps={{ disabled: uploading }}
        closable={!uploading} keyboard={!uploading} maskClosable={!uploading}
      >
        <Form layout="vertical">
          <Form.Item label="文件" required>
            {/* beforeUpload 返回 false：只把文件收进列表，等点「上传」才经 uploadKnowledge 发出 */}
            <Upload maxCount={1} accept={UPLOAD_EXTENSIONS.map((e) => `.${e}`).join(',')} beforeUpload={() => false}
              fileList={uploadFiles} onChange={({ fileList }) => setUploadFiles(fileList.slice(-1))}
              onRemove={() => { setUploadFiles([]); return true }}>
              <Button icon={<UploadOutlined />}>选择文件</Button>
            </Upload>
            <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
              UTF-8 文本：{UPLOAD_EXTENSIONS.join(' / ')}，单个不超过 {MAX_UPLOAD_BYTES / 1024} KB；
              PDF / Word 等二进制文档请先转成文本。正文就是文件内容。
            </Typography.Text>
          </Form.Item>
          <Form.Item label="标题">
            <Input value={uploadTitle} maxLength={255} onChange={(e) => setUploadTitle(e.target.value)}
              placeholder={uploadBaseName ? `留空则用「${uploadBaseName}」` : '留空则取文件名（去掉扩展名）'} />
          </Form.Item>
          <Form.Item label="标签">
            <Input value={uploadTags} onChange={(e) => setUploadTags(e.target.value)} placeholder="逗号分隔，如：装配,扭矩" />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  )
}
