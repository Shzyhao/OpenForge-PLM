# 贡献指南 ｜ Contributing to OpenForge PLM

感谢你关注 OpenForge PLM！本文档说明如何参与贡献。应用主体与框架化路线截至 v1.20.0 的各版均已交付，最需要的是后续迭代方向的共建与场景输入。

## 🌿 分支模型

| 分支 | 用途 | 保护策略 |
|------|------|----------|
| `main` | 稳定版本，只接受来自 dev 的合并与发版 Tag | 禁止直接 push，需 PR + Review |
| `dev` | **开发主线**，所有初始开发信息先到这里 | 需 PR + CI 通过 |
| `feature/<module>-<topic>` | 功能分支，从 dev 切出，完成后 PR 回 dev | 个人工作区 |

```bash
# 典型工作流
git checkout dev
git pull
git checkout -b feature/auth-jwt
# ...开发...
git push -u origin feature/auth-jwt
# 然后在 GitHub 发起 PR: feature/auth-jwt → dev
```

## 📋 贡献类型

1. **设计评审**：对设计文档提出 Issue（架构、数据模型、AI 安全机制、流程引擎），标注 `design-review`；
2. **模块认领**：认领后续迭代方向（ERP/MES 连接器、Milvus 向量库、行业模板包等，见 Roadmap 与[框架化路线](docs/OpenForge-框架化路线.md)），在对应 Issue 下留言认领；
3. **代码贡献**：遵循下方规范；
4. **场景输入**：分享行业 PLM 痛点与流程样本，帮助打磨低代码模板库，标注 `use-case`。

## ✅ PR 验收标准（Loop Engineering 原则）

本项目的开发流程遵循[多智能体与 Loop Engineering 架构](docs/OpenForge-多智能体与LoopEngineering.md)中的验证原则，PR 必须：

- [ ] **验证器先行**：新功能附带测试（先写或同步写验收测试），无测试的 PR 不予合并；
- [ ] 确定性验证通过：编译零错、单测全绿、Lint 无高危（统一入口 `bash scripts/verify-all.sh`——重定向日志 + EXIT 汇总，防管道假绿）；
- [ ] 同步点检查通过：`bash scripts/check-syncpoints.sh`（新权限码/连接器类型/事件/服务/触发主题白名单五组对齐，见 [开发约定](docs/OpenForge-开发约定.md)）；动网关改动必须等 CI **stack-smoke** job 全绿（起栈冒烟合并门，v1.38.0 P0 回归教训）；
- [ ] 架构依赖规则不破坏（跨域禁止直读他域数据库等，见架构文档 6.3）；
- [ ] 提交信息符合 Conventional Commits（见下）；
- [ ] 涉及 AI/安全面的改动需额外说明权限影响。

## 📝 提交信息规范（Conventional Commits）

```
<type>(<scope>): <subject>

type: feat | fix | docs | refactor | test | chore | ci
scope: 模块名，如 auth / material / workflow / ai-gateway / docs
subject: 中文或英文一句话，祈使语气，不加句号

示例:
feat(auth): JWT 双令牌签发与刷新轮换
fix(workflow): 会签或签模式下任务完成事件丢失
docs(readme): 补充品牌指南
```

## 🛠️ 开发环境

- JDK 21 / Node 20+ / Python 3.11 / Docker
- 后端：Spring Boot 3.x；前端：React 18 + Vite；AI：FastAPI（OpenAI 兼容协议接入多模型）
- 本地依赖（PostgreSQL/Redis/MinIO 等）统一用 `docker-compose` 启动，一键脚本 `./scripts/dev-up.sh`

## ⚡ 性能自检（合并门）

每个 PR（含 Agent 提交）需按 PR 模板完成性能自检：内存结构上界、聚合下推数据库、
线程/连接池显式配置、调度值格式、前端分包、环境画像核对——条目与依据见
[性能与容量画像](docs/OpenForge-性能与容量画像.md) §6。违反导致资源泄漏或启动失败
的改动会被打回。

## 🤖 与智能体贡献者协作

本项目欢迎 AI 辅助开发，但约定：

- Agent 产出的提交必须打 `author=agent:<id>` 标注（Co-authored-by trailer）；
- Agent 提交与人类提交走**相同的 PR 验收标准**，无豁免；
- 合并主干、生产部署、权限配置三类操作永久人类门禁（详见 MAS 文档第 10 章）。

## 💬 讨论

- Issue：bug 报告与功能建议
- Discussions：设计讨论（推荐先讨论再写代码）

行为准则见 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。提交 PR 即表示你同意以 Apache-2.0 许可贡献代码。
