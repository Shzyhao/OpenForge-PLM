<div align="center">

# 🔨 OpenForge PLM

**Open source PLM, forged with AI.**

**开源 · AI 原生 · 产品全生命周期管理平台**

`Open` 开源开放 ｜ `Forge` 锻造熔炉 ｜ `PLM` 产品全生命周期管理

[![Status](https://img.shields.io/badge/release-v1.48.0-blue)]()
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)]()
[![Backend](https://img.shields.io/badge/Java%2021-Spring%20Boot%203.3-orange)]()
[![Frontend](https://img.shields.io/badge/React%2018-TypeScript-61dafb)]()
[![AI](https://img.shields.io/badge/AI-FastAPI%20·%20GLM%2FQwen%2FvLLM-8b5cf6)]()
[![CI](https://github.com/Shzyhao/OpenForge-PLM/actions/workflows/ci.yml/badge.svg)]()

**中文** — 面向现代制造业的开源产品全生命周期管理系统。AI 不是外挂，而是平台基础设施：自然语言直接查询与操作业务数据、随业务使用持续进化的自适应知识库、业务人员可自行搭建的流程与表单。核心域用专业代码保证深度与性能，长尾需求用低代码配置实现天级交付。

**English** — An open-source, AI-native PLM platform for modern manufacturing: built-in AI agents operating your data via natural language, a self-adaptive knowledge base, and a low-code engine for objects, forms and workflows — all forged in one open platform.

**⭐ 如果这个项目对你有价值，欢迎 Star 关注进展**

</div>

---

## 🖥️ 界面一览

真实环境截图（本地 dev 栈，中文界面开箱即用）：

| 工作台（业务总览仪表盘） | 物料主数据（分类树 + 列表） |
|:---:|:---:|
| ![工作台](docs/screenshots/02-dashboard.png) | ![物料](docs/screenshots/03-material.png) |

| 图纸管理（文件 + PDF 内嵌预览 + 物料关联） | 可视化流程设计器（自研 SVG 画布，零依赖） |
|:---:|:---:|
| ![图纸](docs/screenshots/05-drawing.png) | ![流程设计器](docs/screenshots/06-workflow-designer.png) |

| 集成编排链画布（多步骤 + 条件分支） | 品牌化登录页（暗色模式支持） |
|:---:|:---:|
| ![编排链](docs/screenshots/07-integration-chain.png) | ![登录](docs/screenshots/01-login.png) |

<details>
<summary>📚 更多界面（BOM / 知识库 / AI 助手）</summary>

| BOM 多视图管理 | 知识库（混合语义搜索） | AI 助手（对话式操作） |
|:---:|:---:|:---:|
| ![BOM](docs/screenshots/04-bom.png) | ![知识库](docs/screenshots/08-knowledge.png) | ![AI 助手](docs/screenshots/09-ai-assistant.png) |

</details>

---

## ✨ 核心特性

| | 特性 | 说明 |
|---|------|------|
| 🔧 | **通用 PLM 内核** | 物料与多视图 BOM（EBOM/PBOM/MBOM、替代组、where-used 反查）、图纸管理（版本/审签/物料关联/预览）、文档版本与检入检出、三级变更管理（ECR→ECO→ECN）、项目管理 |
| 🤖 | **内置 AI（非外挂）** | AI 中台统一接入多模型（GLM/Qwen/私有化 vLLM）：文档智能解析、混合语义搜索、对话式 AI 助手 |
| 💬 | **AI 数据操作** | 自然语言 → 数据操作："帮我新增一个 45# 钢的法兰盘"。API 通道优先 + SQL 安全网关五层校验 + L1~L4 分级确认，AI 权限永远是用户权限的子集 |
| 🧠 | **自适应知识库** | 三层知识（系统元数据/业务知识/使用行为）：数据库结构变更自动同步为 AI 的"系统地图"；变更案例自动沉淀；反馈回流驱动检索持续进化 |
| ⚙️ | **流程定制化** | 自研 SVG 画布可视化流程设计器（零依赖）+ 低代码表单/列表设计器；会签/或签/驳回回退；流程包版本化 + 在途实例快照 + 灰度发布 |
| 🧱 | **低代码平台** | 元数据驱动内核：七大设计器（对象/表单/列表/流程/规则/报表/集成）+ 动态对象运行时。新对象建模发布后，零代码获得 CRUD API 与可配置界面，AI 立即可查 |
| 🔌 | **集成编排器** | HTTP/JDBC 连接器 + 多步骤编排链（画布可视化、步骤上下文传参、SpEL 条件分支）+ EVENT/CRON 触发 + 应用级死信队列——"物料发布 → 自动推 ERP"开箱即用 |
| 🛡️ | **企业级安全** | 多租户全链路隔离（JWT/网关/SQL 行级）、凭据 AES-256-GCM 加密 + 主密钥轮换、出站白名单 + SSRF 固定解析（R6 已闭环）、界面级 RBAC 权限矩阵、跨服务操作审计 |
| 🤝 | **多智能体 + Loop Engineering** | 开发平面（Agent 团队开发本系统）与运行平面（AI 功能 MAS 化）同构；所有智能体产出必须通过"生成→验证→修正"闭环，确定性验证优先，LLM 永不终审 |

---

## 🏗️ 系统架构

**11 个微服务**（Java 21 / Spring Boot 3）+ AI 网关（Python FastAPI）+ React 18 SPA，模块注册表驱动——部署即注册、停用即摘除：

```mermaid
flowchart TB
    subgraph client["用户层"]
        WEB["Web SPA（React 18 + AntD）"]
        OPENAPI["OpenAPI 调用方"]
    end

    GW["API Gateway :8080<br/>JWT 校验 · 租户头 · 动态路由 · 模块自检"]

    subgraph business["业务域服务（一域一服务一事件主题）"]
        MAT["material :8082<br/>物料·BOM"]
        DOC["doc :8083<br/>文档"]
        DRW["drawing :8095<br/>图纸"]
        WF["workflow :8084<br/>流程引擎"]
        CHG["change :8085<br/>变更 ECR/ECO/ECN"]
        PRJ["project :8087<br/>项目·报表"]
        KNW["knowledge :8086<br/>自适应知识库"]
    end

    subgraph platform["平台域"]
        AUTH["auth :8081<br/>RBAC · 租户 · 编号引擎<br/>模块注册中心 · 审计"]
        META["metadata :8088<br/>元数据内核 · 动态对象运行时<br/>表单/列表/界面设计器"]
        CONN["connector :8094<br/>集成编排器 · 连接器运行时<br/>EVENT/CRON 触发 · 死信队列"]
    end

    AI["AI 中台 :8001（FastAPI）<br/>模型网关 · 降级链 · SQL 安全网关<br/>文档解析 · NL2SQL · AI 助手"]

    subgraph infra["数据与基础设施"]
        PG[("PostgreSQL<br/>+ pgvector")]
        MQ{{"RocketMQ<br/>事件总线（默认关闭）"}}
        MINIO["MinIO<br/>对象存储"]
        OBS["Prometheus + Grafana<br/>TraceId 链路"]
    end

    WEB --> GW
    OPENAPI --> GW
    GW <--> AUTH
    GW <--> business
    GW <--> platform
    GW <--> AI
    business <--> PG
    platform <--> PG
    AI <-.-> |"知识检索"| KNW
    business & platform -.-> |"域事件 afterCommit"| MQ
    CONN -.-> |"EVENT/CRON 触发出站"| ERP["ERP / MES / Webhook"]
```

<details>
<summary><b>📐 架构要点（点击展开）</b></summary>

- **模块注册表驱动**：各服务持自描述 `module/<svc>.yml`，启动时向 auth 注册中心上报（60s 心跳）；网关 30s 轮询生成动态路由，模块停用即摘除、依赖未启用标 BROKEN 并暴露原因（`/actuator/module-routes` 可观测）。
- **事件总线（B2）**：RocketMQ 一域一 topic + outbox 事务内原子落库 + relay 补发 + 幂等消费 + 应用级死信；`EVENT_ENABLED=false` 自动回退同步 HTTP（本地/CI 零依赖）。
- **mono 单进程模式**：`PROFILE=mono` 两进程跑全栈（10 模块聚合单上下文 + 独立 gateway），实测 RSS **405MB（较 11 服务独立部署 -78%）**。
- **多租户**：JWT 租户声明 → 网关信任头 → MyBatis-Plus 行级拦截器全表自动过滤；文件按 `tenant/{id}/` 前缀隔离。
- **低代码闭环**：对象建模 → 发布（DDL 生成 + 权限点注册 + AI 登记）→ 动态 CRUD → 表单/列表/界面设计器，全程零重启。
</details>

---

## 🛠️ 技术栈

| 层 | 技术 |
|----|------|
| **前端** | React 18 · TypeScript · Ant Design 5 · ECharts · Vite（自研 SVG 画布流程/编排设计器，零画布库依赖） |
| **后端** | Java 21 · Spring Boot 3.3 · Spring Cloud（Nacos 可选）· MyBatis-Plus · Flyway 多服务迁移 · 11 微服务 + starter 三件套 |
| **AI** | Python FastAPI · OpenAI 兼容协议 · GLM/Qwen/私有化 vLLM 多模型降级链 · 支持全私有化与离线降级 |
| **存储** | PostgreSQL 16 + pgvector（HNSW 混合检索）· MinIO · RocketMQ（可选）· Redis（可选） |
| **工程** | GitHub Actions 三语言 CI · Testcontainers 真实 PG 测试矩阵 · 一键 dev-up/smoke.sh 35 断言冒烟 · Playwright 契约层 e2e 13 路径（CI 起栈回归）· Prometheus + Grafana + Alertmanager 告警邮件 |

---

## 🚀 快速开始

```bash
git clone https://github.com/Shzyhao/OpenForge-PLM.git
cd OpenForge-PLM

# 一键启动（PG 容器 + 11 个 Java 服务；无源码改动自动跳过构建）
./scripts/dev-up.sh
# PROFILE=mono ./scripts/dev-up.sh     # 最省：mono+gateway 两进程（实测 RSS 405MB）
# PROFILE=core ./scripts/dev-up.sh     # 瘦身：仅主链路（16GB 开发机推荐）
# NACOS=1 ./scripts/dev-up.sh          # 可选：Nacos 服务注册+配置中心

# AI 网关与前端（另开终端）
cd ai && pip install -r requirements.txt && uvicorn gateway.main:app --port 8001
cd frontend && npm install && npm run dev   # http://localhost:5173

# 网关链路冒烟（登录→注册表自检→10 业务域穿透 + 连接器/触发/死信/审计/图纸 35 断言）
./scripts/smoke.sh

# 停止
./scripts/dev-down.sh
```

> 首登：`admin`，初始密码默认 smoke-test-2026（可用环境变量 `ADMIN_INITIAL_PASSWORD` 按部署环境单独设置），首登强制改密。

---

## 📚 文档导航

| 文档 | 内容 |
|------|------|
| [开发文档](docs/OpenForge-开发文档.md) | 功能规格、数据库设计、API 规范、里程碑 |
| [架构文档](docs/OpenForge-架构文档.md) | 分层架构、C4 视图、低代码平台架构、ADR、部署 |
| [多智能体与 Loop Engineering](docs/OpenForge-多智能体与LoopEngineering.md) | 双平面 MAS、四层循环验证体系、Agent 基础设施 |
| [内部 AI 架构图集](docs/OpenForge-内部AI架构图集.md) | 实现现状图（非设计蓝图）：五层解剖与请求主链、五道卡控闸、五条流程与自治时钟 |
| [集成编排器 MVP 设计](docs/OpenForge-集成编排器MVP设计.md) | 连接器/凭据/链编排/触发/死信/SSRF 根治全记录 |
| [图纸管理设计](docs/OpenForge-图纸管理设计.md) | 图纸域档案/版本/审签/物料关联/预览 |
| [B2 事件总线设计](docs/OpenForge-B2事件总线设计.md) | 信封/拓扑/幂等/outbox 分期 |
| [F2 动态对象运行时](docs/OpenForge-F2动态对象运行时设计.md) ｜ [F2 模块注册机制](docs/OpenForge-F2模块注册机制设计.md) | 低代码内核与模块化机制 |
| [mono 单进程设计](docs/OpenForge-mono单进程设计.md) | 10 模块聚合、-78% 内存实测 |
| [部署约束](docs/OpenForge-部署约束.md) | **单实例语义与 scale-out 前置改造矩阵**（扩容前必读） |
| [性能与容量画像](docs/OpenForge-性能与容量画像.md) | JVM/池/缓存调优与自检清单 |
| [二次开发指南](docs/OpenForge-二开指南.md) | 新服务接入/密钥轮换/扩展开发 |
| [权限体系完善方案](docs/OpenForge-权限体系完善方案.md) ｜ [框架化路线](docs/OpenForge-框架化路线.md) ｜ [替代件与变更设计](docs/OpenForge-替代件与主数据变更设计.md) | 专项设计全集 |

---

## 🗺️ Roadmap

**M1~M6 产品主线 + 权限专项 + 框架化 F1~F3 + v1.4~v1.48.0 全部交付** ✅

| 阶段 | 交付内容 |
|------|---------|
| **M1~M6 产品主线** | 认证/RBAC/组织/编号引擎 → 物料·BOM·文档 → 流程引擎·ECR 闭环 → AI 中台 → 自适应知识库 → 项目报表 |
| **v1.1~v1.3 平台化** | 权限专项（界面级 RBAC/密码时效/审计）· OpenAPI/Testcontainers/Nacos · 动态对象运行时 · 模块注册 · 多租户 · 表单/列表设计器 · starter 三件套 |
| **v1.4~v1.9 事件与体验** | RocketMQ 事件总线（outbox 可靠性）· Nacos 配置中心 · UI 深度主题化/暗色模式 · pgvector 向量租户隔离 · **自研 SVG 流程设计器** · 元数据 TTL 缓存/日志保留期 |
| **v1.10~v1.13 工程治理** | 本地瘦身（RSS 1.86GB/启动 -50%）· 真实网关冒烟修复 · 模块可观测性 · **mono 单进程（RSS 405MB，-78%）** · 替代件与统一变更中心 |
| **v1.14~v1.16 集成编排器 MVP** | openforge-connector 服务 · HTTP/JDBC 连接器 · 凭据加密+SSRF 防护 · 版本化发布 · AI API 配置器 · EVENT/CRON 触发+死信 · manage 审计 · material 域事件化+主密钥轮换 |
| **v1.17~v1.20 编排与图纸** | 多步骤链引擎（画布/上下文传参/SpEL 分支）· 分支可视化编辑 · SSRF 根治（出站固定解析）· **图纸管理 openforge-drawing**（档案/版本/审签/物料关联/预览） |
| **v1.21~v1.23 运维形态与协作** | prod 默认翻转 mono 单进程（RSS -70%）· 通知渠道连接器全家桶（SMTP/钉钉/飞书）· ECO 联动 · 站内通知中心 · 审批委托 · 回收站 |
| **v1.24~v1.26 补全与健壮性** | 回收站四域+purge/订阅通知/保留期 · 清欠 12 项 · 动态对象回收站 · 渠道模板 · **R23 健壮性专项**（robustness-probe 13 断言） |
| **v1.27~v1.29 健壮性收口与测试基线** | **R24**：全链路超时/事务边界/outbox 属主/健康指标与告警/孤儿清扫 · **R25**：降级可见/前端补全/三基类收敛 11 拷贝 · **R14**：全页测试 63 例（23/24 页） |
| **v1.30 A 组小增强与文档活** | Home 工作台测试收口（**24/24 全页**，vitest 66）· JWT/internal-token 弱密钥长度校验（32 字节阈值 + 计数）· 门控项复评制度（《部署约束》§4）· 架构文档 HPA 愿景态标注 · Alertmanager 告警邮件（v1.30.1，双模式零配置起栈） |
| **v1.31 R26 并发正确性** | 系统结构复盘（4 路扫描+全复核）· 事件消费 at-least-once · 审批/检出/回流/状态机 CAS+行锁 · 心跳定点/outbox 回写/自代理 · ECR `link_key` 唯一（含 Flyway V4） |
| **v1.32 健壮性收尾** | BOM 升版锁行/checkIn SQL 自增 · 出站请求级超时 · 网关 response-timeout + AI 并发信号量 · 事件双表保留清理 · 前端双击守卫 · uploadFile 去事务+MinIO 超时 |
| **v1.33 复盘收尾** | 审批互斥缓存穿透修正（一级缓存实锤）· **并发回归测试 7 例** · 权限缓存/计数器三处 P2 真 bug |
| **v1.34 安全与合规专项** | 管理员初始密码环境变量化（`ADMIN_INITIAL_PASSWORD`，mono fat jar 遮蔽四处透传）· 联系邮箱自助改造（`PUT /users/me`+四路同口径校验）· 提交身份隐私化（历史重写） |
| **v1.35 审查清欠批一+批二** | mono multipart 键/容器 TZ/ADMINS 种子迁移/停用租户拦截/client 401 分流/回收站路径 · BOM 加行查环/CAS 三处/文档上传预检/编号引擎全量校验+真预览+停用/九页按钮门控/重置密码防重 |
| **v1.36 批三两项产品改进** | 物料编码分类码段（流水按分类独立计数，新旧并存）· 提交人回避开关（默认关，自批 2004）· 图纸审签配置端点+审签态隐藏直接发布 |
| **v1.37 审查遗留复核修复** | JDBC 连接器过出站白名单（SSRF 变体）· 已结项项目拒加任务 · 链分支表达式设计态校验 · ADMINS 成员变更仅 SUPER |
| **v1.38 三批审查修复** | 清扫批（检入判本人/模板预填 stale-closure/七处定点更新）· 读接口权限门控（V36 种子+八控制器 33 端点）· 五域子代理审查 30+ 项（rejectTo 轮次挂死/触发器跨租户广播/knowledge 鉴权回归/JDBC 白名单收紧/读门控漏网）。**该版含网关启动 P0 回归，v1.39.0 已修复——生产请直接用 v1.39.0+** |
| **v1.39 审查遗留全量修复** | 停用账号/改密后旧 JWT 即时失效（网关账号校验链）· 编号长分类码硬拒绝 · RBAC/Org 租户边界 · 角色启停落地 · 图纸全流转 CAS · 三域 purge 事务后 GC · 链模板注入防护 · JDBC 连接固定+白名单参数级豁免 · AI 改址须换钥 · **pgvector 部署接线（重启不再丢向量）** · DLQ 认领式重放 · actuator 内部端点鉴权 · 前端九页门控/下载收口 · 脚本假绿修复 |
| **v1.40 流程工具化** | **CI 起栈冒烟合并门**（stack-smoke job：dev-up mono 起栈跑 smoke 35+authz 21 断言，防 v1.38.0 式不起栈 P0）· 四脚本（verify-all 统一验证入口 / release 发版六步脚本化 / check-syncpoints 四组同步点交叉检查 / handoff-snapshot 交接事实段）· prometheus 补 connector/drawing/mono 三采集盲区 · 开发约定入册 + 判停/观察项 issue 化 · 起栈门首跑连抓三个全新库探针假设缺陷（自造租户/分类主档 + psql RETURNING 标签行过滤）· debug-coder 审查 P0×2/P2×5/P3×7 全处置（全仓脚本执行位等）。**零生产代码变更**（CI/scripts/docs/监控配置） |
| **v1.41 契约层 e2e + 审批修复** | **Playwright 四骨架路径进 CI stack-smoke**（登录/物料编号取号/ECR 审批闭环/回收站恢复，真实浏览器走页面→代理→网关→mono 全链，17.3s，失败截图/trace 入 artifact）· **修复 V2 种子从未绑定 admin→ADMINS 的真 P1**（全新安装 roles()=[] → 审批人看不到任何待办，SUPER 短路+陈库手工绑定行双掩盖；V37 幂等补绑迁移，存量库零影响）· CI 起栈 HIKARI_MAX_POOL=8（池耗尽放大事务内回环超时窗口）· debug-coder 审查 P1×2/P2×2/P3×1 全处置 |
| **v1.42 MinIO 接线补齐** | **文件存储切 MinIO 的接线缺口全量补齐**（此前 storage=minio 切了就起不来）：compose 全量透传 `OPENFORGE_{DOC,DRAWING}_MINIO_*` 连接参数（缺连接=启动 fail-fast）+ .env.example 样例 + dev-up `EXTRAS=1` 一键起 MinIO 并导出连接默认值 · **双域 IT 改外部端点直连模式**（`OPENFORGE_MINIO_IT=1`+健康探测双门控，自建桶走完回收；补 drawing 域缺口含 listAllKeys/purge GC 断言）· **修复 prod minio-init 既有缺陷**（凭据未注入+mc mb 裸 URL——生产"自动建桶"从未能工作）· 真容器端到端验证阻塞登记（镜像拉取 denied，镜像可用后一键补验）· 交接「下一步」重建（信号驱动 5 项/工程候选 2 项）· debug-coder 审查 P1×1/P2×3+顺带项全处置 |
| **v1.43 协作 e2e + 契约快照** | **e2e 扩面两条协作路径**（审批通知闭环：发起变更→待办通知→办理→进展通知→已读，行锚=流程实例 #id；审批委托 CRUD+跨用户语义钉住——candidate 任务不进委托收件箱=委托仅覆盖已领取任务，对照任务+agent API 空数组断言，语义变更即翻红）；CI 实跑 6/6=29.6s · **契约层回归扩面**：contract-snapshot.sh 从真栈抓 6 端点响应样本入库 fixtures，contract.test.ts 断言页面渲染关键字段 ⊆ 真栈形状（页面 mock 自造形状漂移防线）· debug-coder 审查 P1×1/P2×3/P3×5 全处置 |
| **v1.44 全域审查修复** | **全域审查（四分域并行+运行时探针）P0×2/P1×8/P2×30+/P3×30+ 全量登记与修复**：#151 connector 死信跨租户越权（Mapper 豁免泄漏到请求路径→请求路径显式租户条件）· #152 JDBC 出站白名单 URL 查询参数绕过（pinnedUrl 剥离 host/port/hostaddr+PGHOST 大小写变体；sslmode 豁免分支同剥）· #153 **委托闭环断链修复**（v1.38 读门控误伤本人数据端点 myTasks——移除注解，v123 探针 3 败回绿）· #154 ECR 回流并发双执行（认领对齐 retryApply：applyState=APPLYING 真占位+stale 恢复）· #155 强制改密弹窗取消绕过（FORCE_CHANGE 硬收口拆态）· #156 AI SQL 网关写操作全树拒绝+降级链修复 · #157 SMTP 占位符三处一致化/同码软删重建三处/dev-down 跨平台 pid 文件/五页防双击/doc:create+ai:manage 门控/compose restart 策略 · debug-coder 二轮复审 P1×3/P2×1 全处置（认领条件补 apply_state/JDBC 剥离两残留/EXPIRING_SOON 拆态/凭据段门控回改） |
| **v1.45 P3 清扫** | CRON 秒位按实际命中数拒绝（60=每秒风暴，覆盖 */1、*/01、0/1、0-59 等价写法）· 分页 clamp×4（pageSize 负数/超大致全表）· 初始密码 Math.random→crypto 安全随机×2 · client.ts 响应体超时显式文案（原落「服务异常（HTTP 200）」）· ErrorBoundary 全站（防渲染异常整站白屏）· material transition updatedAt 刷新+internal 不再置空 updated_by · Email TOFU 窗口登记 · debug-coder 审查 P2×1/P3×3 处置（client.ts 判定收窄/秒位非法路径统一拒绝/strip 单测） |
| **v1.46 e2e 扩面 + 模板流修复** | **契约层 e2e 扩面 6→8 路径**（文档全链：取号→上传→SHA256 回显→预览→下载字节级往返→检出检入；连接器「从模板新建」全链：模板预填→切类型换模板→notify.created 触发→试运行出站体→编辑/发布/正式调用/日志，出站契约经测试进程内回显服务钉住，mono/scale-out 双形态 8/8）· **骨架8 首跑在 v1.45 上翻红出五处缺陷**：新建连接器切触发方式清空已填参数（面板按 spec 内容键控）· 模板预填从未进表单 · HTTP 连接器 POST 出站体多一层 body 包裹（`requestTemplate.body` 为唯一键时取 body；**存量连接器出站体变更，设计文档附排查 SQL**）· 内置模板缺 parameterSchema 保存即 6006 · 订阅主题下拉缺 openforge-notify（check-syncpoints 新增第 5 项对齐）· **探针修正**：robustness burst 段硬编码 8081 + 重启段不带 PROFILE（「首跑波动」真因）· dev-up mono 默认池 2→8（#138 量化：发起变更单需 3 条连接同时在场，池=2 必现超时并留孤儿流程实例；根修仍判停）· debug-coder 审查两轮（P2×3/P3×13 全处置） |
| **v1.47 e2e 扩面 10 路径 + BOM 页缺陷修复** | **契约层 e2e 扩面 8→10 路径**（骨架9 BOM 行管理：加行→重复子件被拒→替代组两行同时展开→发布态只读→升版深拷贝→版本对比；骨架10 低代码建模：建对象→DDL 预览→发布→动态数据新建/编辑/过滤/排序/软删除；已发布对象没有删除入口，e2e 用固定键 `e2e_device` 按状态续跑）· **e2e 类型检查进 CI**（`npm run typecheck:e2e`，e2e 目录此前不在 `tsc -b` 范围）· **骨架9 首跑翻红出 BOM 页四处缺陷**：行展开区替代件表单与编辑弹窗共用同一个表单实例（多行同时展开时任一面板的提交落到最后挂载的行——A 行加的替代件写进 B 行；抽 `SubstitutePanel` 每行各持表单）· 行/替代组变更与升版后展开树停在旧结构 · 展开树 `defaultExpandAll` 只在首次挂载生效（改受控展开）· 升版后 BOM ID 输入框仍显示旧 id· **独立审查遗留处置**：BOM/变更/图纸三页远程搜索请求竞态（先发的慢响应覆盖后发请求的选项，请求序号守卫）· 骨架10 续跑加固（不假设固定对象在列表首页；发布前核对字段集）· debug-coder 审查阻塞 1/低 3 全处置 |
| **v1.48 e2e 扩面 13 路径 + 编排画布缺陷修复** | **契约层 e2e 扩面 10→13 路径**（编排画布三条：主线建模——连线即执行顺序→未连入主线的步骤保存被拦→步骤配置「应用到步骤」→保存为链 spec→整链试运行上游输出传参→步骤日志；条件分支——分支锚点拖出→SpEL 命中 / 未命中两条执行路径→连线抽屉改表达式→发布→正式调用；失败策略——失败即停→「失败时继续」余下步骤照跑；自研 SVG 画布用真实指针事件驱动，CI 全新库 14.1 / 22.9 / 12.9 秒）· **骨架首跑翻红出编排画布四处缺陷**：新增步骤节点一律显示「步骤」无从区分（以 key 作显示名）· 步骤类型下拉给 5 项而后端链内只认两型、选了永远存不上（收窄）· 画布有未保存修改时「整链试运行」跑的是已保存的旧链却显示成功（按将落库内容判脏，先保存再试；已发布链提示先停用）· 步骤面板改动须「应用到步骤」才写入节点而此前无提示（提示常驻）· **独立审查两轮**低 6 项 + 顺带发现 2 项全处置（改了又还原不算未保存 / 带异步保存的确认框用受控 Modal、在途不给关 / 弹窗叠弹窗的键盘焦点时序 / 「已发布」以最新详情为准 / 后端两处过时注释）· 开发约定与工程约定增补（画布 e2e 的驱动方法与时序坑、钉子的撤修复验证） |

<details>
<summary><b>📜 完整版本历史（v1.1.0 → v1.48.0）</b></summary>

> v1.48.0（e2e 扩面 13 路径 + 编排画布缺陷修复）：**契约层 e2e 扩面 10→13 路径**——编排画布此前没有任何自动化覆盖（页面单测把画布整个打桩），三条路径（主线建模 / 条件分支→发布→正式调用 / 失败策略）把「画布 → 链 spec → 链执行器 → 各步出站请求」拼起来验；自研 SVG 画布用真实指针事件驱动· **骨架首跑翻红出编排画布四处缺陷并修复**：新增步骤节点一律显示「步骤」而保存回填后显示 key → 以 key 作显示名 · 步骤类型下拉多列三个通知类型，而后端链内只认 HTTP / JDBC 两型（选了填完保存即被拒）→ 收窄 · 画布有未保存修改时「整链试运行」执行的是已保存的旧链、结果却显示成功 → 按将落库的内容判断有无修改，先保存再试（已发布链的改动存不下，提示先停用）· 步骤面板的修改须点「应用到步骤」才写入节点，直接关抽屉即丢且此前无提示 → 提示常驻· **独立审查两轮**：阻塞 0 / 高 0 / 中 0，低 6 项与顺带发现 2 项全部核实处置（改了又还原不算未保存修改；保存请求在途时确认框不给关；试运行弹窗刚打开时 Esc 不再关掉底下的画布、经确认框打开的弹窗关闭后焦点回到触发按钮；「已发布」以进画布时的最新详情为准；后端两处过时注释订正）。验证：CI 四 job · vitest 107（原 103）· e2e 13/13（mono / scale-out 双形态，CI 全新库）· 四探针全绿（smoke 35 / authz 21 / v123 32 / robustness 13；scale-out，冒烟另在 mono 与 CI 各跑通）。
> v1.47.0（e2e 扩面 + BOM 页缺陷修复）：**契约层 e2e 扩面 8→10 路径**（BOM 行管理 / 低代码建模全链；低代码已发布对象没有删除入口，e2e 用固定键 `e2e_device` 按状态续跑，CI 每轮全新库走全链）· **e2e 类型检查进 CI**（`npm run typecheck:e2e`）· **骨架9 首跑翻红出 BOM 页四处缺陷并修复**（P1×1 / P2×2 / P3×1）——行展开区的替代件表单与编辑弹窗共用同一个表单实例，多行同时展开时任一面板的提交落到最后挂载的行（A 行加的替代件写进 B 行）· 行/替代组变更与升版后「BOM 展开」树停在旧结构 · 展开树 `defaultExpandAll` 只在首次挂载生效 · 升版后 BOM ID 输入框仍显示旧 id· **独立审查遗留处置**：BOM/变更/图纸三页远程搜索请求竞态（聚焦/首屏与每次输入各发一次请求，先发的慢响应覆盖后发请求的选项——请求序号守卫）· 骨架10 续跑不再假设固定对象在列表首页、发布前核对字段集 · 「升版连点出两份草稿」核实不成立（antd Popconfirm 对返回 Promise 的 `onConfirm` 自带防重入，补特征测试钉住前提）。验证：CI 四 job · vitest 103 · e2e 10/10（mono / scale-out / 全新库仿真）· 四探针全绿（smoke 35 / authz 21 / v123 32 / robustness 13）。
> v1.46.0（e2e 扩面 + 模板流修复）：**契约层 e2e 扩面 6→8 路径**（文档全链 / 连接器「从模板新建」全链，出站契约经测试进程内回显服务钉住）· **「从模板新建」链路五处缺陷修复**——新建连接器切触发方式清空已填参数（面板按 spec 内容键控，编排画布步骤面板同款隐患一并消除）· 模板预填从未进表单 · HTTP 连接器 POST 出站体多一层 body 包裹（`requestTemplate.body` 为唯一键时取 body，扁平形态整体即模板；⚠ **存量连接器出站体变更**，排查 SQL 见设计文档 §4.1）· 内置模板缺 parameterSchema（保存即 6006；SMTP 模板 587+STARTTLS）· 订阅主题下拉缺 openforge-notify · **探针/脚本**：robustness-probe burst 段硬编码 8081 + 重启段不带 PROFILE（「首跑波动」真因）· check-syncpoints 第 5 项（触发主题白名单四处六份对齐）· dev-up mono 默认池 2→8（#138 量化：发起变更单需 3 条连接同时在场，池=2 必现 10s 超时并留孤儿流程实例；根修仍判停）。验证：全仓 verify 18 模块 · vitest 95 · e2e 双形态 8/8 · 四探针全绿。
> v1.45.0（P3 清扫）：CRON 秒位按实际命中数拒绝（60=每秒风暴，覆盖 */1、*/01、0/1、0-59/1 等价绕过写法）· 分页 clamp×4（pageSize 负数/超大值全表返回防线，对齐 DLQ 页 200 封顶先例）· 初始密码生成 Math.random→crypto.getRandomValues（可预测随机修复，UserAdmin/TenantAdmin 两页）· client.ts 响应体读取阶段超时显式文案（原落「服务异常（HTTP 200）」；safePayload 区分读取异常与非 JSON 体）· material transition 返回对象与库对齐（updatedAt 刷新+internal 路径不再置空 updated_by）· **ErrorBoundary 全站**（防渲染异常整站白屏——propertyPanels 导入面实纱兜底，非 Error throw 包装+重试渲染）· Email SMTP TOFU 窗口登记注释 · debug-coder 审查 P2×1（client.ts .catch 不可达→safePayload 判定收窄）/P3×3（cron 等价写法秒位命中数/transition 返回对象/strip 单测）全处置。验证：全仓 verify 绿+CI 四 job（e2e 6/6+pytest 40+vitest 88）+四探针全绿。
> v1.44.0（全域审查修复）：**四分域并行审查（connector+gateway/material+change/ai+knowledge+metadata+project/frontend+scripts）+ 运行时四探针实锤**，P0×2/P1×8/P2×30+/P3×30+ 全量登记（#151~#157）与三批修复。**P0×2**：connector 死信跨租户越权（Mapper 级租户豁免泄漏到请求路径——列表/重放/丢弃显式租户条件）；JDBC 出站白名单 URL 查询参数绕过（pgjdbc host/port 覆盖 authority——pinnedUrl 剥离主机覆盖参数含 PGHOST 大小写变体，sslmode verify-full 豁免分支同剥）。**P1**：委托闭环断链（v1.38 读门控误伤本人数据端点 myTasks——移除注解恢复 v1.23 委托设计，v123 探针 3 败回绿）；ECR 回流并发双执行（认领对齐 retryApply：applyState=APPLYING 真占位+started_at 盖章+stale 恢复，布尔压平避四层嵌套推断爆炸实纱）；强制改密弹窗取消绕过（FORCE_CHANGE 硬收口，EXPIRING_SOON 拆态保持可取消）；AI SQL 网关写操作全树拒绝+非字面量 LIMIT 截断+FOR UPDATE/SELECT INTO/schema 限定拒+UNION 放行（钉住用例×7）；SMTP 占位符三处一致化（预置模板可用）；同码软删重建三处；dev-down 跨平台 pid 文件。**P2**：五页新建防双击、AI 供应商段码位 ai:manage、doc:create 门控、CHAIN 表单显式化、compose 17 服务 restart、GF 密码 env 化、探针假绿三形态。**二轮复审** P1×3/P2×1 全处置（认领条件补 apply_state 条件/JDBC 剥离 sslmode 豁免残留+PGHOST 大写/EXPIRING_SOON 拆态/凭据段门控回改）。验证：全仓 verify 绿+CI 四 job（e2e 6/6+pytest 40+vitest 88）+四探针全绿（含陈库）。
> v1.43.0（协作 e2e + 契约快照）：**e2e 扩面两条协作路径进 CI stack-smoke**——审批通知闭环（发起变更→「待办审批：+节点名」待办通知→办理→task.completed「审批进展…已通过」进展通知→已读，通知行锚=流程实例 #id 防历史同名掩盖）与审批委托 CRUD+跨用户语义钉住（candidate 任务不进委托收件箱=委托仅覆盖已领取任务，现状语义以对照任务+agent my-tasks API 空数组断言钉住，语义变更即翻红；Seed 扩展 e2e-agent 用户绑 ENGINEER、密码哈希含 password_updated_at 防 EXPIRED 强改密态）。**契约层回归扩面**：contract-snapshot.sh 从真栈抓 6 端点响应样本入库 fixtures，contract.test.ts 断言页面渲染关键字段（dataIndex/前端读取面）⊆ 真栈形状——"页面 mock 自造形状 vs 真实形状"漂移防线（2026-11-24 审查 ObjectDataPage createdAt/created_at 类缺陷防线）。CI 实跑 6/6=29.6s。debug-coder 审查 P1×1（语义断言恒真→对照任务重写）/P2×3（撤销循环精确递减/agent 密码 EXPIRED 态/通知锚定）/P3×5 全处置。
> v1.42.0（MinIO 接线补齐）：**文件存储切 MinIO 的接线缺口全量修复**（此前 compose/yml 全量缺 `OPENFORGE_*_MINIO_*` 连接参数，storage=minio 切了服务直接起不来——"灰度就绪"实为不可用）：compose 全量透传连接 env（缺连接=启动 fail-fast）+ .env.example 样例 + dev-up `EXTRAS=1` 一键起 MinIO+导出连接默认值 · **双域 IT（`*MinioStorageTest`）改外部端点直连模式**（`OPENFORGE_MINIO_IT=1`+健康探测双门控、自建桶走完回收；补 drawing 域缺口含 listAllKeys/purge GC 断言；Testcontainers 在本机 Docker Desktop 新版 npipe 下 400 伪装层兼容失败实纱绕行）· **修复 prod minio-init 既有缺陷**（凭据未注入+mc mb 裸 URL——生产 extras"自动建桶"从未能工作过）· 真容器端到端验证**阻塞登记**（当前网络 Docker Hub 系镜像拉取全面 denied，镜像可用后一键补验，见部署约束 §2）· 交接「下一步」重建（信号驱动 5 项/工程候选 2 项，旧清单已交付/判停项清出）· debug-coder 审查 P1×1/P2×3+顺带项全处置。验证：全仓 verify 绿 + CI 四 job 全绿 + IT 跳过路径干净。
> v1.41.0（契约层 e2e + 审批修复）：**Playwright 四骨架路径进 CI stack-smoke**（登录→首页 / 物料新建断言编号引擎真实取号 / 发起 ECR→我的待办审批→详情惰性回流闭环 / 图纸删除→回收站恢复往返——真实浏览器走页面→vite 代理→网关→mono 全链，补"页面测试 mock API、smoke 直打后端、单测 mock 客户端"三层都绕过的前端拼装面；CI 实跑 17.3s，失败截图/trace 入 artifact）· **修复 V2 种子从未绑定 admin→ADMINS 的真 P1**（全新安装 admin roles()=[] → myTasks 候选匹配落空 → 审批人看不到任何待办；SUPER 权限短路掩盖管理面、陈库手工绑定行掩盖缺陷，多轮真栈探针全绿未暴露；V37 幂等补绑，顺带补齐通知/连接器/用户三处同族空角色消费缺口，存量库零影响）· CI 起栈 HIKARI_MAX_POOL=8（池耗尽放大事务内回环 30s 超时窗口——#138 判停观察项的首个真实触发记录）· debug-coder 审查 P1×2（测试时序竞态 waitForResponse 防导航中止）/P2×2/P3×1 全处置。
> v1.40.0（流程工具化，零生产代码变更）：**CI 起栈冒烟合并门**（stack-smoke：dev-up mono 形态起 mono+gateway 跑 smoke 35+authz 21 断言、失败 dump 服务日志——v1.38.0 P0 回归教训固化：编译/单测不起栈漏掉网关启动失败）· verify-all 统一验证入口（重定向+独立 EXIT+汇总表，防管道假绿）· release 发版脚本化（SHA 锚定核验/ls-remote 双确认/502 退避/gh 幂等检测/README 版本检查内置）· check-syncpoints 四组同步点交叉检查（权限码三方/连接器分发/事件盘点/服务注册——首跑实抓 prometheus connector/drawing/mono 三采集盲区并补齐）· handoff-snapshot 交接事实段 · docs/OpenForge-开发约定.md 入册+CONTRIBUTING/PR 模板基线对齐（18 模块/35 断言）· 判停/观察/门控项 issue 化 #138~146（含 emit 无消费事件判停 connector.published/change.closed）· **起栈门首跑连抓三个全新库探针假设缺陷**（sys_tenant 无种子撞登录租户校验/part_category 零种子撞靶标制造/psql RETURNING 标签行污染 id——探针自造靶标主档收口）· debug-coder 审查 P0×2（全仓脚本 100644 CI 必 Permission denied/dev-up 干净检出 find 静默崩）+P2×5+P3×7 全处置。验证：CI 四 job 全绿（stack-smoke ≈1min）+ 本地 openfresh 全新库仿真 authz 21/21。
> v1.39.0（审查遗留全量修复+独立审查收口，约 60 项）：**停用账号/改密后旧 JWT 即时失效**（网关账号可用性校验链+auth 内部端点+改密吊销、本人改密换发令牌）· consumed 表清理修复（v1.32 起从未生效）· 编号长分类码硬拒绝（原静默重号）· RBAC/Org 租户边界（平台共享角色定义仅平台可改）· 角色启停落地（enabled 半建成字段收口）· 模块心跳不再写审计（原每模块每天 1440 行）· 图纸全流转 CAS+审计操作人 · ECR APPLYING 悬挂恢复（V5 迁移）· 三域 purge 先删行+事务后文件/向量 GC · 物料删 BOM 父件护栏 · **pgvector 部署接线**（compose/helm/dev-up——此前生产落内存实现、重启丢全部向量）+悬空引用补嵌 · knowledge 回收站门控补齐+令牌键漂移修复 · 链调用方模板注入防护 · DLQ 认领式条件更新重放（仅 PENDING/不再新增死信/悬挂兜底）· jdbcUrl 保原大小写 · JDBC 连接固定到校验地址（sslmode 参数级豁免）· AI 改 baseUrl 须换钥 · 凭据/AI 列表读门控 · EXTENSION 服务地址取 MODULE_SERVICE_URI · mono 补触发主题白名单 · HTTP 头/邮件主题单行化 · 前端九页写入口门控/下载统一收口/画布保存带回触发与 ACL/角色启停 UI · 脚本假绿三处+孤儿卷删除确认。**连带修复 v1.38.0 P0 回归**：module-routes 端点 duplicate operation 致网关所有形态启动失败——合并单方法+只读化+ActuatorEndpointAuthFilter（actuator 不走 GlobalFilter，须 WebFilter 鉴权）+auth 抖动 503 语义不登出；独立审查（debug-coder）中 4/低 9 全处置。验证：verify 18 模块+vitest 82+冒烟 35/35+真栈断言（停用账号 401/成员简表无邮箱/AI 改址 1000/长分类码 1000/pgvector 落库）。迁移 change V5（apply_started_at）。
> v1.38.0（三批审查修复）：问题清单清扫——图纸检入判本人/连接器模板预填 stale-closure（异步加载后回调须显式传参）/四探针登录体 json.dumps/docker-audit 去静默/**七处整行回写改定点更新**（并发回写窗口）。读接口权限门控——V36 种子（drawing:view/meta:view）+八控制器 33 读端点 `@RequirePermission`+回收站/动态对象写 gate manage。五域子代理审查修复 30+ 项——**workflow rejectTo 轮次挂死**（轮次分隔=最后 REJECT id）· 触发器跨租户广播 · knowledge 鉴权回归 · JDBC 白名单收紧（注释/引号/逗号多表）· assignRoles ADMINS 守卫 · ECO mono url · 读门控漏网（doc/knowledge/PATCH/recycle）· 定点化补齐（Org/Tenant）· PermissionQueryClient fail-closed · 网关白名单剥信任头 · Home allSettled · AppLayout 401 分流等。
> v1.37.0（审查遗留复核修复）：四项「未逐条复核」先核后修全部属实——**JDBC 连接器绕过出站白名单**（按 jdbcUrl 解析 host:port 走同一 EgressGuard，SSRF 变体；建池 fail 承接）· 已结项项目拒绝加任务（3007）· 链分支表达式设计态 SpEL 校验（6006 创建即拒）· **ADMINS 成员变更仅 SUPER**（防提权进组/踢出 admin）。
> v1.36.0（批三：物料编码分类码段+提交人回避开关）：编号引擎 CATEGORY 段——流水按 `part_category.category_code` 独立计数，取号链路全透传，规则未配置时忽略（**新旧并存，已发布编码不变**）、启用未携带 1000 硬拒绝；`SUBMITTER_RECUSAL` 提交人回避开关（默认关，开启后发起人自批 2004 先于权限判定）；审签开关读取端点 `GET /drawings/review-config`+审签态前端隐藏直接发布/驳回；**mono yml 补 workflow/drawing 两键**（fat jar 遮蔽同类教训）。
> v1.35.0（审查清欠批一+批二 10+13 项）：mono multipart 键修正（上传上限实为 1MB）· Dockerfile TZ · auth V35/workflow V6 种子迁移（ADMINS 补绑 4 点+收回只读 menu:system；ECR 角色 ADMIN→ADMINS 含悬挂待办）· 停用租户登录拦截 2007 · client.ts 401 按 body.code 分流 · 回收站知识域路径+七域 allSettled · 委托本地时间 · AI 启停保持原值 · BOM 加行查环 · retryApply/图纸发布 CAS+版本唯一索引 · 文档上传预检 · 编号引擎全量校验/真预览不落号/停用端点 · 九页写按钮 hasPerm 门控 · 重置密码二次确认防重。
> v1.34.0（专项：管理员密码独立设置+联系邮箱改造）：`ADMIN_INITIAL_PASSWORD` 环境变量/配置项（未设置沿用默认，哈希存库、明文不落日志、首登强制改密保留；mono fat jar 遮蔽模块 yml——mono yml/prod compose/.env/helm 四处补透传）· `PUT /users/me` 自助邮箱+EmailModal+四路同口径校验 · CODE_OF_CONDUCT 改 GitHub 渠道 · 提交身份隐私化（全部提交历史重写强推）。
> v1.33.0（复盘收尾+并发回归测试）：审批互斥实现修正——**MyBatis 一级缓存使锁内 selectById 重读失效**（并发测试实锤，任务行改独立 FOR UPDATE 语句穿透缓存）· 并发回归测试 7 例（act 并发单赢家/检出抢占/检入恰好一次/BOM 不可变/升版链尾/回流恰好一次）· 权限缓存 clear 对齐注释语义 · 登录/知识反馈计数 SQL 自增 · 部署约束登记 EventRetentionJob。
> v1.32.0（健壮性收尾，复盘 P1-5~10）：BOM 升版锁行+链尾重算与 checkIn SQL 自增（并发不丢版本号）· 出站客户端请求级超时（webhook 假死不再挂满连接池）· 网关全局 response-timeout + AI 网关 LLM 并发信号量 · **事件双表保留清理**（outbox/consumed 30 天，六类表保留任务齐）· 前端双击守卫（ECR 提交/文件上传）· uploadFile 去事务 + MinIO 显式超时。
> v1.31.0（R26 并发正确性专项）：系统结构复盘（4 路扫描+高危全复核）驱动——事件消费 **at-least-once 修复**（失败补偿删幂等行+INSERT 异常分类）· 审批实例行锁（双推进/或签死锁/会签挂死三场景）· REFERENCE 校验补租户 · 检出/惰性回流 CAS 抢占 · Part/BOM 状态机条件更新+草稿操作事务化 · 心跳定点 UPDATE（防复活已停用模块）· outbox 回写 sent_at（消除固定双投递）· drawing 自代理（事务恢复+ECO 双触发消除）· ECR 联动 `link_key` 唯一。
> v1.30.1（告警邮件渠道）：monitoring 栈加 Alertmanager（v1.30 清单 C10 解锁交付）——compose `configs.content` 插值渲染双模式（未配 env 走 drop 路由零配置起栈），critical/warning 分级分发+恢复随发；孤立栈实测 9 条 ServiceDown 送达 API、特殊字符密码渲染安全。B1 维持门控/B2 暂无需求判定落清单。
> v1.30.0（A 组小增强与文档活）：Home 工作台测试 3 例（vitest 63→66，R14 全页覆盖收口）· JWT/internal-token 弱密钥长度校验（<32 字节 WARN + `openforge_weak_secret_length` 计数，common 测试 12→17）· 门控项复评制度进《部署约束》§4 · 架构文档三处 HPA 愿景态标注。
> v1.29.0（测试基线补全）：R14 五批——17 页 36 例，页面测试覆盖 9→23（全页），vitest 27→63；纯测试批次零功能改动。
>
> v1.28.0（补全与收敛）：流程降级语义区分（BizLookup/flowReachable）· Embedding 降级计数 · 生产形态默认密钥醒目告警 · 物料关联图纸抽屉 · 流程实例详情组件 · RoleAdmin 搜索式选人 · 删 5 个零引用封装 · **common 三基类收敛 11 份同构客户端** · Ecr/MetaPublish 事务重构判停（防线替代）。
>
> v1.27.0（健壮性收口 R24）：**InternalRestClientFactory 全链路超时（23 处）** · 通知回退 afterCommit 移出事务 · outbox producer 属主过滤 · 四消费组健康 gauge · 三域孤儿清扫 Job · 审计/事件丢失/死信指标+Prometheus 4 告警 · 前端 fetch 超时+凭据编辑+正式调用入口 · CredentialServiceTest+vitest 首批四页。
>
> v1.26.0（动态对象回收站+R23）：动态表回收站探底修正 · 渠道模板预置 · robustness-probe 13 断言（真 bug：agentId≤0 放行）· MinIO 灰度就绪件。
>
> v1.25.0（清欠 12 项）：flaky 回路修复 · outbox P3 轻量（EVENT_SCHEMA_VERSION）· notify.created 渠道分发 · 回收站三域 · 图纸审签接流程引擎 · AI 多模型分流 · 链单步重放 · MinIO 双域实现 · vitest 10→14。
>
> v1.24.0（回收站补全+订阅通知）：BOM/doc 删除入口与四域回收站+purge 文件 GC · notify_subscription 五发布事件 fan-out · 保留期清理 · prod MQ profile · vitest 基线 · **发版窗口 CI 环境漂移三连修复**（JDK21 attach/jsdom/surefire 类序）。
>
> v1.23.0（通知/委托/回收站）：站内通知中心（auth，双通道摄取 MQ/HTTP 回退）· 审批委托（查询期虚拟收件箱）· 物料+图纸回收站 MVP · dev-up EVENT_BUS 开关。
>
> v1.22.0（ECO 联动+通知渠道连接器）：drawing.released→自动联动 ECR（幂等键 drawingNumber@version）· SMTP/钉钉（加签）/飞书连接器 · WEBHOOK_SECRET 凭据——零新表零迁移复用全部基建。
>
> v1.21.0（运维形态+十一轮收口）：prod 默认翻转 mono（五容器 RSS ~700MB/镜像 -70%/构建 10→2）· 连接器级 ACL · 备份脚本与对账演练 · 组织/租户管理页 · 用户批量启停 · MonoModuleRegistrarsConfig serviceUri 动态化。

> v1.20.0（图纸管理）：物料/BOM 的图纸域补齐——新服务 openforge-drawing（:8095）：图纸档案（DW-*）/三类文件与流式下载/检入检出/状态机（草稿→评审→发布→作废+驳回+大版本升版，发布固化版本快照）/物料多对多关联与反查/PDF·图片内嵌预览；drawing 事件入连接器触发白名单；mono 聚合 10 模块；dev-up 启动期 OOM 根治（[设计文档](docs/OpenForge-图纸管理设计.md)）。
>
> v1.19.0（SSRF 根治 R6）：出站固定解析——解析即校验、所解即所连（httpclient5 DnsResolver 扩展点），消除 DNS 重绑定 TOCTOU 窗口；两出站路径统一迁移。
>
> v1.18.0（编排分支可视化编辑）：STEP 节点橙色锚点拖出条件分支，分支边表达式标签；连线抽屉直接编辑（工作流同享）；导出镜像后端校验。
>
> v1.17.0（多步骤编排）：CHAIN 链引擎——画布可视化编排（节点类型注册表泛化双域复用）、步骤上下文传参 `{{steps.x.body.字段}}`、branches SpEL 选路+防环、触发作用于整链、一链一日志（[设计文档 §14](docs/OpenForge-集成编排器MVP设计.md)）。
>
> v1.16.0（material 域事件化 + 主密钥轮换）：part.released/bom.published 事件域落地，"物料发布→自动推 ERP"打通；双密钥读+批处理重加密（R1 闭环）。
>
> v1.15.0（AI API 配置器 + 事件/定时触发 + manage 审计）：ai_provider 表+降级链热加载；连接器 EVENT/CRON 触发+sys_connector_dlq 死信；manage 操作跨服务审计（R8）。
>
> v1.14.0（集成编排器 MVP）：低代码第七设计器——openforge-connector 服务、HTTP/JDBC 只读连接器、凭据 AES-256-GCM、出站白名单+私网拦截、版本化发布+invoke API。
>
> v1.12.x（mono 单进程 + 治理）：PROFILE=mono 两进程全栈（RSS 405MB，-78%）；系统代码评审 12 发现修复六项；冒烟一键化。
>
> v1.11.0（可观测性与 Nacos 回路）：BROKEN 模块可观测性；Nacos 回路测试修复+CI 常开。
>
> v1.10.0（瘦身与冒烟修复）：本地开发瘦身（JVM 调优/构建智能跳过/PROFILE 预设/AppCDS）；首次真实网关冒烟修复四处交付缺陷。
>
> v1.9.0（性能与运维双技术债）：发布元数据 TTL 缓存；登录与审计日志保留期清理。
>
> v1.8.0（可视化流程设计器）：自研 SVG 画布零依赖；条件分支语义与引擎严格对齐（bpmn-js 评估后否决）。
>
> v1.7.0（向量存储演进）：pgvector 可插拔切换，SQL 级+行级双重租户隔离，HNSW 余弦检索。
>
> v1.6.0（体验与可靠性）：前端深度主题化（品牌 token/暗色模式/品牌化登录页/工作台）；outbox 原子落库+relay 补发。
>
> v1.5.0（B1 配置中心）：九服务接入 Nacos 配置中心，optional import 断连安全，默认关闭。
>
> v1.4.0（B2 事件总线）：RocketMQ 事件驱动跨域协作，幂等消费+死信，默认关闭回退同步 HTTP。
>
> v1.3.0（框架化 F2~F3）：动态对象运行时（建模→DDL→AI 闭环）、模块注册机制、多租户全链路、表单/列表设计器、starter 三件套、openforge-cli、可观测、生产 compose+Helm 骨架、二开指南。
>
> v1.2.0（框架化 F1）：OpenAPI 全服务文档、Testcontainers 真实 PG 测试矩阵、Nacos 服务发现。
>
> v1.1.0（权限体系）：固定 admin、角色自定义与界面级权限矩阵、密码半年过期强制重置、登录锁定与安全审计。

</details>

**后续路线**：飞书/钉钉/邮件连接器包、出站脱敏代理（与 AI 外呼合并）、行业模板包、Milvus/Neo4j/ES 随规模引入、ECO 自动升版联动（drawing 事件口已留）、CADConverter 服务端转换预览。

---

## 🤝 参与贡献

- **方向讨论**：后续路线（向量库演进、行业模板包）欢迎提 Issue 讨论；
- **早期共建**：ERP/MES 连接器、连接器与插件生态、安装初始化向导、i18n、文档站与在线 Demo；
- **场景输入**：分享你所在行业的 PLM 痛点与流程样本，帮助打磨低代码模板库。

贡献流程见 [CONTRIBUTING](CONTRIBUTING.md)（性能自检合并门 + 冒烟合并门 + 浏览器级巡检门）。

## 📄 License

采用 **Apache-2.0**（完整许可证文本见 [LICENSE](LICENSE)）：与主流生态兼容、含明确专利授权、对企业用户友好，同时保留双重许可（开源版 + 商业版增值模块）的演进空间。

---

<div align="center">

**OpenForge PLM** — *Open source PLM, forged with AI.*

</div>
