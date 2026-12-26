import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Card, Form, Input, List, Modal, Rate, Space, Tag, Typography, message } from 'antd'
import { PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { usePerm } from '../perm/PermContext'
import {
  createKnowledge, feedbackKnowledge, fetchKnowledge, searchKnowledge,
  type KnowledgeItem, type SearchHit,
} from '../api/knowledge'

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
const values = await form.validateFields()
try {
  await createKnowledge(values)
  message.success('已入库并建立向量索引')
  setCreateOpen(false)
  form.resetFields()
  // 新建的条目排在第 1 页（按 id 倒序）：停在后页时留在原页看不到它
  if (page !== 1) setPage(1)
  else load()
} catch (e) {
  message.error(e instanceof Error ? e.message : '创建失败')
}
    } finally {
      creatingRef.current = false
    }
  }

  const [form] = Form.useForm()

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

  return (
    <Card
      title={<Typography.Text strong>知识库</Typography.Text>}
      extra={
        <Space>
          <Button icon={<ReloadOutlined />} onClick={() => { setHits(null); load() }} />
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
          <List.Item>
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
          <Form.Item name="title" label="标题" rules={[{ required: true, message: '请输入标题' }]}>
            <Input placeholder="如：密封件选型规范" />
          </Form.Item>
          <Form.Item name="content" label="内容" rules={[{ required: true, message: '请输入内容' }]}>
            <Input.TextArea rows={6} placeholder="知识正文（入库后自动生成摘要与向量索引）" />
          </Form.Item>
          <Form.Item name="tags" label="标签">
            <Input placeholder="逗号分隔，如：密封,选型" />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  )
}
