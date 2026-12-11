# OpenForge 内部 AI 架构图集

> 实现现状图（非设计蓝图）：按当前代码梳理的三张示意图——请求主链如何穿过五层、五道卡控闸各守哪段通路、五条运转流程如何配合 ｜ 更新：2026-12-11
> 代码基线：`dev` @ `bbe0f6b` ｜ 上游设计：[《OpenForge-架构文档》](OpenForge-架构文档.md) 5.8、[《OpenForge-多智能体与LoopEngineering》](OpenForge-多智能体与LoopEngineering.md)、[《OpenForge-B2事件总线设计》](OpenForge-B2事件总线设计.md)、[《OpenForge-F2动态对象运行时设计》](OpenForge-F2动态对象运行时设计.md) §5

---

## 1. 三张图与读图约定

| 图 | 回答的问题 | 文件（`docs/diagrams/`） |
|----|-----------|------------------------|
| 图 1 | 一次 AI 对话请求自上而下穿过哪几层，每层里有什么 | `ai-layers-01` |
| 图 2 | 五道闸各守哪段通路、校验什么、不通过时怎么表现 | `ai-gates-02` |
| 图 3 | 主链之外，配置、发布、事件、反馈、降级五条流程如何运转 | `ai-flows-03` |

每张图三个文件：`.png`（位图，2 倍图）、`.svg`（矢量）、`.json`（图源，更新方法见 §6）。

**节点颜色**

| 颜色 | 含义 | 对应节点 |
|------|------|---------|
| 红色边框 | 卡控闸：由确定性代码执行，模型不参与判定 | 三张图里所有的"闸"节点 |
| 灰色 | 未接线，或回路尚未闭合 | 图 1"SQL 只读执行器"、图 3"检索排序" |
| 橙色 | 尽力而为：失败只跳过，不阻断主流程 | 图 3"知识库结构同步""AI 网关表登记" |

其余颜色只用于分组区分，没有额外含义。

**连线线型**

| 线型 | 含义 |
|------|------|
| 紫色实线 | 同步流转 |
| 蓝色虚线 | 异步或轮询 |
| 红色虚线 | 降级 |
| 橙色实线 | 模型外呼 / 产出（仅图 1） |

图例里的示例线一律画成实线，哪种线是虚线以图例文字为准。

---

## 2. 图 1：五层解剖与请求主链

![图 1 五层解剖与请求主链](diagrams/ai-layers-01.png)

五条色带自上而下：

| 层 | 图上节点 | 要点 |
|----|---------|------|
| 交互层 | AI 助手抽屉 | 前端唯一的 AI 入口，只有对话 |
| 网关层 | 边缘网关 :8080、动态路由、AI 网关 :8001 | 两级网关：Java 边缘网关负责认证与路由，Python AI 网关负责端点分发 |
| 卡控层 | 身份闸、语句闸、资源闸 | 请求路径上的确定性闸门；信任闸画在模型供给层的配置通路上 |
| 执行层 | LLM 外呼执行器、SQL 只读执行器（灰）、规则抽取执行器、Embedding 执行器 | 没有命令执行面，模型不能执行任意动作 |
| 模型供给层 | AI 供应商配置、信任闸、降级链快照、外部 LLM 供应商 | 库配置优先，环境变量兜底，两者都没有则进入离线模式 |

**主链**：AI 助手抽屉 → 边缘网关 → 身份闸 → 动态路由 → AI 网关 → 资源闸 → LLM 外呼执行器 → 外部 LLM 供应商。

**旁支**

- AI 网关 → 语句闸 → SQL 只读执行器：`data/query` 收到的 SQL，不论是直接提交还是由自然语言生成。
- LLM 外呼执行器 → 规则抽取执行器：文档解析在模型不可用时回退到规则抽取。
- AI 供应商配置 → 信任闸 → 降级链快照 → LLM 外呼执行器：供应商链的来路，每 30 秒轮询刷新。
- Embedding 执行器：knowledge 服务自有的通道，不经过 AI 网关。

**读法要点**

- 红色闸门并不在同一层。身份闸在边缘网关里且先于路由执行，资源闸在 AI 网关进程内，信任闸在服务间通路上。一道闸画在哪一层，取决于它守的是哪段通路。
- AI 网关是独立的 Python 进程，靠注册中心接入：它每 45 秒向 auth 报一次心跳，边缘网关每 30 秒拉取路由表，心跳超时的模块路由会被摘除。
- LLM 外呼执行器按降级链逐家尝试，上游报错（5xx、429 等）、超时或响应体异常就切下一家，全部失败才降级。

**图上的两处取舍**

- "AI 网关 → 语句闸"这条边把"模型生成 SQL"折叠进了标签。自然语言查询时，生成发生在校验之前，调用的是同一个 LLM 外呼执行器。
- 权限闸不在此图：它只出现在管理面通路上，见图 2。

---

## 3. 图 2：卡控层五道闸各守一段通路

![图 2 卡控层五道闸各守一段通路](diagrams/ai-gates-02.png)

每条泳道是一道闸，从左到右：谁来触发 → 闸在哪 → 逐项校验 → 放行去哪。不通过的表现写在泳道标题里。

| 闸 | 宿主 | 触发来源 | 校验内容 | 放行去向 | 不通过 |
|----|------|---------|---------|---------|--------|
| ① 身份闸 | 边缘网关 `AuthGlobalFilter` | 所有非白名单请求 | Bearer 令牌 → JWT 验签 → 账号可用性（停用用户 / 停用租户 / 改密后的旧令牌） | 剥信任头后重新注入，转发动态路由 | 401；账号校验服务不可达时 503，前端保留会话 |
| ② 权限闸 | `PermissionInterceptor` | AI 供应商管理的 5 个端点（增、列表、改、删、连通测试） | 持有 `ai:manage` 权限点；`SUPER` 类型账号免检 | connector 执行供应商增删改查与连通测试 | 403；缺信任头或账号停用 401 |
| ③ 语句闸 | AI 网关 `sql_gateway.py` | `data/query` 与 `sql/validate` 收到的每条 SQL | 10 道判定，见下 | 返回规范化 SQL；执行层未接线 | 直接提交的 SQL 不通过 → 403；自然语言路径失败（模型离线、生成失败或生成的 SQL 未过闸）→ 400；`sql/validate` 返回 `allowed=false` 与原因 |
| ④ 信任闸 | 各服务的内部端点 | 服务间直连调用 | `X-Internal-Token` 与配置一致 | 供应商链拉取、动态表登记、权限点创建等内部接口 | 401「内部接口令牌无效」 |
| ⑤ 资源闸 | 进程内（AI 网关、httpx、边缘网关、connector 出站客户端） | LLM 调用与供应商连通测试 | 并发信号量（默认 8，仅对话与文档解析）→ 请求级超时（单家默认 60 秒，网关全局 130 秒）→ 出站防护（连通测试时校验供应商地址） | 占用并发名额后外呼 | 不设拒绝码：排队、超时或拒绝建连 |

**语句闸的 10 道判定**（`validate_sql`，任一不过即拒）

1. 能被 sqlglot 按 PostgreSQL 方言解析
2. 只允许单条语句
3. 顶层必须是 SELECT 或 UNION
4. 全树遍历拒绝写操作，含 CTE、子查询、UNION 分支里的 INSERT / UPDATE / DELETE / MERGE / CREATE / DROP / ALTER 等
5. 拒绝 FOR UPDATE / FOR SHARE 锁定读
6. 拒绝 SELECT INTO
7. 拒绝带模式名的表
8. 表必须在白名单内：默认 6 张核心表，动态对象发布时登记新表
9. 拒绝危险函数：`pg_sleep`、`dblink`、文件读写、advisory lock 等
10. 强制 LIMIT：缺失、非字面量、非正数或超出上限时改写为上限（默认 200）

外部请求无法伪造内部调用：边缘网关在入口处就剥除了 `X-Internal-Token`，内部端点不经边缘网关路由，只能直连服务访问。

---

## 4. 图 3：流程层五条流程与自治时钟

![图 3 流程层五条流程与自治时钟](diagrams/ai-flows-03.png)

**F1 模型配置流**（配置面，30 秒轮询）

管理员配置 → 权限闸 → `ai_provider` 表（密钥 AES-GCM 加密落库，按优先级排序）→ 信任闸 → 降级链快照 → 按链逐家调用。

- 快照每 30 秒轮询一次，拉取失败保持上次结果，库中链为空时回落到环境变量。
- 修改供应商地址必须同时重新输入 API Key，已存密钥不能导向新的主机。

**F2 发布流水线**（同步）

事务内主线：对象建模发布 → 校验与引用闭合检查 → 建表改表 → 写版本快照 → 创建权限点 ×4 → 注册扩展模块 → 置为已发布。

- 两种失败语义：权限点创建、扩展模块注册失败会抛异常，事务回滚；知识库结构同步与 AI 网关表登记挂在事务提交之后执行，异常只记日志。图上这两个步骤按代码书写顺序排在权限点之后。
- 建表改表只生成 `dyn_` 前缀的幂等语句（`CREATE TABLE IF NOT EXISTS`、`ADD COLUMN IF NOT EXISTS`、`CREATE INDEX IF NOT EXISTS`），执行前再过一次 DDL 安全门，不匹配即拒绝。
- 知识库结构同步走事件优先：事件总线开启时发 `schema.migrated` 交给 knowledge 消费者；关闭或发送失败时回退到同步 HTTP。

**F3 事件沉淀流**（异步，默认关闭）

业务事务内写 `sys_event_outbox` → 提交后异步发往 RocketMQ → knowledge 消费者 → 生成知识条目 → 向量化入库。

- 两个主题：`openforge-meta` 上的 `schema.migrated` 生成 SCHEMA 条目，`openforge-object` 上的 `object.record.created` / `object.record.updated` 生成 RECORD 摘要条目。
- outbox 与业务数据同事务落库，发送失败由中继补发，消除"业务已提交但事件丢失"的窗口。
- 消费侧用 `sys_event_consumed` 幂等去重，语义为至少一次投递；消费失败重试 3 次后进死信 `%DLQ%openforge-knowledge`。

**F4 反馈进化流**（用户驱动）

语义检索 → 用户反馈 → 分数落库。反馈动作与分值：ADOPT +2、CLICK +1、DISMISS −5，RATE 只留痕不改分；分数在 SQL 级夹取到 0–100，`usage_count` 仅正反馈时加一。

图中"分数落库"与"检索排序"之间没有箭头：检索排序只按向量余弦相似度，不读质量分，这条回路目前没有闭合。

**F5 降级流**（内嵌在各端点里的同步分支）

未配置模型或全部供应商不可用时，按端点分流：

| 端点 | 降级去向 |
|------|---------|
| 对话 | 返回离线回复，`mode=offline` |
| 文档解析 | 规则抽取兜底 |
| 自然语言转 SQL | 明确拒绝 |
| SQL 校验 | 不受影响，纯函数不依赖模型 |

**时钟网**（各层自治节奏，互不阻塞）

| 任务 | 节奏 | 位置 |
|------|------|------|
| AI 网关心跳注册 | 每 45 秒 | `ai/gateway/main.py` |
| 边缘网关拉取路由表 | 每 30 秒 | `ModuleRouteRefresher` |
| 拉取供应商降级链 | 每 30 秒 | `ai/gateway/provider_chain.py` |
| outbox 补发中继 | 每 60 秒，单轮 10 条，重试 32 次封顶 | `EventOutboxRelay` |
| 事件双表保留清理 | 每日 03:50，保留 30 天 | `EventRetentionJob` |
| 向量孤儿清扫 | 每周日 04:30 | `VectorOrphanSweepJob` |

---

## 5. 实现现状备注

以下是图上刻意标出、容易与设计蓝图混淆的几处现状。

1. **执行层未接线**。`data/query` 通过校验后恒返回 `executed: false`。文档解析、SQL 校验、数据查询三个端点都没有前端入口，前端只接了对话端点。
2. **没有多智能体编排**。设计文档里的 Router / Planner / Verifier 分工、修正循环与 loop_trace 均未实现。校验不通过时直接返回原因，不会带着修正信号重新生成。
3. **反馈回路未闭合**。`quality_score` 与 `usage_count` 只在反馈时更新；`KnowledgeService.search` 只按向量余弦相似度排序，不读质量分。
4. **事件总线默认关闭**。`openforge.event.enabled` 默认 `false`。关闭时发布流水线回退到同步 HTTP，F3 不运行。
5. **文档解析的降级标记不完整**。`parse_document` 只在"未配置模型"时把 `degraded` 置为 true；已配置但调用失败、回退到规则抽取时，仍返回 `degraded: false`。

---

## 6. 如何更新这些图

1. 改图源：编辑 `docs/diagrams/<名称>.json`，节点、连线、文字都在里面。同目录的 `system-architecture-01`（系统架构总览，用在 README 里）不属于本图集，更新方法相同。
2. 重新渲染：用 [fireworks-tech-graph](https://github.com/yizhiyanhua-ai/fireworks-tech-graph)（v1.2.0，Style 1 Flat Icon）依次执行 `validate`、`render`、`check`，三项都通过再取用 SVG。
3. 导出 PNG：用浏览器无头模式按 200% 缩放对 SVG 截图，覆盖同名 `.png`。
4. 自检：没有文字落在节点框外，没有文字被截断或缩小，连线线型与图例一致。
5. 三张图的线型与颜色约定保持一致，改动其中一张时同步检查另外两张。
6. 改动了网关、AI 网关、连接器或知识库的行为后，核对对应小节与 §5 是否仍然成立。

---

## 7. 代码索引

| 组件 | 位置 |
|------|------|
| 前端入口与对话调用 | `frontend/src/components/AiAssistant.tsx`、`frontend/src/api/client.ts`（`aiChat`） |
| 边缘网关认证、动态路由 | `backend/openforge-gateway/src/main/java/com/openforge/gateway/security/AuthGlobalFilter.java`、`…/gateway/modules/ModuleRouteRefresher.java` |
| 权限拦截 | `backend/openforge-security/src/main/java/com/openforge/security/PermissionInterceptor.java` |
| AI 网关端点、并发信号量、内部令牌、心跳 | `ai/gateway/main.py` |
| 语句闸 | `ai/gateway/sql_gateway.py` |
| 自然语言转 SQL | `ai/gateway/nl2sql.py` |
| LLM 外呼与降级链调用 | `ai/gateway/llm.py` |
| 供应商链快照 | `ai/gateway/provider_chain.py` |
| 文档解析 | `ai/gateway/doc_parse.py` |
| 供应商配置与连通测试 | `backend/openforge-connector/src/main/java/com/openforge/connector/service/AiProviderService.java`、`…/connector/controller/AiProviderController.java`、`…/connector/controller/AiProviderInternalController.java` |
| 发布流水线 | `backend/openforge-metadata/src/main/java/com/openforge/metadata/service/MetaPublishService.java`、`…/metadata/client/PublishPipelineClients.java` |
| 记录事件 | `backend/openforge-metadata/src/main/java/com/openforge/metadata/service/DynamicRecordService.java` |
| 事件发布、补发、消费骨架 | `backend/openforge-common/src/main/java/com/openforge/common/event/`（`EventPublisher`、`EventOutboxRelay`、`AbstractEventConsumer`） |
| 知识消费、检索、反馈 | `backend/openforge-knowledge/src/main/java/com/openforge/knowledge/event/KnowledgeEventConsumer.java`、`…/knowledge/service/KnowledgeService.java` |
| 向量库 | `backend/openforge-knowledge/src/main/java/com/openforge/knowledge/service/`（`VectorStore`、`PgVectorVectorStore`、`InMemoryVectorStore`、`EmbeddingClient`） |
| 定时清理 | `backend/openforge-auth/src/main/java/com/openforge/auth/service/EventRetentionJob.java`、`backend/openforge-knowledge/src/main/java/com/openforge/knowledge/job/VectorOrphanSweepJob.java` |
