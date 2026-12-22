<div align="center">

# 🔨 OpenForge PLM

**Open source PLM, forged with AI.**

**开源 · AI 原生 · 产品全生命周期管理平台**

`Open` 开源开放 ｜ `Forge` 锻造熔炉 ｜ `PLM` 产品全生命周期管理

[![Status](https://img.shields.io/badge/release-v1.54.0-blue)](https://github.com/Shzyhao/OpenForge-PLM/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)]()
[![Backend](https://img.shields.io/badge/Java%2021-Spring%20Boot%203.3-orange)]()
[![Frontend](https://img.shields.io/badge/React%2018-TypeScript-61dafb)]()
[![AI](https://img.shields.io/badge/AI-FastAPI%20·%20GLM%2FQwen%2FvLLM-8b5cf6)]()
[![CI](https://github.com/Shzyhao/OpenForge-PLM/actions/workflows/ci.yml/badge.svg)]()

**中文** — 面向现代制造业的开源产品全生命周期管理系统。AI 是平台的一部分：统一的 AI 网关（多模型接入与降级链、SQL 安全网关）、随业务沉淀的语义知识库；流程与表单由业务人员自行搭建。核心域用专业代码保证深度与性能，长尾需求用低代码配置实现天级交付。

**English** — An open-source, AI-native PLM platform for modern manufacturing: a built-in AI gateway (multi-model access with failover, SQL safety gateway), a semantic knowledge base that grows with your business, and a low-code engine for objects, forms and workflows — all forged in one open platform.

**⭐ 如果这个项目对你有价值，欢迎 Star 关注进展**

</div>

---

## 🖥️ 界面一览

界面截图（中文界面开箱即用）：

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

| BOM 多视图管理 | 知识库（语义检索） | AI 助手 |
|:---:|:---:|:---:|
| ![BOM](docs/screenshots/04-bom.png) | ![知识库](docs/screenshots/08-knowledge.png) | ![AI 助手](docs/screenshots/09-ai-assistant.png) |

</details>

---

## ✨ 核心特性

| | 特性 | 说明 |
|---|------|------|
| 🔧 | **通用 PLM 内核** | 物料与多视图 BOM（EBOM/PBOM/MBOM、替代组、where-used 反查）、图纸管理（版本/审签/物料关联/预览）、文档版本与检入检出、三级变更管理（ECR→ECO→ECN）、项目管理 |
| 🤖 | **内置 AI** | AI 网关统一接入多模型（GLM / Qwen / 私有化 vLLM），供应商降级链可热更新；对话式 AI 助手与文档解析接口；模型生成的 SQL 必须通过安全网关（单语句 · 仅 SELECT · 表白名单 · 强制 LIMIT）才会被返回 |
| 🧠 | **语义知识库** | 知识条目 + 向量语义检索（pgvector）；动态对象发布时自动沉淀知识条目；支持采纳 / 驳回 / 评分反馈 |
| ⚙️ | **流程定制化** | 自研 SVG 画布可视化流程设计器（零依赖）+ 低代码表单/列表设计器；会签/或签/驳回回退；流程包版本化 + 在途实例快照 + 灰度发布；提交时预检下一节点审批人 + 审批交接（停用时可指定交接人）+ 只读的流程定义体检接口（提前列出审批人已失效的节点） |
| 🧱 | **低代码平台** | 元数据驱动内核：对象建模，表单 / 列表 / 界面 / 流程 / 集成设计器，动态对象运行时。新对象建模发布后，零代码获得 CRUD API 与可配置界面 |
| 🔌 | **集成编排器** | HTTP/JDBC 连接器 + 多步骤编排链（画布可视化、步骤上下文传参、SpEL 条件分支）+ EVENT/CRON 触发 + 应用级死信队列——"物料发布 → 自动推 ERP"开箱即用 |
| 🛡️ | **企业级安全** | 多租户全链路隔离（JWT/网关/SQL 行级）、凭据 AES-256-GCM 加密 + 主密钥轮换、出站白名单 + SSRF 固定解析、界面级 RBAC 权限矩阵、跨服务操作审计 |
| 🤝 | **Agent 协同开发** | 由 Agent 团队协同开发：产出必经"生成 → 验证 → 修正"闭环，编译、测试、起栈冒烟、端到端测试等确定性校验优先 |

---

## 🏗️ 系统架构

**11 个微服务**（Java 21 / Spring Boot 3）+ AI 网关（Python FastAPI）+ React 18 SPA，模块注册表驱动——部署即注册、停用即摘除：

![OpenForge PLM 系统架构总览](docs/diagrams/system-architecture-01.png)

*点击图片查看大图 · [SVG 矢量版](docs/diagrams/system-architecture-01.svg)*

<details>
<summary><b>📐 架构要点（点击展开）</b></summary>

- **统一入口**：所有请求经 API 网关（JWT 校验、租户信任头、按模块注册表动态路由），模块停用即摘除。
- **按域拆分**：7 个业务域服务 + 认证、元数据、连接器 3 项平台能力（共 10 个 Java 服务）+ Python AI 网关；服务间直连 REST + 内部令牌。
- **两种部署形态**：`mono`（10 个模块聚合为单进程，连同网关共两进程，实测 RSS 405MB）与 `scale-out`（逐服务独立进程），逻辑架构相同。
- **可选组件**：RocketMQ 事件总线（默认关闭，关闭时回退同步 HTTP）、MinIO 对象存储（默认本地盘）、监控栈（Prometheus + Grafana + Alertmanager，独立的 `docker-compose.monitoring.yml`）。
- **多租户**：JWT 租户声明 → 网关信任头 → MyBatis-Plus 行级拦截器全表自动过滤；文件按 `tenant/{id}/` 前缀隔离。

</details>

### 🤖 AI 架构

AI 能力集中在 **AI 网关**（FastAPI，`:8001`）：统一接入大模型并维护供应商降级链，自然语言转 SQL 的结果都要经过 SQL 安全网关；动态对象发布时，表结构与业务知识自动登记给 AI。

![OpenForge 内部 AI：五层解剖与请求主链](docs/diagrams/ai-layers-01.png)

*点击图片查看大图 · [SVG 矢量版](docs/diagrams/ai-layers-01.svg)*

<details>
<summary><b>图 2 卡控层五道闸 · 图 3 流程层五条流程（点击展开）</b></summary>

![图 2 卡控层五道闸各守一段通路](docs/diagrams/ai-gates-02.png)

*图 2 · [SVG 矢量版](docs/diagrams/ai-gates-02.svg)*

![图 3 流程层五条流程与自治时钟](docs/diagrams/ai-flows-03.png)

*图 3 · [SVG 矢量版](docs/diagrams/ai-flows-03.svg)*

</details>

逐层解读与代码索引见 [内部 AI 架构图集](docs/OpenForge-内部AI架构图集.md)。

---

## 🛠️ 技术栈

| 层 | 技术 |
|----|------|
| **前端** | React 18 · TypeScript · Ant Design 5 · ECharts · Vite（自研 SVG 画布流程 / 编排设计器，零画布库依赖） |
| **后端** | Java 21 · Spring Boot 3.3 · Spring Cloud Gateway · MyBatis-Plus · Flyway（多服务迁移）· Nacos 注册与配置中心（可选） |
| **AI** | Python 3.11 · FastAPI · OpenAI 兼容协议 · GLM / Qwen / 私有化 vLLM 多模型降级链 · 未配置模型时自动离线降级 · SQL 安全网关（sqlglot） |
| **存储** | PostgreSQL 16 + pgvector（HNSW 向量检索）· MinIO 对象存储（可选）· RocketMQ 事件总线（可选） |
| **工程** | GitHub Actions CI（后端 · 前端 · AI 网关 · 起栈冒烟与端到端）· Testcontainers · Playwright · Prometheus + Grafana + Alertmanager |

---

## 🚀 快速开始

当前版本 **v1.54.0**，变更说明见 [Releases](https://github.com/Shzyhao/OpenForge-PLM/releases)。

```bash
git clone https://github.com/Shzyhao/OpenForge-PLM.git
cd OpenForge-PLM

# 一键启动（PG 容器 + 11 个 Java 服务；无源码改动自动跳过构建）
./scripts/dev-up.sh
# PROFILE=mono ./scripts/dev-up.sh     # 最省：mono + gateway 两进程（实测 RSS 405MB）
# PROFILE=core ./scripts/dev-up.sh     # 瘦身：仅主链路（16GB 开发机推荐）
# NACOS=1 ./scripts/dev-up.sh          # 可选：Nacos 服务注册 + 配置中心
# EVENT_BUS=1 ./scripts/dev-up.sh      # 可选：RocketMQ 事件总线
# EXTRAS=1 ./scripts/dev-up.sh         # 可选：附加 MinIO 对象存储

# AI 网关与前端（另开终端）
cd ai && pip install -r requirements.txt && uvicorn gateway.main:app --port 8001
cd frontend && npm install && npm run dev   # http://localhost:5173

# 网关链路冒烟测试（登录 → 注册表自检 → 各业务域穿透）
./scripts/smoke.sh

# 停止
./scripts/dev-down.sh
```

> 首登：`admin`，初始密码默认 smoke-test-2026（可用环境变量 `ADMIN_INITIAL_PASSWORD` 按部署环境单独设置），首登强制改密。

---

## 📚 文档

| 文档 | 内容 |
|------|------|
| [架构文档](docs/OpenForge-架构文档.md) | 分层架构、C4 视图、低代码平台架构、部署 |
| [开发文档](docs/OpenForge-开发文档.md) | 功能规格、数据库设计、API 规范 |
| [二次开发指南](docs/OpenForge-二开指南.md) | 新服务接入、密钥轮换、扩展开发 |
| [部署约束](docs/OpenForge-部署约束.md) | **单实例语义与扩容前置改造矩阵**（扩容前必读） |
| [性能与容量画像](docs/OpenForge-性能与容量画像.md) | JVM / 连接池 / 缓存调优与自检清单 |

各功能的专项设计文档在 [`docs/`](docs/) 目录。

---

## 🤝 参与贡献

- **问题与想法**：欢迎提 Issue；
- **早期共建**：ERP/MES 连接器、连接器与插件生态、安装初始化向导、i18n、文档站与在线 Demo；
- **场景输入**：分享你所在行业的 PLM 痛点与流程样本，帮助打磨低代码模板库。

贡献流程见 [CONTRIBUTING](CONTRIBUTING.md)。

## 📄 License

采用 **Apache-2.0**（完整许可证文本见 [LICENSE](LICENSE)）：与主流生态兼容、含明确专利授权、对企业用户友好，同时保留双重许可（开源版 + 商业版增值模块）的演进空间。

---

<div align="center">

**OpenForge PLM** — *Open source PLM, forged with AI.*

</div>
