# OpenForge PLM 会话交接文档

> 最后更新：2026-12-06（**v1.48.0 已发版** · PR #165 merge cbd6605，tag 同 SHA；dev = main + 收口文档 + 本笔测试加固；工作区干净）｜ 本文档由 Agent 会话结束前写入，下个会话开始时先读本文件恢复上下文
> 顶部快照的版本/SHA/干净度等硬事实可用 `./scripts/handoff-snapshot.sh` 生成（防手写漂移），人只补候选与判停段

## 当前状态快照

| 维度 | 值 |
|------|-----|
| 最新发布版 | **v1.48.0**（契约层 e2e 扩面 10→13：编排画布主线建模 / 条件分支 / 失败策略；骨架首跑翻出并修复编排画布四处缺陷；独立审查两轮处置；PR #165 merge cbd6605，tag 同 SHA。前版 v1.47.0=契约层 e2e 扩面 8→10 + e2e 类型检查进 CI + BOM 页四处缺陷修复，PR #162 merge eb384ad） |
| dev 最新 | `8c9c2f1`（v1.48.0 发版后的收口文档；其父 `cbd6605` = origin/main = v1.48.0 tag 所在）+ 1 笔未随版发出的提交（本笔：三个重页面测试的超时预算加固 + 文档） |
| main vs dev | main = PR #165 merge `cbd6605`（v1.48.0 tag 所在）；dev 领先 2 笔（收口文档 + 测试加固），随下一版发出 |
| 工作区 | 干净；主栈在跑（mono，dev 库 `openforge`——发版前验证切过 scale-out，验完已恢复）。冒烟 `./scripts/smoke.sh`（10 业务域 + 连接器/触发/死信/审计 + **图纸域 6 断言，共 35 项**）；admin 初始密码可按部署环境单独设置（环境变量 `ADMIN_INITIAL_PASSWORD`，未设置沿用默认） |
| 全量测试 | **v1.48.0**：CI 四轮四 job 全绿（`bb25615` / `da09443` / 发版头 `f68a15e` 的 push 轮 + PR #165 的 pull_request 轮；CI 为全新库，e2e 13/13 + vitest 107）；全仓 verify 18 模块绿（CI Backend job 跑全 reactor `verify`）；真实栈 e2e 13/13（mono / scale-out 双形态）+ 四探针（smoke 35 / authz 21 / robustness 13 / v123 32，scale-out；冒烟另在 mono 与 CI 各跑通）；发版后在打 tag 的代码上对 mono 复跑 e2e 13/13；服务日志 ERROR=0；mono 栈 RSS：mono 272MB + 网关 194MB；docker-audit 全净（5 镜像 1.738GB）。收口提交 `8c9c2f1` 的 push 轮 Frontend job 红 1 条（`BomPage` 用例二次抖动——预算不足，非逻辑竞态；其余三 job 绿；处置见下一节末尾）：加固后本地未压载三个重页面 15/15 + vitest 全量 107/107（55.8s），压载（CPU 约 12 倍）下 `BomPage` 7/7；加固提交自身的 CI 以 GitHub Actions 为准（与文档同笔落盘，写不进自己的结果）。drawing DrawingIntegrationTest 4 + mono MonoSmoke **10 模块**为既有基线 |

## 2026-12-06 编排画布 e2e 批：契约层 e2e 扩面 10→13 + 编排画布缺陷修复（已随 v1.48.0 发版 · PR #165）

**状态：已随 v1.48.0 发版**（PR #165 merge `cbd6605`，tag 同 SHA；main 树对象与 dev 验证头 `f68a15e` 相等）。共 7 笔提交——`653b474` 修复 / `225462d` 测试与 CI / `bb25615` 文档收口 + 后端两处过时类注释 / `da09443` CI 结果补记 / `f68a15e` README 对齐，基线 v1.47.0 `eb384ad`（另 2 笔为 v1.47.0 收口文档 `2ebb346` 与 vitest 等待上限加固 `8353485`）。三项待拍板问题未登记 issue（用户 2026-12-06 决定；描述见「下一步」A 组）。范围在前端与 e2e；后端只订正了两处过时的类注释（`ChainExecutor` / `ChainSpecs` 里「branches 引擎忽略」），无行为改动。这是「下一步」C 组首项（编排画布 e2e）的落地——编排画布（含 v1.18 的分支可视化）自交付以来只有一次人工浏览器巡检、自动化覆盖为零，三条路径首跑翻出五处缺陷：四处已修、一处要动后端契约，待拍板。**界面行为变化**（已写进 Release 说明）：新增步骤节点以 key 作显示名 · 步骤类型下拉只保留 HTTP / JDBC 两型 · 画布有未保存修改时「整链试运行」先弹确认「保存并试运行」· 步骤面板提示常驻。

| 项 | 内容 |
|---|---|
| 骨架11 `orchestration.e2e.ts` 主线建模 | 新建编排链（骨架：开始 → s1 → 结束）→ 新增步骤 → 主线连线即执行顺序 → 未连入主线的步骤保存被拦（页面拦截且不发请求）→ 步骤面板配置并「应用到步骤」（重开节点回显）→ 保存出的链 spec（主线序 steps、每步 v1 单步 spec、无 branches）→ 重开回填成同一张图 → 整链试运行 → 步骤日志（steps_json 逐步摘要）；画布有未保存修改时「整链试运行」的两条分支（取消什么都不发生 / 存不下回到画布，均不发请求）；试运行弹窗刚打开时按 Esc 不关画布 |
| 骨架12 条件分支 | 自动布局排开新增节点 → 主线 s1→s2→s3 → 橙色锚点拖到「结束」被拒（分支只能指向步骤）→ 拖到 s3 填 SpEL → 保存出的 branches → 重开回显 → 两轮试运行（命中 `[s1,s3]` / 未命中沿主线 `[s1,s2,s3]`，以回显服务收到的出站序与 steps_json 双重锚定）→ 连线抽屉改表达式后同一入参改走另一条路 → 发布 → 正式调用 → 日志 API 1 + MANUAL 3 → 已发布链的画布改动后试运行被提示「先停用」；别处停用而本页列表未刷新时照常走保存确认 |
| 骨架13 失败策略 | s1 指向必然连不上的地址（先占端口再放掉）→ 默认失败即停（没有第二次出站）→ 勾选「本步失败时继续执行后续步骤」→ 改了又还原（勾选再取消）不算未保存修改、试运行直接进 → 画布有未保存修改时点「整链试运行」弹「保存并试运行」→ 保存后 s2 照跑并成功出站、整体仍记 FAILED；经确认框打开的试运行弹窗关闭后焦点回到画布按钮 |
| 上游输出传参的钉法 | 回显服务响应体回带请求路径与解析后的请求体；下游步骤请求体写 `{{steps.s1.body.path}}`，断言第二次出站体里带着第一次响应的 path——「画布 FlowDef → flowToChain → ChainExecutor → 各步出站请求」只有拼起来才验得出 |
| 画布可驱动性（原候选的前置疑问） | **可以驱动**：`FlowDesigner` 的指针交互对 Playwright 真实指针事件正常响应，无需 `evaluate` 程序化点击。节点本体 / 连线锚点 / 分支锚点 / 连线都能从 DOM 精确定位；两个时序坑（开合动画期间包围盒被缩放、关抽屉后遮罩还在淡出）见工程约定 13 |

| 缺陷 | 核实（真实栈复现） | 处置 |
|---|---|---|
| A 新增步骤节点一律显示「步骤」 | 属实：三个新节点全叫「步骤」，分支弹窗只写「目标：步骤」；保存重开后又变成 key | **已修**：STEP 新增即以 key 作显示名（`NodeBehavior.defaults` 增 `id` 入参） |
| B 步骤类型下拉给 5 项，后端只认 2 项 | 属实：选「邮件通知（SMTP）」填完保存 → 6006「链内仅 HTTP_REST / JDBC_READONLY」 | **已修**：下拉收窄到两型（三个死选项本来无一能存上，不损失已有能力）；「链内要不要支持通知类步骤」待拍板 |
| C 未保存就「整链试运行」 | 属实：画布已改指向 `/unsaved`，试运行打的是上次保存的 `/saved`，界面照样 SUCCESS | **已修**：进入画布时记链快照（按「将落库的链 spec」比对，改了又还原不算），有未保存修改 → 确认框「保存并试运行」（原 `saveChain` 拆成落库 `persistChain` + 收尾；已发布链的改动存不上，直接提示先停用） |
| D 节点改名保存后丢失 | 属实：「节点名称」改成「校验订单」→ 保存 → 重开变回 `s1`；key 在界面上也不可改 | **未修**：要动后端 spec 契约（步骤带显示名），待拍板（见「下一步」A 组） |
| E 面板改动不点「应用到步骤」直接关抽屉即丢 | 属实：改 URL → 关抽屉 → 重开是占位值；骨架自带的 s1（占位 spec 非空）没有任何提示 | 提示改常驻（纯文案，不改行为）；「关抽屉自动应用 / 有未应用修改先确认」待拍板 |

验证：e2e 全量 13/13（最终树；新三条本机约 16 / 24 / 14 秒，另连跑三轮全绿 ×4）；**钉子有效性**——逐项撤掉修复、各跑对应用例，均只在对应断言翻红，恢复后源文件按字节核对一致（首轮四处：骨架11 步骤类型多 3 项 / 骨架12「目标：步骤」/ 骨架13 确认框不出现；两轮审查处置的各处同理逐项验证）；vitest 107/107（原 103；新增 `flow/nodeTypes.test.ts` 2 条 + `flow/propertyPanels.test.tsx` 2 条，换回修复前代码 3 条翻红）；build（最后一次 src / 测试文件改动之后）、`typecheck:e2e`、`check-syncpoints`；冒烟 35/0；工作流设计器浏览器回归（共用 `FlowDesigner`，新增审批 / 条件节点行为不变）。本会话建的 e2e 链在 dev 库全部已软删（用例内清理 + `finally` 兜底，含钉子验证时故意翻红的各轮）。

**发版验证**：CI 四轮四 job 全绿（`bb25615` / `da09443` 的 push 轮、发版头 `f68a15e` 的 push 轮、PR #165 的 pull_request 轮），CI 为全新库——e2e 13/13，新三条 14.1 / 22.9 / 12.9 秒（与本机 16 / 24 / 14 秒相当，单测上限 90 秒，余量充足），冒烟 35 + authz 21 同轮通过。**scale-out（full 11 服务，`SKIP_BUILD=1` 复用现有 jar）**：冒烟 35/0（重启前后各一次）+ authz 21/0 + v123 32/0 + robustness 13/0（重启段保持 full 形态）+ e2e 13/13（新三条 14.3 / 24.2 / 14.3 秒）。发版后在打 tag 的代码上对 mono 栈复跑 e2e 13/13；服务日志 ERROR=0。全仓 `mvn verify`：本批后端仅两处注释改动，未在本地重打包，以 CI Backend job（全 reactor `verify`）为准。v123 / robustness 探针未在本地 mono 复跑（scale-out 上全绿）。

**独立审查（debug-coder）**——首轮：阻塞 0 / 高 0 / 中 0 / 低 4，另有两条顺带发现的旧问题；八项重点核查（前后端契约 / 未保存检测 / 确认框闭包 / 重构等价性 / A 的影响面 / 权限 / e2e 稳定性假设 / 完整度）未发现问题，并确认 D 的判断准确（`flowToChain` 不写 name、`normalize` 按白名单落字段、节点 id 只读）。审查项逐条核实后处置如下。

| 审查项 | 核实 | 处置 |
|---|---|---|
| 「改了又还原」被误判为有未保存修改（勾选再取消 / 表达式填了再清空 / 清空节点名称） | 属实：画布的 JSON 变了而落库的 spec 没变 | 未保存检测改为按「将落库的链 spec」比对（`chainSnapshot`） |
| 保存请求在途时按 Esc / 点取消：确认框关了，保存照常落库，试运行弹窗照样弹出 | 属实（antd 确认框的取消与 Esc 不看确定键的加载态） | 静态 `Modal.confirm` 换成受控确认框，保存在途时禁用取消 / 关闭 / Esc |
| 已发布链的画布有改动后「整链试运行」走进死路 | 属实（后端对已发布连接器的更新一律拒绝，须先停用） | 已发布链有未保存修改时直接提示「先停用」，不弹保存确认 |
| 确认框的取消 / 存不下两条分支没有自动化覆盖 | 属实（单测把 `FlowDesigner` 整个打桩，弄不脏画布） | 骨架11 补这两条分支 |
| 顺带：保存在途时点「整链试运行」，画布关闭后试运行弹窗成为孤儿（「执行」静默无反应） | 属实（旧问题） | 保存在途时「整链试运行」禁用 |
| 顺带：后端两处类注释「branches 引擎忽略」已过时 | 属实（旧问题） | 订正 |

二轮（聚焦上表处置的增量）：阻塞 0 / 高 0 / 中 0 / 低 2；五项核查确认首轮问题已消除——`chainSnapshot` 无漏判（内存打包 `orchestration.ts` 实跑：改显示名 / 勾选再取消 / 表达式填再清判等，拖动步骤 / 改 URL / 改分支目标判脏；`invalid:` 前缀与合法快照永不相等）、已停用链可保存并试运行、鼠标路径已无孤儿弹窗。审查者并纠正了提问里的一个错误前提：这个版本的 antd `<Modal>` 不因 `onOk` 返回 Promise 自动关框（自动关闭只在函数式 `useModal` / `ActionButton` 里），所以两条路径上的显式关闭都必须有——现都有。二轮的两项核实后处置如下。

| 审查项（二轮） | 核实 | 处置 |
|---|---|---|
| 「已发布」判断用的是进画布时的列表行快照：`openChainEditor` 取回了最新详情，存进 `chainConn` 的却是旧列表行 | 属实：别处刚把链停用、本页列表未刷新时，仍被提示「已发布」 | `setChainConn(detail)`——状态与保存时带回的名称都以最新详情为准 |
| 键盘焦点时序：弹窗库要等入场动画结束才把焦点移进弹窗，关闭时把焦点还给「打开前的元素」——试运行弹窗刚打开的约 0.3 秒里 Esc 关掉的是底下的画布；经确认框打开的试运行弹窗关闭后，焦点被还给那时还在离场的确认框确定键而落空（审查者读 rc-dialog 源码得出，未实测） | 属实：真实浏览器里去掉修复后，关闭弹窗时焦点元素为空（落到页面本体） | 画布在确认框 / 试运行弹窗开着时不响应关闭；试运行弹窗关闭后把焦点还给画布页脚按钮 |

（「焦点归还」的钉子最初放在直接点按钮打开的弹窗上——那条路径本来就没问题，撤掉修复照样绿；挪到确认框路径、并把断言从「页面文字里包含」收紧为「焦点元素所在按钮就是它」之后才钉住。）

**收口后 CI 实锤（dev `8c9c2f1` 那轮，纯文档提交）**：vitest 1 failed / 106 passed——`BomPage.test.tsx`「展开树随数据自动展开」**第二次抖动**（第一次在 v1.47.0 收口后，当时把等待上限放宽到 15s）。这次的表现是第二个 `waitFor` 等满 15s，树仍是第一次查询的数据；main 上合并后的那一轮（`cbd6605`）是绿的，发出去的版本不受影响。先核后修：读组件确认 `query()` 三路并发落定后同批 `setState`、逻辑上无竞态；antd Button 的 loading 态在 `useLayoutEffect` 里同步复位，「点击被吞」不成立；带诊断的探针在本机 CPU 过载约 12 倍下照样走通（`get` 调用 2 次、按钮 loading 正常起落、树节点 2→3），但一次 `waitFor` 阶段要 13.5s（15s 上限的 90%）、整条用例 51s（30s 用例超时的 170%）——**纯预算问题**：上一轮只放宽了等待上限、没动用例超时，且两个数都是估的。处置：三个重页面测试文件（`BomPage` / `ChangePage` / `DrawingPage`）等待上限 15s→30s、重用例超时统一 120s（其中 `ChangePage` / `DrawingPage` 各有 3 条用例超时也是 15s，一次慢等待就吃光整条用例的预算）。验证：未压载 15/15、全量 107/107，耗时不变（等待一满足即返回）；同样压载下 `BomPage` 7/7，单条 3.4~93s（最慢那条在旧的 30s 下必挂）。同类隐患在其他重页面（Integration / Material 等）仍在——它们的用例超时与等待上限同样没按实测定，抖动再现时照此办理（先压载量出实际耗时，再定预算）。

## 2026-12-04~06 e2e 10 路径批：契约层 e2e 扩面 8→10 + e2e 类型检查进 CI + BOM 页缺陷修复（已随 v1.47.0 发版 · PR #162；#163 已关闭）

发版：v1.47.0（PR #162 merge `eb384ad`，tag 同 SHA；main 树对象与 dev 验证头 `9466b82` 相等）。共 7 笔提交——`7b02972` 修复 / `a7b6995` 测试与 CI / `8374943` 文档 / `9cf906b` 审查订正 / `d024ef8` 审查遗留处置 / `9466b82` README 对齐，基线 v1.46.0 `180a122`（另 1 笔为 v1.46.0 收口文档 `5ab13e2`）。BOM 页四处缺陷登记 #163 并随版关闭；对象建模页缺陷登记 #164（未修）。

| 项 | 内容 |
|---|---|
| e2e 类型检查进 CI | `@types/node@20` devDependency + `frontend/e2e/tsconfig.json` + `npm run typecheck:e2e`；CI Frontend job 在 vitest 后加一步（负向自检过） |
| 骨架9 `bom.e2e.ts` | BOM 行管理：加行 → 重复子件被拒 → 替代组（两行同时展开）→ 发布态只读 → 升版深拷贝 → 版本对比。BOM 页没有新建/提交发布/对比的界面，这三步经带登录令牌的 API 造数并交叉核对 |
| 骨架10 `metadata.e2e.ts` | 低代码建模：建对象 → DDL 预览 → 发布 → 动态数据新建/编辑/过滤/排序/软删除。**固定对象键 `e2e_device` + 按状态续跑**（发布即真实建表、建权限点、注册菜单模块，且没有删除入口——唯一后缀会让本地库每轮多一份清不掉的残留；CI 每轮全新库走全链） |
| 公共助手 | `okData`/`pickOption` 迁入 `e2e/helpers.ts`；新增 `authHeaders`/`apiData`/`searchAndPick`；下拉按输入框的 `aria-controls` 认准本次打开的那个（连选时旧下拉的收起动画会误中） |
| BomPage 缺陷修复（骨架9 首跑翻红，先核后修） | **P1** 行展开区的替代件表单与编辑弹窗共用页面级同一个表单实例——多行同时展开时任一面板的提交落到最后挂载的行（A 行加的替代件写进 B 行），面板间已选值串显（修：抽 `SubstitutePanel`，每行各持表单）；**P2** 行/替代组变更与升版后只刷新行清单，「BOM 展开」树停在旧结构（修：一并刷新）；**P2** 树 `defaultExpandAll` 只在首次挂载生效，新节点与再次查询的多层结构默认收起（修：受控展开）；**P3** BOM ID 输入框非受控，升版后仍显示旧 id。顺带：各表单加 `name` 作字段 id 前缀。全仓扫描，共用表单实例仅此一处 |
| 回归钉子 | `BomPage.test.tsx` +4（换回修复前代码 4 条全部翻红，修复后 5/5） |
| 文档与 CI | 开发约定：前端约定增「表单实例随组件实例走」、测试约定增 5 条 e2e 经验；本文件「按 PR 序」总表补 #147~#160；CI e2e 步骤名改 10 路径 |
| 审查遗留处置（2026-12-06） | BOM/变更/图纸三页远程搜索请求序号守卫 + 钉子 3 条；骨架10 续跑不再假设固定对象在列表首页 + 发布前字段集核对；升版防重入特征测试；变更/图纸页既有页面渲染用例补 15s 超时（全量并行下 5s 默认超时实锤）；开发约定增 4 条（前端 2 + 测试 2） |

验证：e2e 10/10 ×3（mono 开发栈 / scale-out 11 服务 / 全新库仿真——临时库 + 侧端口 mono 8091·网关 18080，验过骨架10 首建→发布分支；临时库与侧栈已清）；vitest 99/99（原 95）；build、`typecheck:e2e`、`check-syncpoints` 全绿；四探针全绿（smoke 35/0、authz 21/0、v123 32/0、robustness 13/0）。
审查遗留处置后复跑（2026-12-06）：vitest 103/103；e2e 10/10（mono 开发栈）；build（最后一次 src/测试文件改动之后）、`typecheck:e2e`；冒烟 35/0。authz/v123/robustness 三探针未在本地复跑——本批只动前端与 e2e；其中 authz 由发版前 CI stack-smoke job 覆盖（`d024ef8`、`9466b82` 两轮 push 与 PR #162 的 pull_request 轮四 job 全绿，含 smoke 35 + authz 21 + e2e 10 路径），v123/robustness 仍以 e2e 扩面提交上的结果为准。

收口后 CI 实锤（dev `2ebb346` 那轮）：vitest 抖动 1 次——`BomPage.test.tsx`「展开树随数据自动展开」的 `waitFor` 走 RTL 默认 1s，CI 慢机上再次查询后的树重渲染没赶上；重跑即过，同一份代码此前三轮全绿。加固：`BomPage` / `ChangePage` / `DrawingPage` 三个测试文件顶部 `configure({ asyncUtilTimeout: 15000 })`（偏重的 antd 页面，`findBy`/`waitFor` 默认 1s 太紧）。同类隐患在其他重页面（Integration / Material 等）仍在，抖动再现可考虑在 `src/test/setup.ts` 全局放宽。（**v1.48.0 收口后同一条用例又抖 1 次**：根因是预算贴边而非逻辑竞态——上一轮只放宽了等待上限、没动用例超时；现已按实测重定，见下方「编排画布 e2e 批」一节末尾。）

待用户拍板的事项见「下一步」A 组。

**独立审查（debug-coder）：阻塞 1 / 低 3——阻塞项与文档计数已处置，见其后的审查订正提交；其余四项 2026-12-06 逐项核实并处置（先核后修）**。阻塞项：新增单测的夹具缺字段，`tsc -b` 报错而 vitest 全绿（写完单测后没有重跑 build；已订正并复跑 build 绿）。

| 审查遗留项 | 核实 | 处置 |
|---|---|---|
| 远程搜索请求竞态 | **属实**，且不止一处：`BomPage.PartSelect`、`ChangePage.PartSelectorForChange`、`DrawingPage.loadParts` 三处同款——聚焦/首屏与每次输入各发一次请求，先发的慢响应回来会覆盖后发请求的选项 | 请求序号守卫，序号落后的响应丢弃；钉子 3 条（换回修复前代码全部翻红） |
| 「升版连点会生成两份新草稿」 | **不成立**：`onConfirm` 直接接 async 的 `submitRevise`，antd `ActionButton` 拿到返回的 Promise 后在它结束前忽略后续「确定」点击、保持确认框不关。防重一直在，只是藏在组件库内部 | 生产代码未改；补特征测试钉住这个隐性前提（把接线改成 `() => void submitRevise()` 即翻红）；约定入册 |
| 骨架10 续跑假定固定对象在列表首页 | **属实**：对象列表按 id 倒序，页面只取最新 50 条做 15 条客户端分页、没有搜索，每多一个新对象固定对象就下沉一位 | 接口侧逐页翻到底再找，界面侧翻到它所在的那一页；行定位改精确匹配首列 |
| 字段集不符的旧草稿到发布之后才失败 | **属实**：DDL 预览只断言「包含预期列」，多出来的列发现不了 | 发布前拉详情核对字段集与用例完全相等，不等即带着处置指引中止 |

仿真验证（临时库 + 标准端口起栈——`dev-down` 后 `PG_DB=<临时库> PROFILE=mono dev-up`，比侧端口省去网关/模块地址改写；验完即删）：全新库全链通过；固定对象沉到列表第二页时旧版文件即挂、新版通过；跌出页面前 50 条且位于接口第 2 页时带指引明确失败（接口翻页查找生效、未做任何不可逆操作）；多一个字段的旧草稿在发布之前被拦下，对象保持草稿、未建表；草稿按指引改回后重跑通过。对照组：旧版文件在同一场景下**先完成发布**（表已建出）才在动态数据阶段失败。

顺带发现的产品缺陷（未修，已登记 #164）：**对象建模页只加载最新 50 个对象，没有搜索也没有服务端翻页**——已发布对象永久留存，较早的草稿一旦跌出前 50 条在界面上就不可达（无法编辑、无法发布）。

## 2026-12-04 e2e 扩面批：文档/连接器模板流 + 「从模板新建」链路修复（已随 v1.46.0 发版 · PR #160；#161 已关闭）

上轮遗留的 e2e 扩面两项落地（骨架7 文档域、骨架8 集成编排器「从模板新建」全链）。**骨架8 首跑即在 v1.45 构建上翻红出五处缺陷**——全部真栈/探针取证后修复（先核后修），各带回归钉子：

| # | 缺陷 | 层 | 修复 | 钉子 |
|---|---|---|---|---|
| 1 | 新建连接器填完连接参数后，切换触发方式/输入触发参数，面板已填内容被**整体清空**（表单初始化按 `spec` 对象身份键控，新建态每次渲染传新 `{}`） | 前端 | `ConnectorConfigPanel` 按 spec 内容键控（编排画布步骤面板的同款隐患一并消除） | 面板单测 + 骨架8 |
| 2 | 「从模板新建」预填从未进表单（v1.38 只修了 stale-closure，新建态面板 `spec` 恒 `{}`） | 前端 | 面板接收 `draft.spec`；无模板类型回落 `{}` | 页面单测×2 + 骨架8 |
| 3 | HTTP 连接器 POST 出站体多一层 `body` 包裹（设计文档/页面写 `requestTemplate.body`，后端把整个 map 当模板；旧断言 `contains` 没钉住外层） | 前后端契约 | `HttpRestConnector.bodyTemplateOf`：`body` 为唯一键时取 body，其余扁平形态整体即模板 | 集成测试精确体断言×2 + 单测×3 + 骨架8 回显服务 |
| 4 | 后端四个内置模板缺 `parameterSchema`，过不了自身的占位符闭包校验（保存即 6006） | 后端 | 模板补 `parameterSchema`；HTTP 模板改 body 包裹形状；SMTP 模板 587+STARTTLS（连接器无隐式 TLS）；模板键序确定（`Map.of` 迭代序每 JVM 实例随机） | `ConnectorSpecsTest` 模板合法性/形状/键序 |
| 5 | 订阅主题下拉缺 `openforge-notify`（后端白名单 9 主题、前端 8 个）——站外渠道触发在 UI 选不到 | 前端 | `EVENT_TOPICS` 补齐；`check-syncpoints.sh` 新增第 5 项「触发主题白名单四处六份对齐」（任一来源解析不出清单即判失败，防假绿） | 骨架8（选 openforge-notify/notify.created）+ 脚本负向自检 |

连带：面板 `requestTemplate` 回读兼容扁平形态、GET 不携带请求体模板；执行弹窗文案更正（试运行计日志 trigger=MANUAL）；e2e 公共 `login` 抽到 `e2e/helpers.ts`；设计文档 §4.1 的 HTTP 示例对齐实现（`endpoint` 包裹层从未实现）并补 `requestTemplate` 取值规则与**存量连接器出站体变更的排查 SQL**。

**探针与脚本**：
- `robustness-probe.sh`：burst 段原硬编码 `localhost:8081`（mono 下必现 `delta=0`），重启段原不带 `PROFILE` 调 `dev-up`（把 mono 栈换成 full 11 服务）——**此前登记的「探针链负载后首跑波动」真因即此**，已更正；修后 mono 首跑 13/13。
- `dev-up.sh`：mono 形态默认连接池 2→8（对齐 yml 默认值与 CI）。**#138 量化证据**：ECR 创建需 3 条连接同时在场（变更事务 → 回环启动流程 → 提交后通知回环），默认池 2 的 mono 栈上发起变更单 6/6 必现失败（10s 超时），且变更单回滚而流程实例已提交——留 RUNNING 孤儿实例与「变更评审」待办（与原登记「事务回滚、无脏数据」不符）。冒烟的变更域断言只打 `GET /changes/stats`，从未覆盖创建路径。根修维持判停，重启条件已满足，待拍板。

**验证**：全仓 verify；vitest 95（原 88）；build；e2e 8 路径——mono 多轮 8/8、**scale-out（full 11 服务）8/8**、默认起栈 8/8、探针重启后 8/8；四探针全绿（smoke 35 / authz 21 / robustness 13 / v123 32）；`check-syncpoints` 五项全过；CI 四 job 全绿（dev 与 PR #160 各一轮）。debug-coder 审查两轮（一轮 P2×2/P3×8、二轮 P2×1/P3×5，全处置）。

**发版与登记**：v1.46.0（PR #160 merge 180a122，tag 同 SHA，main 内容与 dev 验证头 bd2c5a6 树对象一致）；五处缺陷登记 #161 并随版关闭；#138 量化证据已评论至该 issue（根修未动，待拍板）；⚠ 行为变更已写入 Release 说明、PR 正文与设计文档 §4.1。

## 2026-12-04 P3 清扫批（已随 v1.45.0 发版 · PR #159）

全域审查 P3 确定项清扫：CRON 秒位按实际命中数拒绝（覆盖 */1、*/01、0/1、0-59 等价写法；非法秒位统一交 CronExpression 拒绝）· 分页 clamp×4（pageSize 负数/超大值全表返回防线）· 初始密码 Math.random→crypto 随机×2 · client.ts 响应体读取超时显式文案（safePayload 区分读取异常与非 JSON 体——notification mock 缺 text 的 TypeError 仍走兜底，审查 P2 判定收窄）· **ErrorBoundary 全站**（propertyPanels 导入面白屏实纱兜底：非 Error throw 包装+重试渲染按钮）· material transition 返回对象与库对齐（updatedAt 刷新+internal 不再置空 updated_by）· Email TOFU 窗口登记。debug-coder 审查 P2×1/P3×3 全处置。验证：全仓 verify 绿+CI 四 job+四探针全绿。

## 2026-12-04 全域审查修复批（已随 v1.44.0 发版 · PR #158；#151~#157 已关闭）

运行时四探针实锤（smoke 35/0+authz 21/0+v123 29/33 委托链 3 败）+ 四分域并行代码审查（connector+gateway/material+change/ai+knowledge+metadata+project/frontend+scripts），P0×2/P1×8/P2×30+/P3×30+ 全量登记（#151~#157）与三批修复+debug-coder 二轮复审（P1×3/P2×1 全处置——认领条件补 apply_state/JDBC 剥离豁免残留与大写键/EXPIRING_SOON 拆态/凭据段门控回改）。运行时回归：全仓 verify 绿+CI 四 job（e2e 6/6）+四探针全绿（v123 委托链回绿 32/32；robustness 负载后首跑波动登记观察——**2026-12-04 更正：真因是探针自身缺陷，见上节 e2e 扩面批**）。审查原始 findings 详见各 issue 正文；**委托权限语义修复=方案 a（本人数据端点豁免）**，语义变更需同步骨架6 断言。

## 2026-12-03 协作 e2e + 契约快照批（已随 v1.43.0 发版 · PR #150）

「下一步」工程候选两项落地：

1. **e2e 扩面**（frontend/e2e/collaboration.e2e.ts）：骨架5 审批通知闭环（task.created 待办通知→办理→task.completed 进展通知→已读，通知行锚=流程实例 #id 防历史同名掩盖）；骨架6 审批委托 CRUD+跨用户语义钉住（**现状语义：candidate 任务不进委托收件箱，委托仅覆盖已领取任务**——对照任务+agent my-tasks API 空数组断言钉住，语义变更即翻红）。Seed 扩展 e2e-agent 用户（绑 ENGINEER、密码哈希含 password_updated_at）。
2. **契约层回归扩面**：scripts/contract-snapshot.sh 真栈抓 6 端点响应入库 frontend/src/test/contract/*.json + contract.test.ts 断言页面关键字段 ⊆ 真栈形状（"页面 mock 自造形状 vs 真实形状"漂移防线；fixtures 形状变化先红→刷新快照→适配页面→入库）。
3. debug-coder 审查 P1×1（委托语义断言恒真→对照任务重写）/P2×3/P3×5 全处置（撤销循环精确递减、agent 密码 EXPIRED 态修复、通知锚定、快照原子写+traceId 剥离、脚本执行位）。
4. 验证：全仓 verify 绿 + CI 四 job 全绿（e2e 6/6=29.6s）+ 本地 openfresh 全新库仿真多轮。

## 2026-12-03 MinIO 接线补齐批（已随 v1.42.0 发版 · PR #149）

「下一步」清单里唯一可自主推进项的落地。探底发现"灰度就绪"实为不可用（连接参数全缺）+ prod minio-init 既有缺陷（自动建桶从未能工作）。

1. **接线补齐**：prod compose 透传六连接键（fail-fast 语义）+ .env.example 样例 + dev-up `EXTRAS=1` 实现（此前只有注释没有代码）。
2. **双域 IT 外部端点直连**：`*MinioStorageTest` 改制（开关先短路→健康探测→自建桶回收），补 drawing 域缺口；Testcontainers 新版 Docker Desktop npipe 400 伪装层实纱绕行；doc pom Testcontainers 三件套退役。
3. **阻塞登记**：真容器端到端验证待镜像恢复（部署约束 §2 一键补验命令已修正为可执行形态）。
4. debug-coder 审查 P1×1/P2×3 + 顺带 prod minio-init 缺陷全处置。验证：全仓 verify 绿 + CI 四 job 全绿（rerun 过 Central 429 漂移）。

## 2026-12-02 契约层 e2e 批（已随 v1.41.0 发版 · PR #148；#144 已关闭）

Playwright 四骨架路径（登录/物料取号/ECR 审批闭环/回收站往返）进 CI stack-smoke job，补"前端拼装层"机器回归（2026-11-24 审查 10 项高严重度契约缺陷的盲区类型）。细节与实纱：frontend/e2e/skeleton.e2e.ts、`docs/OpenForge-开发约定.md`。

1. **附带真 P1 修复 V37__admin_role_binding.sql**：V2 种子只建角色未绑 admin，新装 admin roles()=[] → myTasks 候选匹配落空 → 审批人看不到待办（审批流对新装不可用）；SUPER 短路掩盖管理面、陈库手工绑定行掩盖缺陷。幂等迁移，存量库零影响，顺带补齐三处同族空角色消费缺口。
2. **CI 池参数**：stack-smoke 起栈 HIKARI_MAX_POOL=8——dev 默认 2（单人画像）在 CI 单 mono 扛 smoke+authz+e2e 时放大事务内回环 30s 超时窗口（#138 观察项的首个真实触发记录；根修仍是 outbox 化命令，维持判停）。
3. **本地仿真法**：侧端口（mono:8091/gateway:18080）+ PG_DB 指新库 + 环境变量种子——全新库类缺陷分钟级定位，比 CI 迭代快 20 倍。
4. debug-coder 审查 P1×2/P2×2/P3×1 全处置。

发版提醒：本批已随 **v1.41.0** 发版（PR #148，merge b10acd4）。

## 2026-11-30 流程工具化批（已随 v1.40.0 发版 · PR #147）

用户批准的流程优化全量落地（细节与实纱见 docs/OpenForge-开发约定.md 与仓库 Issues）：

1. **CI 起栈冒烟门**（ci.yml 第 4 job）：dev-up `PROFILE=mono` 起 mono+gateway → smoke 35 + authz-probe 21 断言 → 失败 dump 服务日志。防 v1.38.0 式"编译/单测不起栈"P0；单 job 成本 ≈1 分钟。
2. **四脚本**：`verify-all.sh`（统一验证入口，防管道假绿）、`release.sh`（发版六子命令：SHA 锚定核验/ls-remote 双确认/502 退避/gh 幂等检测/README 版本检查内置）、`check-syncpoints.sh`（四组同步点交叉检查，`--strict` 可挂 CI——首跑实抓 prometheus 三 job 盲区已补）、`handoff-snapshot.sh`（交接事实段生成）。
3. **docs/OpenForge-开发约定.md** 入册 + CONTRIBUTING/PR 模板对齐（18 模块/35 断言基线）+ 审查发现 issue 模板。
4. **判停/观察/门控项 issue 化**：#138 mono 事务内回环、#139 ECR 惰性回流、#140 BomLine.attrs、#141 跨 BOM 并发、#142 已发布 BOM 父件、#143 后端幂等键、#144 Playwright 契约层 e2e（中期候选）、#145 外部条件门控汇总、#146 emit 无消费事件（connector.published/change.closed，TTL 兜底判停）。
5. **独立审查与修复**：debug-coder 审查 P0×2（全仓脚本无执行位 CI 必挂/dev-up 干净检出静默崩）+ P2×5 + P3×7 全处置；CI 首跑连抓三个全新库探针假设缺陷（sys_tenant 无种子撞 v1.35 登录租户校验、part_category 零种子撞靶标制造、psql RETURNING 标签行污染 id）——**本地全新库仿真法**（侧端口 + PG_DB 指新库 + 探针 sed 副本）分钟级定位，比 CI 迭代快 20 倍。

发版提醒：本批随下一功能批一起发版即可（工具批单独发 v1.40.0 亦可）；发版走 `./scripts/release.sh` 六步（preflight→merge→tag→release→backfill）。

## 专项任务处理记录（2026-11-24 登记，2026-11-28 完成，已发版 v1.34.0 · PR #132）

> 用户 2026-11-24 登记的两项专项任务已在专项会话处理完毕（截图复核此前已闭环）。以下为脱敏摘要；现状细节与敏感信息由 Agent 项目记忆承载，不写入本公开文档。

1. **管理员密码独立设置（完成）**：管理员初始密码可按部署环境单独设置——环境变量 `ADMIN_INITIAL_PASSWORD` 或配置项 `openforge.security.admin-initial-password`（支持 Nacos 远程配置），未设置时沿用原默认值；仍以哈希形式存 `sys_user.password_hash`，首登强制改密保留，初始密码明文不再打印启动日志。冒烟/探针四脚本（smoke/authz-probe/v123-probe/robustness-probe）改为读环境变量，README、dev-up.sh、连接器长任务书同步更新。
2. **邮箱改造（完成）**：仓库 `CODE_OF_CONDUCT.md` 举报联系方式改为 GitHub 渠道（@Shzyhao，不再公开个人邮箱）；系统内新增联系邮箱自助接口 `PUT /api/v1/users/me`（登录即可，本人数据自助维护），`GET /users/me` 响应增加 email 字段；邮箱格式全链路校验（创建/注册 DTO `@Email`、管理员编辑与自助设置服务层校验、前端表单校验）；前端新增「设置/修改邮箱」入口（EmailModal + 用户菜单）。git 提交身份已改用 GitHub 隐私邮箱，全部提交历史已重写并强推（旧 SHA 全部失效，需重新克隆；旧 PR 引用的提交由平台逐步回收）。

另见下方「2026-11-28 审查修复批次」节（v1.35.0）。
3. **独立审查收口（2026-11-28）**：debug-coder 审查确认功能无阻塞问题，四处收口修复已落盘——mono/生产部署路径补齐 `ADMIN_INITIAL_PASSWORD` 透传（mono fat jar 遮蔽 auth 的 application.yml：mono yml、docker-compose.prod.yml、.env.example、helm values+helpers 四处补键）；邮箱格式校验口径统一（创建/注册并入服务层校验并加 128 字符上限）；补 AdminBootstrap/UserAdminService/EmailModal 测试用例 8 例；backend/README 登录说明修正。mono 路径经空库实纱验证（显式密码登录成功/默认密码拒绝/日志无明文）。

## 2026-11-28 审查修复批次（批一+批二，已发版 v1.35.0 · PR #133）

## 批三（2026-11-28 收口，已发版 v1.36.0 · PR #134）：物料编码分类码段 + 提交人回避开关

## 审查遗留 4 项复核修复（2026-11-28，已发版 v1.37.0 · PR #135）

## 问题清单清扫批（2026-11-28，已发版 v1.38.0 · PR #136）：登记在案的中小缺陷

## 五域审查遗留清单全量修复 + 独立审查收口（2026-11-29/30，已发版 v1.39.0 · PR #137）

> 五域子代理审查（v1.38 会话）的 P1×4/P2×20 已随 v1.38.0 发版，本批为**其余全部登记项**（P2 余项+P3 全量+前端/脚本遗留）逐项核对后修复，约 60 项。**起栈验证时抓出 v1.38.0 已发版 P0 回归**（835e358 改 module-routes 注解时新增 status() 未删 refresh() 注解 → duplicate operation → 网关所有形态起不来；CI/verify 不起栈未抓到——约定 #8"动网关必跑冒烟"当时未执行，本批补齐并修复）。分域摘要：

- **auth 域（B 系 14 项）**：①停用用户/停租户后旧 JWT 即时失效——新增网关账号可用性校验链（UserAccessClient 带 TTL 缓存/单飞/失败 503 语义不登出）+ auth 内部端点 `/internal/users/{id}/access` + 改密吊销旧令牌（本人改密换发新令牌保持会话）；②EventRetentionJob 的 consumed 表复合键清理（原按不存在 id 列选删，自 v1.32 起每晚报错、表从未清理）；③编号引擎——长分类码硬拒绝（原吞异常每次发 00001）/只吞并发重复键/落号必须命中；④模块心跳不再写审计（原每模块每天 1440 行）+ 启停定点更新；⑤RBAC/Org 租户边界（TenantGuard：跨租户按不存在应答、平台共享角色定义仅平台可改）；⑥角色成员简表+读门控（原返回含邮箱的完整实体且无注解）；⑦角色启停落地（enabled 列半建成收口：端点+权限解析读取，ADMINS 停用仅 SUPER）；⑧编号条带锁替代只增不减 Map；⑨软删撞名明确提示；⑩登录日志 IP 取 XFF 最后一跳+截断。
- **图纸/变更/物料/文档/知识（A/C/E 系）**：图纸 submit/reject/obsolete/revise/delete 全 CAS（并发单赢家测试钉住）+ 审计带操作人；ECR APPLYING 悬挂恢复（V5 迁移 apply_started_at，超 10 分钟可重新认领）；三域 purge 先删行、文件/向量 GC 推迟到事务提交后（原先删文件——并发 restore 抢占时文件不可逆丢失）；物料删 BOM 父件护栏；文档上传检出人校验/有界读取/条件删除；knowledge 回收站列表门控补齐（2b457a8 记录与事实不符的漏网）+ 令牌键漂移修复 + pgvector 接线（compose/helm/dev-up 三处注入，**生产此前落内存实现，重启丢全部向量**）+ 悬空引用补嵌。
- **连接器/网关（C 系）**：链调用方模板注入防护（入参不求值）；DLQ 重放认领式条件更新（仅 PENDING 可重放/不再新增死信/悬挂兜底）+ 丢弃互斥；jdbcUrl 保原大小写（原整体转小写使带大写库名连不上）；JDBC 连接固定到校验过的解析地址（重绑定窗口消除，sslmode 参数值精确豁免）；AI 供应商改 baseUrl 须同时换 key；凭据/AI 列表读门控；EXTENSION 模块服务地址取 MODULE_SERVICE_URI（原恒 localhost）；mono 补触发主题白名单（缺 openforge-notify，订阅通知触发在 mono 被拒）；HTTP 头/邮件主题单行化。
- **前端/脚本**：九页写入口按后端码位门控（角色/物料行内/变更深链/组织成员/DDL/流程定义行内/回收站七域/文档检出/连接器测试与调用）；下载统一收口（超时+401 分流）；编排画布保存带回描述/触发/ACL（原改链清空 CRON 触发）；角色启停 UI+成员简表类型；PasswordModal 保存换发令牌；smoke/v123 审计与通知断言改本轮唯一标记（原常量标记恒绿）；robustness 计数空值假绿修复；docker-audit 孤儿卷删除确认（YES=1 跳过）。
- **独立审查收口（debug-coder，中 4/低 9 全处置）**：auth 抖动改 503 语义不登出；JDBC 豁免改参数值精确匹配；module-routes 只读化+ActuatorEndpointAuthFilter 鉴权（匿名 401/带令牌 200/health 保持匿名）；DLQ 认领互斥；APPLYING 前端重试入口；上传上限防御；九页行内门控补漏；用例超时等。
- **验证**：全仓 verify 18 模块绿 + 前端 tsc 0/vitest 82/build 绿 + 冒烟 35/35（含 module-routes 鉴权后适配）+ 真栈断言（停用账号令牌 401/角色简表无邮箱字段/启停端点/AI 改址 1000/长分类码 1000/pgvector 表与 HNSW 索引落库）+ docker-audit 净。**新增迁移**：change V5（apply_started_at）；**登记判停**：BomLine.attrs 无写入口（ATTR_CHANGED 不可达，需求未出现）；跨 BOM 并发加行（隔离级别限制，发布期环检测兜底）。

## 读接口权限校验补齐（2026-11-28，已发版 v1.38.0 · PR #136）：审查项「读接口普遍无 @RequirePermission」

1. **V36 种子**：新增 `drawing:view` / `meta:view`（OPERATION），按 V15 模式绑 ADMINS/ENGINEER/VIEWER（只读基线语义不变）。
2. **八控制器 33 个端点补注解**：change（requests/detail/stats）· knowledge（items/search→view；recycle/restore/purge→manage）· bom（6 个 GET→view）· category tree→material:view · part（list/stats/detail→view；recycle→part:delete）· 元对象（list/detail/layouts→meta:view）· 动态记录（list/detail→meta:view；recycle/restore/purge/删除/新建→meta:manage）· project（4 个 GET→view）· drawing（7 个 GET→view；review-config 保持登录即可）· workflow（defs/instances/stats/tasks-my→view）。**不含**：internal 族（内部令牌守卫）、个人邮箱语义端点（通知/委托/我的任务 act/feedback）、AuthController。
3. **测试适配**：metadata 七个测试类补 meta:view stub 与 X-User-Id header（无 header 用例——permissionGating 的 401 断言保留为故意）。
4. **真栈验收**：VIEWER 读物料/图纸/动态对象全部 code 0（含新码）；无角色用户读物料 2004 material:view；VIEWER 写物料 2004 part:create。V15 只读基线语义不变。

1. **图纸「检入」按钮判本人**（批二只修了文档侧）：DrawingPage 检入按钮 disabled=非检出人（Tooltip 提示）。
2. **连接器「从模板新建」预填从未生效**：mount 时 applyPreset 闭包捕获的 presets 尚为空数组（fetch 回来后调用恒不命中）——applyPreset 支持传入已加载清单；openCreate 重置后亦补预填。stale-closure 教训：**异步加载后立刻引用 state 的回调，要把新值作为参数传入**。
3. **四探针脚本登录体健壮性**：手拼 JSON 在密码含 `"`/`\` 时非法——改 python json.dumps 构造（smoke/robustness/v123/authz）。
4. **docker-audit.sh clean 段镜像删除去静默**（第 13 轮实纱整批失败无人知晓）——失败可见，配合清理后状态复查。
5. **UserAdminService/AuthService 定点更新**：login 成功清零计数/update/resetPassword/changeStatus(+Batch)/changeMyPassword/updateMyEmail 七处 selectById+整行回写改为 LambdaUpdateWrapper 定点列更新——消除毫秒窗口内整行快照覆盖并发密码/资料/计数变更的竞态。

> 「未逐条复核」子代理报告项按纪律先核后修——四项全部属实并修复（各附真栈/单测钉子）：

1. **JDBC 连接器绕过出站白名单**：白名单只挂在 HTTP 客户端 DNS 解析器，JDBC 池直连任意 host——按 jdbcUrl 解析 host:port 走同一 `EgressGuard.checkHost`（真栈：invoke db.host 6011）；连带发现池初始化 fail-fast 异常会裸 500 → 建池移入 try（fail 承接）。
2. **已结项项目仍可加任务**：addTask 补状态校验（真栈 3007 已结项项目不能添加任务）。
3. **链分支表达式仅运行期校验**：parseBranches 设计态用同一 SpEL parser 只解析不求值（真栈 6006 分支表达式语法不合法）。
4. **持 role:assign 可操作 ADMINS 成员**（提权进管理员组/把 admin 移出）：ADMINS 成员变更仅 SUPER 可操作（真栈双 2004：加人与移出 admin 均拒；admin 本人放行）。

> 按用户既定方向落地的两项产品改进（第三批）：

1. **物料编码分类码段（A）**：编号引擎新增 `CATEGORY` 段类型——物料编码可配置为 `{分类码}-{流水}`，流水按 `part_category.category_code` 独立计数（周期重置策略可叠加为 分类-日期）；取号链路全透传（PartService→InternalNumberClient→internal 端点带 categoryCode 查询参数）；规则未配置分类码段时该参数被忽略（**新旧并存，已发布物料编码不变**）；规则启用分类码段但取号未携带分类时硬拒绝；编号规则管理页新增「分类码段」勾选。已发布物料编码不受影响（既有 part 规则不变）。
2. **提交人回避开关（B）**：新增 `openforge.workflow.submitter-recusal`（env `SUBMITTER_RECUSAL`，**默认关**保持轻量直批语义）——开启后发起人不能办理自己发起实例的审批任务（先于权限判定，2004）；图纸审签开关（`openforge.drawing.workflow-review`）新增读取端点 `GET /api/v1/drawings/review-config`，前端据此在审签启用时隐藏 REVIEWING 状态的「直接发布/驳回」按钮（改为提示走我的待办办理）。**mono fat jar 遮蔽修复**：mono yml 补 `workflow.submitter-recusal` 与 `drawing.workflow-review` 两键（审签开关在 mono 形态此前恒为默认值——与 v1.34 admin-initial-password 同类教训）。
3. **验证**：全仓 mvn verify 绿（17 模块）+ 前端 tsc 0 / vitest 72 / build 绿；单测新增 4 例（分类独立计数/缺分类拒绝/双分类段拒绝/回避开关开关两态）；真栈实纱——CATEGORY 规则取号 ELEC/MECH 独立计数（T-ELEC001/T-MECH001/T-ELEC002）、缺分类 1000 硬拒绝、回避开启后发起人自批 2004、审签端点回读 false；冒烟 35/35（默认栈回归）。

> 2026-11-24 前端/前后端契约审查确认的缺陷按已定批次清欠（第三批=物料编码分类码段+提交人回避开关，方向已定未动工）。摘要如下（脱敏）：

- **批一**：①mono multipart 键修正（`server.servlet.multipart`→`spring.servlet.multipart`，mono 形态上传上限实为 1MB）；②Dockerfile 补 TZ/-Duser.timezone（容器 JVM 曾为 UTC）；③auth V35 迁移——ADMINS 补绑 menu:notify/delegate/recycle/doc:delete（V32/V34 按旧名 ADMIN 绑定落空）+收回 ENGINEER/VIEWER 的 menu:system；④workflow V6 迁移——ecr-review 定义 JSON 与悬挂待办 ADMIN→ADMINS（全新库 ECR 审批无人可办）；⑤TENANT_DISABLED(2007)+登录读 sys_tenant.enabled（停用租户拦截承诺落空）；⑥workflow/projects 两处写端点补权限注解；⑦前端 client.ts——401 按 body.code 分流（登录/改密错误不再被登出吞掉）、非标准错误体兜底、multipart upload 统一收口、aiChat 130s 对齐网关 clamp；⑧回收站知识域路径修正+七域 allSettled 独立加载；⑨委托生效期改发本地时间串（UTC 瞬时曾偏 8h）；⑩AI 供应商启停不再重置 timeoutMs/priority（更新缺省=保持原值）；⑪5 处 @Valid 补齐。
- **批二**：①BOM 加行查环（自引用/子树含父件即拒，草稿期不再等到发布才 500）+BomPage 三域独立加载；②ECR retryApply CAS 抢占（APPLYING 占位防双执行）；③图纸发布 CAS 条件流转+drw_drawing_version (drawing_id,version) 唯一索引（V2 迁移含去重）；④文档上传预检（文件名空/255、大小 100MB）；⑤编号引擎——段定义全量校验（段类型/CONST 值/DATE pattern/SEQ 位数 1-9/重置策略+周期重置必须含 DATE 段）、先渲染后落号（失败不跳号）、真预览端点 GET /numbers/preview（原 POST /next 名为预览实为真取号）、规则停用/启用端点、SEQ 溢出显式告警；⑥前端状态对齐——安全日志原因映射（首登改密/密码过期/临期/租户停用）、动态数据创建时间键修正、文档检入按钮仅检出人可用、变更单详情关闭即刷新列表（惰性回流可见）、重置密码二次确认+防重、SMTP 超时上限对齐后端 30000、链步骤类型显式拒绝非链内类型。
- **验证**：全仓 mvn verify 绿（17 模块）+ 前端 tsc 0 / vitest 72（28 文件，含 client.ts 401 分流与非标准体兜底 4 新例）/ build 绿；真栈冒烟 35/35；实纱——2MB 文档上传成功（修复前 500）、编号预览不落水位（266→266）、停用租户登录 2007/恢复后 code=0、三迁移落库核对（def JSON=ADMINS/悬挂待办清零/ADMINS 4 权限点/ENGINEER+VIEWER menu:system=0/唯一索引在位）；浏览器验收——登录错误提示、回收站七域、编号预览弹窗、重置密码确认弹窗。

## v1.3.0 → 当前完成的全部工作（按 PR 序）

| PR | 内容 | 版本 |
|----|------|------|
| #165 | **v1.48.0 发布**（契约层 e2e 扩面 10→13 + 编排画布四处缺陷修复 + 独立审查两轮处置，7 笔提交含 README；细节见上方「编排画布 e2e 批」）：①**e2e 扩面**——骨架11 编排画布主线建模（新增步骤→主线连线即顺序→未连入主线保存被拦→步骤配置「应用到步骤」→保存为链 spec→整链试运行上游输出传参→步骤日志）/ 骨架12 条件分支（分支锚点拖出→命中 / 未命中两条执行路径→连线抽屉改表达式→发布→正式调用）/ 骨架13 失败策略（失败即停→「失败时继续」余下步骤照跑），自研 SVG 画布用真实指针事件驱动；②**编排画布四处缺陷**——新增步骤节点一律显示「步骤」· 步骤类型下拉 5 项而后端链内只认 2 项 · 未保存修改下「整链试运行」跑旧链却报成功 · 步骤面板改动不点「应用到步骤」即丢且无提示；③**独立审查两轮**——阻塞 0 / 高 0 / 中 0，低 6 + 顺带发现 2 全处置；vitest 107（原 103） | v1.48.0 |
| #162 | **v1.47.0 发布**（契约层 e2e 扩面 8→10 + e2e 类型检查进 CI + BOM 页缺陷修复 + 独立审查遗留四项处置，7 笔提交含 README；细节见上方「e2e 10 路径批」）：①**e2e 扩面**——骨架9 BOM 行管理（加行→重复子件被拒→替代组两行同时展开→发布态只读→升版深拷贝→版本对比）/ 骨架10 低代码建模（建对象→DDL 预览→发布→动态数据 CRUD；已发布对象无删除入口，固定键 `e2e_device` 按状态续跑），公共助手归入 `e2e/helpers.ts`；②**e2e 类型检查进 CI**（`e2e/tsconfig.json` + `npm run typecheck:e2e`）；③**BOM 页四处缺陷（#163，P1×1/P2×2/P3×1）**——行展开区替代件表单与编辑弹窗共用表单实例致写错行（抽 `SubstitutePanel`）· 行/替代组变更与升版后展开树停在旧结构 · `defaultExpandAll` 只在首次挂载生效（受控展开）· 升版后 BOM ID 输入框停在旧 id；④**独立审查遗留四项处置（先核后修）**——BOM/变更/图纸三页远程搜索请求竞态（请求序号守卫，钉子 3 条）· 骨架10 续跑加固（不假设固定对象在列表首页 + 发布前字段集核对）· 「升版连点出两份草稿」核实不成立（antd Popconfirm 自带防重入，补特征测试钉住前提）；⑤顺带发现对象建模页只加载最新 50 个对象、无搜索无翻页（#164，未修）；debug-coder 审查阻塞 1/低 3 全处置。验证：CI 四 job 全绿 ×3 轮（vitest 103 / e2e 10/10）；e2e 在 mono·scale-out·全新库仿真 10/10；四探针 smoke 35 / authz 21 / robustness 13 / v123 32 | v1.47.0 |
| #160 | **v1.46.0 发布**（契约层 e2e 扩面 6→8 + 「从模板新建」链路五处缺陷修复，5 笔提交含 README + v1.45.0 收口文档；细节见上方「e2e 扩面批」）：①**e2e 扩面**——骨架7 文档全链 / 骨架8 连接器「从模板新建」全链（出站契约经测试进程内回显服务钉住），公共 login 抽到 `e2e/helpers.ts`；②**五处缺陷（#161）**——改触发清空已填（面板按 spec 内容键控）· 模板预填不进表单 · HTTP POST 出站体多 body 包裹（`bodyTemplateOf`，**⚠ 行为变更**）· 内置模板缺 parameterSchema · 订阅主题缺 openforge-notify；③**探针/脚本**——robustness 探针按栈形态取直连地址与重启形态（「首跑波动」真因）· dev-up mono 默认池 2→8（#138 量化）· check-syncpoints 第 5 项触发主题白名单四处六份对齐；debug-coder 两轮 P2×3/P3×13 全处置 | v1.46.0 |
| #159 | **v1.45.0 发布**（P3 清扫批）：CRON 秒位按实际命中数拒绝（等价写法全覆盖）· 分页 clamp×4 · 初始密码 crypto 安全随机×2 · client.ts 响应体超时显式文案 · ErrorBoundary 全站 · material transition 返回对齐 · Email TOFU 窗口登记；debug-coder P2×1/P3×3 全处置 | v1.45.0 |
| #158 | **v1.44.0 发布**（全域审查修复批：四分域并行审查+运行时探针；#151~#157 关闭）：#151 connector 死信跨租户越权 · #152 JDBC 出站白名单 URL 参数绕过 · #153 委托闭环断链（v1.38 读门控误伤 myTasks）· #154 ECR 回流并发双执行 · #155 强制改密弹窗取消绕过 · #156 AI SQL 网关写操作全树拒绝 · #157 SMTP 占位符一致化/同码软删重建/dev-down pid 文件/五页防双击/门控/compose restart；debug-coder 二轮复审 P1×3/P2×1 全处置 | v1.44.0 |
| #150 | **v1.43.0 发布**（协作 e2e + 契约快照批）：e2e 扩面两条协作路径（审批通知闭环 / 审批委托 CRUD+跨用户语义钉住）进 CI；contract-snapshot.sh 真栈抓 6 端点形状入库 fixtures + contract.test.ts 断言页面关键字段 ⊆ 真栈形状；debug-coder P1×1/P2×3/P3×5 全处置 | v1.43.0 |
| #149 | **v1.42.0 发布**（MinIO 接线补齐批）：compose 全量透传 MinIO 连接参数（缺连接=fail-fast）+ dev-up `EXTRAS=1`；双域 IT 改外部端点直连模式；修复 prod minio-init 既有缺陷；真容器端到端验证阻塞登记（镜像拉取 denied）；debug-coder P1×1/P2×3 全处置 | v1.42.0 |
| #148 | **v1.41.0 发布**（契约层 e2e 批）：Playwright 四骨架路径进 CI stack-smoke（登录/物料取号/ECR 审批闭环/回收站往返）；**修复真 P1**——V2 种子从未绑定 admin→ADMINS（新装审批人看不到待办；V37 幂等补绑）；CI 起栈 HIKARI_MAX_POOL=8；debug-coder P1×2/P2×2/P3×1 全处置；#144 关闭 | v1.41.0 |
| #147 | **v1.40.0 发布**（流程工具化批，零生产代码变更）：CI 起栈冒烟合并门（stack-smoke job：smoke 35+authz 21）· 四脚本（verify-all / release 六步 / check-syncpoints / handoff-snapshot）· prometheus 补 connector/drawing/mono 三采集盲区 · 开发约定入册 + 判停/观察项 issue 化（#138~#146）；debug-coder P0×2/P2×5/P3×7 全处置 | v1.40.0 |
| #137 | **v1.39.0 发布**（审查遗留全量修复约 60 项 + 独立审查收口 + v1.38.0 P0 回归修复，3 笔提交含 README）：①**P0 修复**——module-routes 端点 duplicate operation 致网关所有形态启动失败（v1.38.0 所含 835e358 引入；CI/verify 不起栈未抓到，本版起栈冒烟即爆——教训：动网关的批次合并门必须起栈）；合并单方法+状态端点只读化（GET 不再触发路由重写）+ActuatorEndpointAuthFilter（**actuator 由网关自身端点直接服务、不经过 GlobalFilter 认证链**——module-routes 此前匿名可读内部拓扑，现无令牌 401/带令牌 200/health 匿名）+auth 抖动 503 语义不登出。②**认证会话**——停用账号/停用租户/改密后旧 JWT 即时失效（网关 UserAccessClient 10s 缓存+单飞+auth `/internal/users/{id}/access`+改密吊销/本人换发令牌）；XFF 最后一跳+截断；内部写接口参数校验生效。③**权限租户**——TenantGuard（RBAC/Org 跨租户按不存在应答、平台共享角色定义仅平台可改）；角色启停落地（enabled 半建成收口）；成员简表+读门控；凭据/AI 列表读门控；前端九页写入口门控。④**数据一致性**——图纸全流转 CAS+审计操作人；ECR APPLYING 悬挂恢复（change V5 迁移 apply_started_at）；三域 purge 先删行+事务提交后文件/向量 GC；物料删 BOM 父件护栏；consumed 表清理修复（v1.32 起从未生效）；编号长分类码硬拒绝（原静默重号）+固定条带锁+落号必须命中；文档删除条件化+上传检出人校验/有界读取。⑤**集成**——链调用方模板注入防护；DLQ 认领式条件更新重放（仅 PENDING/不新增死信/悬挂兜底）+丢弃互斥；jdbcUrl 保原大小写；JDBC 连接固定到校验地址（sslmode 参数级豁免）；AI 改 baseUrl 须换钥；EXTENSION uri 取 MODULE_SERVICE_URI；mono 补触发主题（缺 openforge-notify）；头/主题单行化。⑥**知识库**——**pgvector 部署接线**（compose/helm/dev-up；此前生产落内存实现、重启丢全部向量；helm PG 镜像同步换 pgvector）+悬空引用补嵌；回收站列表门控补齐；令牌键漂移修复。⑦**前端/脚本**——下载统一收口；画布保存带回触发/ACL；角色启停 UI+成员简表类型；PasswordModal 换发令牌；smoke/v123 断言改本轮唯一标记（原常量恒绿）；robustness 空值假绿；docker-audit 孤儿卷确认。⑧独立审查（debug-coder）中 4/低 9 全处置。验证：verify 18 模块（+43 例钉子）+vitest 82+冒烟 35/35+真栈断言（停用账号 401/简表无邮箱/启停端点/AI 改址 1000/长分类码 1000/module-routes 三态/pgvector 落库）+docker-audit 净。迁移 change V5（apply_started_at 加列）。登记判停：BomLine.attrs 死功能/跨 BOM 并发加行/已发布 BOM 父件物料不可删（数据完整优先） | v1.39.0 |
| #136 | **v1.38.0 发布**（三批审查修复，5 笔提交）：①**问题清单清扫批**（bb0ad27）——图纸检入判本人（批二漏改侧）· 连接器模板预填 stale-closure 修复（**教训：异步加载后立刻引用 state 的回调要把新值作参数传入**）· 四探针登录体改 python json.dumps · docker-audit rmi 去静默 · **UserAdminService/AuthService 七处整行回写改 LambdaUpdateWrapper 定点更新**（并发回写窗口消除）。②**读接口权限门控**（2b457a8）——V36 种子（drawing:view/meta:view 绑三角色，V15 只读基线不变）+ 八控制器 33 读端点 @RequirePermission + 回收站/动态对象写 gate manage（internal 与个人邮箱语义端点明确不加）。③**五域子代理审查修复**（835e358，P1×4+P2×20+）——workflow rejectTo 轮次挂死（轮次分隔=最后 REJECT id）· 触发器跨租户广播 · knowledge 鉴权回归（改注解前先 grep 全文件既有注解）· JDBC 白名单收紧（注释/引号/逗号多表）· assignRoles ADMINS 守卫 · ECO mono url · DrawingPage 搜索闭包 · 定点化补齐（Org/Tenant）· PermissionQueryClient fail-closed · ACCOUNT_LOCKED 映射 · changeMyPassword 前置 · SMTP 缓存键含密码摘要 · AI 链单点 · KeyRotation CAS · DAILY 粒度 · ExecLog 租户 · actuator WriteOperation→Read · 网关白名单剥信任头 · 读门控漏网（doc/knowledge/PATCH/recycle）· Home allSettled · AppLayout 401 分流 · 链保存字段 · propertyPanels 草稿 · 脚本假绿/docker-audit **read 四变量真根因**（format 三列 read 四变量→rmi 必败）/dev-up yml 检测。④README 对齐 v1.34~v1.38（前四次发版未跟进清欠）。验证：verify 绿（17 模块）+vitest 73+各批真栈断言。实纱：mono 事务内回环死锁窗口再现（drawing submit→startReview 30s 超时→事务回滚，强一致正确；判停风险待观察）。含 V36 权限种子迁移（无表结构变更） | v1.38.0 |
| #61 | v1.3.0 README 版本引用回灌 dev | — |
| #62 | 性能调优（SerialGC/Hikari/Tomcat/缓存上界/查询下推/分包）+ 画像文档 + 自检清单 | — |
| #63 | 性能知识制度化——PR 模板合并门 + Loop 验证器 + CONTRIBUTING | — |
| #64 | B2 事件总线设计（信封/拓扑/幂等/outbox 分期） | — |
| #65 | compose 依赖可选化（Redis/MinIO extras、rocketmq/nacos profile、doc 数据卷修复） | — |
| #66 | B2-1 EventPublisher（信封/熔断/lazy producer/HTTP 回退）+ V23 事件表 | — |
| #70 | B2-2 事件消费者 + knowledge 自动沉淀 + 发布流水线事件优先 + 真实 MQ Testcontainers | — |
| #71 | B2-3 三域事件发射（doc/change/task） | — |
| #72 | B2 性能画像 + payload 截断 + 章节重排交叉引用 | — |
| #73 | README/CONTRIBUTING 同步交付态 | — |
| #74 | B1 Nacos 配置中心九服务接入（默认关闭 + 回路测试挂门） | — |
| #75 | **v1.5.0 发布**（B1 配置中心 → main + tag + Release + 回灌） | v1.5.0 |
| #76 | Grafana 看板模板（JVM 总览 + 网关/事件总线六计数） | — |
| #77 | UI 深度主题化（品牌 token/暗色模式/品牌化登录页/工作台仪表盘/分组菜单/Logo） | — |
| #78 | B2-P2 outbox 可靠性（事务内原子落库 + relay 补发 + 死信语义） | — |
| #79 | **v1.6.0 发布**（UI 主题化 + outbox → main + tag + Release + 回灌） | v1.6.0 |
| #80 | pgvector 向量存储切换 + 向量租户过滤（SQL 级 + 行级双保险 + Testcontainers 回路） | v1.7.0 |
| #81 | **v1.7.0 发布**（pgvector → main + tag + Release + 回灌） | v1.7.0 |
| #82 | 流程可视化设计器——自研 SVG 画布零依赖（bpmn-js 否决，见架构决策 6） | v1.8.0 |
| #83 | **v1.8.0 发布**（设计器 → main + tag + Release + 回灌） | v1.8.0 |
| #84 | 元数据 TTL 缓存（租户键/30s 可配/500 上界/afterCommit 驱逐）+ 日志保留期清理（180 天可配/分批 500） | v1.9.0 |
| #85 | **v1.9.0 发布**（技术债清偿 → main + tag + Release + 回灌） | v1.9.0 |
| #86 | 本地开发瘦身：#62 JVM 调优实装（曾只落 MAVEN_OPTS）+ 构建智能跳过 + PROFILE 预设 + yml 池变量化 + WSL 2GB | 已随 v1.21.0 发布 |
| #87 | 瘦身二刀：Nacos import 空载 + AppCDS（gateway 实测启动 -36%/3173 类共享，CDS=0 可关）+ START_PARALLEL=2 分批并行 | 已随 v1.21.0 发布 |
| #88 | 测试侧 Nacos 关闭：八服务 test yml 显式 enabled:false——消除 JVM 退出每上下文 ~10s 阻塞（CI 实证） | 已随 v1.21.0 发布 |
| #89 | 全文档对齐 v1.9.0 交付态：架构 v1.1/开发 v1.1/B2 已交付态/二开 v1.1/路线后交付表/MAS 落地标注/README 快速开始 | 已随 v1.21.0 发布 |
| #90 | 冒烟修复四处交付缺陷：路由缺 RefreshRoutesEvent（动态路由从未生效）/裸端口 URI/KERNEL 自注册被防劫持拒（metadata 连坐 BROKEN）/knowledge yml 重复键；RSS 实测 1.86GB 回写画像 | v1.10.0 |
| #91 | **v1.10.0 发布**（瘦身 + 冒烟修复 → main + tag + Release + 回灌） | v1.10.0 |
| #92 | BROKEN 模块静默摘除可观测性——module-routes 端点/health details 暴露 brokenModules 与原因（依赖未启用: xxx）+ auth 守护日志 module broken/recovered 落地（F2 设计 3.4 首次以 diff 为准） | v1.11.0 |
| #93 | Nacos 回路测试修复——**publish 读可见性竞态实锤**（零间隔 A/B 一次 NULL 一次 OK，与版本错配/网络方案无关）+ getConfig 退避重试 + 复用模式补发布 + 固定端口容器（替代 host 网络）+ test yml import 默认翻空（8 服务 loader 空载消除）+ 镜像 v2.4.3（v2.3.2/v2.2.3 libtinfo 损坏无法启动）+ **ci.yml NACOS_LOOP_TEST 常开** | v1.11.0 |
| #94 | 流程设计器只读预览遗留定义坐标兜底——浏览器级冒烟实锤：#82 前部署的定义无 x/y，查看路径未走自动布局，节点全叠 (0,0) 仅 END 可见 | v1.11.0 |
| #95 | v1.11.0 冒烟证据入册：网关链路 8/8 域 + AI 网关离线四接口 + CDS 业务服务 A/B 校准（收益 ~2-4%）+ 约定 #9（前端交付合并门=浏览器级真实打开） | v1.11.0 |
| #97 | mono 单进程模式设计刀——mono-8 + 独立 gateway 两刀方案（gateway 因 WebFlux/WebMVC 自动配置互斥不并入；13 处跨服务调用矩阵 + bean/资源冲突面全量取证） | 已随 v1.21.0 发布 |
| #98 | **mono 刀 1 骨架实施**：资源目录化（db/migration/<svc>/ + module/<svc>.yml，解 8 组同名根资源遮蔽）+ 多 Flyway 实例 + ModuleRegistrar 参数化（8 实例多心跳）+ NumberClient×4 显式命名 + 双拦截器去重 + exec classifier ×9 + PROFILE=mono；**实测 RSS 405MB（-78%）+ 网关链路 8/8 域等价**（见 mono 设计 §4.1） | v1.12.0 |
| — | 刀 2（进程内直调）**评估完成：不实施**——5 组回环均有 TTL 缓存或低频、本机 <1ms，刀 1 实测无相关瓶颈；直调化需侵入 4 服务客户端或脆弱子类覆写，风险不成比例（mono 设计 §3.2 判定入册） | — |
| #101 | **全页面浏览器级巡检**（约定 #9 扩展：15 界面逐页真实打开）实锤安全日志分页结构回归——MP Page 直返（records/size）致前端 list undefined（"暂无数据"而总数正常）；修统一 PageResponse + 回归测试；README 快速开始补 PROFILE=mono | 已随 v1.21.0 发布 |
| #103 | 网关链路冒烟脚本化——scripts/smoke.sh 13 项断言一键复跑（约定 #8 工具化，full/mono 通用，负向自检防假绿） | 已随 v1.21.0 发布 |
| #105 | **系统代码评审**（子代理全量 diff + 抽查交叉，12 发现）修复六项：生产 Dockerfile 通配符断裂（P1，自 v1.12.0）/ INTERNAL_TOKEN 双键漂移（轮换即全 401）/ mono 回环死锁窗口（Tomcat 40）/ Nacos 测试残留清理 / 守护求值定点 UPDATE / 自检列表原子替换；记录不修：路由 TOCTOU、producer 域粒度、smoke.sh bash3.2、测试固定端口 | 已随 v1.21.0 发布 |
| #107 | **替代件专项刀1**——BOM 替代组从表（替代组 API/校验矩阵/单行上限）+ 行号 position + 升版 revise（A/1→A/2 深拷贝）+ diff 补齐（位号/用量类型/属性/替代组，多类型并存按行号对位）+ D7 引用收紧（草稿件不可被引用）+ BomPage 重写（行管理/替代组面板/展开树标注）；设计文档《OpenForge-替代件与主数据变更设计》v1.0 入册；真实链路实锤 compare 未改动双版本空 types 越界 500 并修复 | v1.13.0 候选 |
| #108 | **刀2 统一变更中心 + 刀3 有效期三态**——change_type/payload/apply_state（审批与执行分离 D6）：替代组变更（服务端权威 before 快照+富化）与物料禁用启用（where-used 影响清单）审批通过即执行（material /api/v1/internal/** 执行端点+MaterialClient 内部令牌+租户透传），失败落因可重试；FROZEN/PHASED_OUT 拒绝新增引用；validityStatus 四态下发（lines/expand/where-used）+ 前端变更中心/入口按钮/色点徽标；**真实链路实锤修复 MaterialClient where-used URI 缺 query 占位符** + dev 库 ecr-review v1 角色漂移（ADMIN→已更名 ADMINS 任务无人可见）重部署 v2 | v1.13.0 候选 |
| #109 | **v1.14.0 发布**（集成编排器 MVP 五刀 → main + tag + Release） | v1.14.0 |
| — | **P2-1 AI API 配置器**（afd2d2b）：ai_provider 表（V2 迁移，AES-GCM 复用凭据加密）+ 管理 API（/api/v1/ai-providers，ai:manage V26）+ /internal/ai-provider/chain（内部令牌，返回解密 key）+ ai-gateway provider_chain 30s 轮询热加载 + LLMClient 链式降级（连接异常/5xx/429 切换）+ 前端 AI 模型 Tab | 已随 v1.21.0 发布 |
| — | **P2-2 事件/定时触发 + 死信 + R8 审计**：trigger_type/trigger_json（V3 迁移，随版本快照）+ TriggerSpecs 校验（EVENT 主题白名单六主题可配/CRON Spring 6 段秒位禁裸 *）+ CronTriggerScheduler（跨租户 @InterceptorIgnore 全量重同步 + 自续链调度 + 代际签名防复活）+ ConnectorEventConsumer（FIRST_OFFSET+启动时间闸门防回放历史/防启动窗口丢失——CI 实纱 LAST_OFFSET 对新消费组 rebalance 前消息永久错过；失败不 RECONSUME——幂等行判重使 broker 死信不可达，改落应用级死信）+ sys_connector_dlq（PENDING/RESOLVED/DISCARDED + 重放原样重投 + 终态保留期清理并入 ExecLogRetentionJob）+ DLQ API（/api/v1/connectors/dlq，conn:manage）+ auth POST /api/v1/internal/audit + AuthAuditClient afterCommit 尽力而为上报（连接器/凭据/AI 供应商 manage 全落 sys_audit_log）+ 前端触发表单与死信队列 Tab + 冒烟第 5 节 5 断言；**平台修复**：spec checkUrl 与 EgressGuard 对 URL 模板占位符 {{param}} 的误拒（哑元替换后解析，host 位占位符仍无法命中白名单）；**测试**：TriggerSpecsTest 8 + ConnectorTriggerIntegrationTest 4（CRON 真实调度/事件直调分发/死信全生命周期/跨租户扫描）+ ManageAuditIntegrationTest（假 auth 捕获 + 503 不阻断）+ ConnectorEventBrokerLoopTest（CI 真实 MQ） | v1.15.0 |
| — | **material 事件化 + 密钥轮换（R1）**：Part/Bom 状态机 transition 至 RELEASED 发射 part.released/bom.published（topic openforge-material，B2 P3 落地；afterCommit 发送，覆盖审批与变更启用两条路径）+ 连接器 EVENT 触发白名单扩至七主题（后端常量/yml/前端联动）+ material 集成测试事件发射断言；AesGcmCipher 双密钥读（PREVIOUS 回落，GCM 认证失败才回落、损坏密文仍拒）+ KeyRotationService 跨租户批处理重加密（@InterceptorIgnore 游标分批 200/批，逐行原子幂等，损坏行计数跳过）+ 轮换端点（POST /api/v1/connector-credentials/master-key/rotate，conn:manage）+ 轮换审计 CONN_MASTER_KEY_ROTATE + MasterKeyRotationIntegrationTest（独立上下文注入 PREVIOUS：重加密/跳过/损坏计数/幂等四断言）+ smoke 白名单断言；二开指南补轮换四步操作手册 | v1.16.0 |
| — | **多步骤编排四刀**（详见设计文档 §14 与 v1.17.0）：链引擎（ChainSpecs/ChainExecutor/ExecutionGateway/steps_json）+ 画布泛化（节点类型注册表）+ 编排画布页 + 分支求值（SpEL 下沉 common 沙箱化） | v1.17.0 |
| #113 | **编排分支可视化编辑**（纯前端，后端零改动）：STEP 注册表 branchAnchor/ruleTargetCheck/ruleModalHint/expandsRules + validate；FlowDesigner 分支锚点交互 + 分支边自橙锚出发 + 连线抽屉表达式编辑（工作流 CONDITION 同享）+ Modal 语境分派；chainToFlow branches→rules 零迁移回显，flowToChain 移除 keepBranches 改镜像后端约束导出（只指向步骤/默认分支唯一/未连主线拦截）；浏览器级巡检双路求值 + 工作流回归 + 视觉子代理核验 | v1.18.0 |
| — | **十二轮结构优化**（用户直觉"整体太大"的实测回应）：**prod 默认形态翻转为 mono**——10 业务服务挂 scale-out profile，新增 mono 服务段（2 JVM 进程）；gateway/ai-gateway 寻址走 AUTH_SERVICE_URI env（mono=http://mono:8090 / scale-out=http://auth:8081，.env 切换）。**prod mono 冷启动验证 21/21**：10 业务域穿透/图纸域容器卷全链/连接器全拒语义；五容器 RSS ~700MB（mono 301+gw 266+PG 66+AI 61+前端 5）vs full 2292MB **-70%**；镜像 4GB→~1.2GB；prod 构建 10 次→2 次。**连带抓到三个真缺陷并修复**：①MonoModuleRegistrarsConfig serviceUri 硬编码进程内端口（#98 dev 语义），容器形态网关按注册表寻址 Connection refused 127.0.0.1:8090→动态路由全 500——补 MODULE_SERVICE_URI 覆盖优先；②connector/drawing actuator 漏 prometheus exposure（监控盲区）；③prod compose drawing 卷命名断裂（- vs _）——config 校验即挂。Dockerfile .m2 BuildKit 缓存挂载（依赖跨构建持久）；容器内 Maven 构建受 WSL2 2GB 限制闪退实锤（约定 #6 新场景：构建需扩内存或走 CI）。AI 镜像 257→240MB（pytest 剥离 requirements-dev）。运维纪律：**容器内构建/运行场景先查 .wslconfig memory** | 已随 v1.21.0 发布 |
| — | **十一轮功能收口**（十轮建议项全部落地，执行记录见《OpenForge-多轮测试方案》§九）：**排查直出四项**——①网关入口剥除 X-Internal-Token（F2 实纱根治：认证用户携默认令牌触达 internal 端点的面归零，实测 workflow internal 2001）；②doc 文件回读端点（此前上传后永远取不回：GET /{id}/files/{fileId}/download 流式下载+归属校验，前端 DocPage 文件抽屉上传/预览/下载，sha256 字节级往返实测）；③连接器级 ACL（V5 迁移 acl_roles 白名单 + invoke 前角色交集校验 + conn:view 读权限 V30 种子（列表/详情补注解，与 DLQ 不一致收口）+ 前端表单白名单字段；空白名单=不限，内部调用不受限）；④scripts/backup.sh 备份+恢复对账演练（R11 T11-7/8 首次闭环：pg_dump+data/ 打包，临时库恢复 11 表行数对账+取号水位一致；高频审计日志表不入严格对账——在线备份窗口漂移实测 3 行）。**半建成收口四项**——⑤组织架构页（OrgController 全量接线：组织树/子组织/重命名/删除/成员挂入移出，GET 补 org:manage）；⑥租户管理页+开通流水线（POST /tenants/onboard：建租户+初始管理员绑 ADMINS+首登强制改密单事务；TenantService 全端点补平台租户(0)守卫——收口 F12：tenant:manage 持有者跨租户搬人/读全租户的洞）；⑦用户管理页批量启停+组织挂接 Select+租户列；⑧编号规则页（规则/段定义渲染/计数器水位 GET /numbers/counters/取号预览，此前只能 SQL 手查）。验证：mvn verify 四模块全绿（新增 ConnectorAclIntegrationTest 3+TenantOnboardServiceTest 3+Doc 下载往返）、npm build 绿、smoke 35/35、authz-probe 13/13、新功能 e2e 探针 13/13、浏览器级六页 DOM 验收（约定 #9）、0 ERROR、hs_err 零新增、RSS 2305MB 持平、invoke 压测 100 次 p50=23ms/p95=30ms 无退化 | 已随 v1.21.0 发布 |
| — | **十轮越权与租户边界排查**（方案与执行记录见《OpenForge-多轮测试方案-十至十六轮》）：跨租户 IDOR 全域探针实锤并修复——①用户管理零租户边界（P0，实测租户1删租户0用户成功：UserAdminService/OrgService 服务层租户守卫，跨租户按不存在应答防存在性泄露）；②GET /users 缺权限注解 + SysUser.passwordHash 直接序列化下发（P0：补 user:manage + @JsonIgnore 全局脱敏）；③workflow_instance 无租户维度可任意跨租户读实例含 defSnapshot/variables（P1：V3 迁移补 tenant_id + 写入打戳 + 读取/byBiz 校验 + WorkflowClient 补 X-User-Tenant 透传——漏传即静默落平台租户）；④**非零租户取号必失败**（P1，探针连带发现：sys_number_rule 种子全 tenant 0 却被租户过滤，新租户建不了任何带编号实体——升 GLOBAL_TABLES 平台模板；workflow_def 同病同修）；⑤AI 网关 chat 裸响应偏离 ApiResponse 包络致前端 AI 助手必挂（R12 契约比对发现：包络统一）+ 注册后无心跳进 staleModules 经网关 404（补 45s 保活线程）；⑥drawing 超长文件名落 5000（输入错误族：源头 255 收口）；JWT 三连/伪头剥除/权限矩阵 2004/双租户列表隔离实测通过；直连服务端口匿名租户0 可读写属信任链设计（prod compose 仅暴露 gateway:80，P3 记录）；沉淀 scripts/authz-probe.sh 13 断言（自清理）；保留期任务首次真跑（200 天旧行按期清除，审计/登录/connector 日志均在覆盖内）；回归：mvn verify auth 72+workflow 16+change 8+drawing 5 全绿、smoke 35/35、全服务 0 ERROR、hs_err 零新增、RSS 2292MB 持平四轮基线 | 已随 v1.21.0 发布 |
| — | **七~九轮持续测试**：七轮前端真实用户流——发现并修复 window.prompt 原生对话框缺陷（审批意见改 antd Modal，现场验证 UI 审批全链路：Modal→填意见→已通过/流程已完成→ECR 惰性回流 APPROVED）；八轮数据一致性——50 取号零重复/page 0·-1 优雅/sha256 一致/改密全流程（改→旧拒→新过→改回）/超长字段 5000 修复（drawing create 补 @Valid——原 @NotBlank/@Size 纯装饰从未生效——+ @Size + DataIntegrityViolation 分流，输入错误族第六类）；九轮故障韧性——connector 强杀→90s 心跳摘除→重启自动恢复（routeMissing 空+业务探针通）、PG 重启 5s 全链路自愈（Hikari 重连）；smoke 三轮全绿 | 已随 v1.21.0 发布 |
| — | **六轮并发与契约测试**：并发竞态实测收敛（网关路径 10 并发检出恰 1 成 9 拒 3007、同任务 10 并发 act 恰 1 成 9 拒 4001——TOCTOU 窗口实测无害）；**在途实例快照语义真栈实锤**（v2 部署前后两实例各按其版本快照派任务：V1审批/用户7 vs V2审批/角色ADMINS）；1.5MB 大文件上传下载字节级一致；OpenAPI springdoc 抽查（18/29 paths）；暗色模式切换+持久化生效；**运维教训**：栈运行中 mvn install 毒化运行中 JVM（NoClassDefFoundError 懒加载失败，纪律④场景实测——已按护栏恢复）；405/缺参新分流实战立功（compare 参数名错误精确提示） | 已随 v1.21.0 发布 |
| — | **五轮安全与调度面测试**：登录锁定实测（5 连错→2005 账号已锁定）、AI data/query 端到端（LIMIT 自动补/DELETE 拒/表白名单含 dyn_ 表）、CRON×CHAIN 组合真跑（定时调度两步链 SUCCESS+steps_json）；**发现并修复审计覆盖缺口**——drawing 域 manage 操作未落审计（对比存量 CONN_* 零 DRW_*）：新增同构 AuthAuditClient + 五埋点（CREATE/DELETE/PUBLISH/OBSOLETE/REVISE）+ 测试断言，现场验证 DRW_CREATE/DRW_PUBLISH 落库；**CI 连带修复**：mono 下 drawing/connector 同名 AuthAuditClient bean 撞名（显式命名，LocalDiskStorage 同例——**教训：新域加跨域同名类必须显式 bean 名**） | 已随 v1.21.0 发布 |
| — | **四轮收敛测试（零新发现）**：替代组 roundtrip（substitutePartId 校验/列表视图字段）、BOM 状态机全守卫实测（草稿锁行编辑/评审驳回回退/审批 3009 拒环——探针故意构造的自引用与间接环均被拦）、revise（A/1→A/2）+ compare diff 正确、drawing 主题 EVENT 触发配置白名单接受（执行缝由 CI ConnectorEventBrokerLoopTest 真实 MQ 覆盖）；终检 smoke 35/35、全服务日志 0 ERROR、RSS 2304MB 稳定、hs_err 零新增。四轮趋势 R1:3→R2:2→R3:2→R4:0 发现，收敛 | 已随 v1.21.0 发布 |
| — | **三轮业务深水区测试**：BOM 全功能实测（D7 草稿拒引用→发布→加行/展开/反查/环检测 3009 报"自身祖先路径"/冻结件 D6 拒新增引用）、PART_STATE 变更执行全链路（建单→审批→自动 apply→APPLIED→物料实冻结 FROZEN，跨服务 MaterialClient）、文档字节级往返、图纸升版链真栈（A/0→revise→B/0 快照保留文件延续）、知识库写入+检索（q 参数命中 0.305 分）、AI doc-parse 降级诚实标注；**修复输入错误族收齐五类**：畸形 JSON/缺必填参数补分流 → 1000（此前落 5000+ERROR 堆栈）；轻压测 100 调用 p50=12ms/p95=26ms、RSS 2252MB 无泄漏、全服务日志 0 ERROR、smoke 35/35 回归 | 已随 v1.21.0 发布 |
| — | **二轮深度测试**：低代码核心闭环实测（建模→DDL→发布→动态 CRUD PATCH 语义全通）、负向与边界（SQL 注入参数化安全/分页 200 钳制/10 并发取号零重复/无角色 2004 门禁）、双租户行级隔离实锤（租户0 见 14 张图纸、租户2 见 0）、AI 网关语义（离线降级回复/LIMIT 强制/表白名单含 dyn_ 表）、ECR 审批执行闭环；**修复流程引擎动作归一化缺陷**（小写 approve 使实例静默挂起——前端发大写故历史未爆，API 直调即触发；act() 归一化+校验+单测 2，存量卡单实例 7 现场修复验证）+ common 405 分流（GET-only 路径打 POST 曾落 5000）；smoke 35/35、全服务日志 0 ERROR、RSS 2301MB 稳定 | 已随 v1.21.0 发布 |
| — | **全模块体检 + 异常分流修复**：后端 16 模块 verify + 前端构建 + AI 语法全绿；11 服务起栈 smoke 35/35；深探针（文档检出检入/物料校验/ECR→流程→待办跨域闭环/项目/知识库/AI 网关离线降级）全通；浏览器巡检 10 页全过（3 页合理空态）；RSS 2.29GB/11 服务符合画像线性（单 JVM 189~220MB 无离群）；**修复**：GlobalExceptionHandler 三分流（404 误判 5000→4001/类型不匹配→1000/DB 掉线日志限噪——09-15 PG 掉线 13h 曾刷 5900+ 行 ERROR 洪水）+ 单测 3 钉住；历史 hs_err（9/6、9/13）为已治理的启动 OOM，本轮零新增 | 已随 v1.21.0 发布 |
| — | **十三轮 v1.22 ECO 联动**（图纸域候选第一刀落地）：drawing.released 事件 → 自动创建联动变更单（GENERIC，走正常审批流，升版决策留给评审——审批与执行分离）。双通道：EVENT_ENABLED=true 走 RocketMQ 消费器 DrawingReleasedEventConsumer；false（dev 默认）走同步 HTTP 回退（ChangeNotifyClient→ChangeInternalController，X-Internal-Token 门禁+租户透传）。payload 扩展 linkedParts；EcrService.autoCreateFromDrawing 幂等键 drawingNumber@version、无关联物料不空建、initiatorId=null 系统发起。**端到端真栈验证**：关联图纸发布 RELEASED→联动 ECR 自动出现（SUBMITTED 入审批流）；空关联不空建。回归 ChangeDrawingLinkIntegrationTest 3 项。教训：宿主机 Maven 后台任务当天持续假死——验证结果以通知/日志双确认，勿凭 status 判死 | 已随 v1.22.0 发布 |
| — | **十四轮连接器扩展包①②③**（长任务书收口，通知类全家桶）：① SMTP_EMAIL（spring-boot-starter-mail；spec host/port/starttls/from/to 多收件人/subject/bodyText 占位；EgressGuard.checkHost 非 HTTP host 校验；JavaMailSender 按 spec 动态装配缓存；凭据 SMTP_PASSWORD）；② DINGTALK_BOT（text/markdown + 官方加签 DingTalkSigner 纯函数固定向量钉死）；③ FEISHU_BOT（官方签名 FeishuSigner——key=ts+
+secret 对空串签，payload 内 sign 字段，与钉钉明确不同）；共享 R6 出站客户端 + check(webhookUrl)；authType 加 SMTP/WEBHOOK_SECRET；前端三配置分支+链步骤类型+凭据下拉。测试 connector 81 全绿（GreenMail 真发信 + 回环 HttpServer 断言 payload/加签）；真栈冒烟：三类型建模/发布/白名单拦截（6011）全通。教训：validateSpec 的 switch 是 checkType 之外的第二个类型分派点（新增类型四处同步：SUPPORTED_TYPES/parseSpec/validateSpec/credential 提取）；git add 列表混入错误参数静默吞 add——提交后必看 changed files 数 | 已随 v1.22.0 发布 |
| #119 | **v1.23.0 三模块发布**（通知中心/审批委托/回收站）：①通知中心落 auth 零新增服务——双通道摄取（MQ 组 openforge-notify 即 B2 预留组落地 / 总线关闭时 workflow NotifyClient HTTP 回退）、task.created→assignee（ROLE 按租户 fan-out≤50）、task.completed→发起人（payload 补 initiatorId/candidateRole）、收件箱 API+铃铛 30s 轮询、/users/options 轻量选人；②审批委托——查询期虚拟收件箱（myTasks 单嵌套 and 并集防 OR 优先级破坏 action IS NULL）、delegated_from 追溯、def_key 范围过滤；③回收站 MVP=物料+图纸（盘点：doc 无删除 API、BOM 无整册删除）。**EVENT_BUS 真栈首跑修 RocketMQ compose 四处缺口**（healthcheck 指向不存在端点恒 52 卡死依赖门/端口未发布/brokerIP1=127.0.0.1/JAVA_OPT_EXT 收堆）——rocketmq profile 此前从未真正起过。收口：verify 绿、smoke 35/35×3 ERROR=0、authz-probe 21 断言、新增 v123-probe 25 断言（MQ 实锤 sys_event_consumed）、docker-audit 净。实纱：两域同名 RecycleMapper → mono bean 冲突第三例（域前缀命名）；MSYS mktemp vs 原生 python 路径分歧；curl 内联中文 ANSI 转码；python `v or ''` 吞 falsy 0 | v1.23.0 |
| #121 | **v1.24.0 发布**（回收站补全+订阅通知+保留期+vitest 基线+生产 MQ）：①回收站四域化与 purge 彻底删除（StorageClient.delete 文件 GC、MinIO 同签名承接、BOM 引用护栏、doc:delete 新权限）；②notify_subscription 显式订阅制五发布事件 fan-out≤50+三域 NotifyClient 回退+通知设置 Tab+**消费者订阅面修复**（原只订 openforge-task 致发布类事件静默丢通知——真栈探针实锤）；③NotifyRetentionJob 只清已读超期（原生 JDBC 绕租户拦截器）；④vitest 基线 10 用例入 CI；⑤prod compose rocketmq profile（内网不发布端口+共享 env 默认关）。**CI 环境漂移三修**：JDK 21.0.13 attach 收紧/jsdom30 Node20 不兼容/surefire 类序平台差异跨类污染。实纱：mono 同名 bean 第五例（四域 NotifyClient→域前缀改名）；LocalDiskStorage 相对路径 startsWith 防逃逸误伤（GC 静默失效）→toAbsolutePath().normalize()；GitHub git-receive 间歇 502 需退避重试+ls-remote 双确认 | v1.24.0 |
| #122 | **v1.25.0 清欠批次**（12 项待办一次清完）：flaky 回路 180s 修复；outbox P3 重启轻量（EVENT_SCHEMA_VERSION=1+容忍规则）；notify.created 渠道分发（连接器订阅即 SMTP/钉钉/飞书站外渠道，零新增渠道代码）；回收站三域（knowledge/change/project+变更单在途护栏，metadata 判停）；图纸审签接流程（flag 门控+ECR 同款惰性回流+V5 种子）；AI 多模型分流（hint 重排保降级）；链重放按钮（断点续跑判停）；MinIO 双域就绪（真实容器测试门控——CI 匿名拉 minio 镜像 404 限流实锤）；vitest 10→14。实纱：@TableLogic 三域接入以 create 方法签名作锚会吞 @Transactional（编译错实锤）；knowledge_feedback.query_text NOT NULL；MinIOContainer 用 getS3URL()；Testcontainers 命名 *IT 不会被 surefire 跑；Docker Desktop 途中掉线重启自愈 | v1.25.0 |
| #135 | **v1.37.0 发布**（审查遗留「未逐条复核」4 项先核后修，全部属实，1 笔提交）：①**JDBC 连接器绕过出站白名单**——白名单只挂 HTTP DNS 解析器，JDBC 池直连任意 host（SSRF 变体可探测内网库）；修复=按 jdbcUrl 解析 host:port 走同一 EgressGuard.checkHost，违规上抛不伪装；**连带修复**建池 fail-fast 异常在 try 外裸 500（单测揭示，建池移入 try 承接为 fail）。②已结项项目仍可加任务——addTask 补状态校验（3007）。③链分支表达式仅运行期校验——parseBranches 设计态用运行期同款 SpEL parser 只解析不求值（6006 创建即拒）。④**持 role:assign 可操作 ADMINS 成员**（提权进组/踢出 admin）——ADMINS 成员变更仅 SUPER（2004 先于业务执行）。验证：全仓 verify 绿（17 模块，新增 9 钉子用例）；真栈断言 6011/3007/6006/双 2004+admin 放行。实纱：curl 内联中文 GBK 转码本日两次重现——JSON 体一律 python 写 UTF-8 文件+--data-binary。无迁移 | v1.37.0 |
| #134 | **v1.36.0 发布**（批三，3 笔提交含验收补钉）：①A 物料编码分类码段——编号引擎 CATEGORY 段（流水按 part_category.category_code 独立计数，周期重置可叠加 分类-日期），取号链路全透传（PartService→InternalNumberClient→internal 端点 categoryCode 参数），规则未配置时参数忽略（新旧并存，已发布编码不变）、启用未携带 1000 硬拒绝、至多一个 CATEGORY 段校验、规则页勾选。②B 提交人回避开关——openforge.workflow.submitter-recusal（SUBMITTER_RECUSAL 默认关），开启后发起人办理自己发起实例一律 2004（**先于权限判定**，指派人/角色成员也不放行自批）；审签开关读取端点 GET /drawings/review-config + 前端审签启用时隐藏 REVIEWING 直接发布/驳回（DrawingPage 用例钉住）；**mono yml 补 workflow/drawing 两键**（审签开关 mono 形态此前恒默认值——admin-initial-password 同类教训）。验证：全仓 verify 绿（17 模块）+vitest 73（含审签态用例）+新增 5 单测；真栈实纱——T-ELEC001/T-MECH001 独立计数/缺分类 1000/自批 2004/review-config 回读；浏览器验收 ENGINEER 视角（首登改密/系统菜单隐藏/按钮禁用）与 admin 分类码段交互。实纱：**Windows python 写 /tmp 实际落 D:	mp**（curl -F 000 根因）；drawing submit→startReview mono 事务内回环 30s 超时→事务回滚（强一致正确），直打 93ms 成功——**事务内回环死锁窗口实锤再现**（v1.32 评审实锤面，判停风险待观察）。无迁移 | v1.36.0 |
| #133 | **v1.35.0 发布**（审查清欠批一+批二，5 笔提交）：批一 10 项高严重度——mono multipart 键修正（上传上限实为 1MB）、Dockerfile TZ、auth V35/workflow V6 迁移（ADMINS 补绑 4 点+收回只读 menu:system；ECR 角色 ADMIN→ADMINS 含悬挂待办）、TENANT_DISABLED(2007)+登录读租户停用、workflow/projects 写端点注解、client.ts 401 按 body.code 分流（登录/改密提示不再被登出吞掉）、回收站知识域路径+七域 allSettled、委托本地时间、AI 启停保持原值、5 处 @Valid、aiChat 130s+upload 统一收口。批二——BOM 加行查环（草稿期即拒）、retryApply CAS(APPLYING 抢占)、图纸发布 CAS+版本唯一索引(V2)、文档上传预检(255/100MB)、编号引擎全量校验/停用/真预览(GET preview 不落号)/先渲染后落号、九页写按钮 hasPerm 门控、重置密码二次确认防重、检入判本人、安全日志原因映射、动态数据 created_at、SMTP 上限 30000、链类型显式拒绝。验证：全仓 verify 绿（17 模块）+vitest 72+build+冒烟 35/35；实纱——2MB 上传成功（修复前 500）、预览不落水位、停用租户登录 2007、迁移落库核对、浏览器四项验收。实纱沉淀：**Windows python 写 /tmp 实际落 D:	mp（cygpath 指向 MSYS tmp 不存在）**——curl -F 大文件 000 三连的根因；批二残留「九页按钮门控」由完成审计驱动补齐（75c96e6）。无破坏性迁移 | v1.35.0 |
| #132 | **v1.34.0 发布**（专项：管理员密码独立设置 + 联系邮箱改造 + 提交身份隐私化，4 笔提交）：①管理员初始密码可单独设置——`ADMIN_INITIAL_PASSWORD` / `openforge.security.admin-initial-password`，未设置沿用公开默认 smoke-test-2026（用户既定决策），哈希存 sys_user、明文不打印日志、首登强制改密保留；**mono fat jar 遮蔽 auth 的 application.yml（P1 审查实锤）**→ mono yml / prod compose / .env.example / helm 四处补齐透传。②联系邮箱改造：自助 `PUT /users/me` + `GET /users/me` 返 email + EmailModal 菜单入口；邮箱校验四路同口径（@Email+服务层正则+128 上限）；CODE_OF_CONDUCT 改 GitHub 渠道。③冒烟/探针四脚本改读环境变量。④新增测试 8 例（AdminBootstrap 3 / UserAdminService 3 / EmailModal 2）+ validateFields try/catch 防 unhandled rejection。验证：全仓 mvn verify 绿（17 模块）+ 前端 tsc/vitest 68/build 绿 + 冒烟 35/35 + 全新安装三路空库实纱（auth 显式/默认 + mono 显式）+ 网关五断言 + 浏览器全流程。实纱：**mono fat jar 会遮蔽模块内 application.yml——模块级新配置键必须在 mono yml 重复声明**；独立构建单模块须 `-am`（.m2 过期构件致 NotifyEventConsumer 编译错）；管道取 mvn 退出码须 `set -o pipefail`。无迁移 | v1.34.0 |
| #131 | **v1.33.0 发布**（复盘收尾+并发回归测试，2 笔提交含 README）：①**审批互斥实现修正（关键）**——concurrentActSingleWinner 真线程测试实锤 v1.31 P0-2 缺陷：lockById 后 selectById 重读命中 MyBatis 一级缓存返回旧快照（锁内重读失效；H2LockProbe 双连接实验证明 H2 行锁本身有效阻塞 1514ms，PG 同样会双推进）；修正为 WorkflowTaskMapper.lockById（SELECT * FOR UPDATE 独立 statement 穿透缓存返回锁定后最新实体）。②并发回归测试 7 例：act 并发单赢家（CountDownLatch 双线程）/重复办理拒绝/doc 并发检出单赢家/并发检入恰好一次小版本+1/BOM 发布后拒绝加行/连续升版链尾递增（A/2→A/3）/ECR 回流 detail 恰好执行一次（verify times(1)）。③P2 真_bug 三处：PermissionQueryClient clear 对齐注释（清过期后仍超限才全清）；AuthService.recordLoginFailure SQL 自增+读回判锁定；KnowledgeService.feedback setSql LEAST/GREATEST 夹取。④制度补漏：部署约束 §1 第 4 行登记 EventRetentionJob。验证：全仓 mvn 绿（18 模块）。实纱：**MyBatis 一级缓存使"锁后重读同 statement"必然读到旧快照——悲观锁方案必须用独立 FOR UPDATE 语句取实体**；python heredoc 写 Java 转义字符串 \\" 双重转义坑；GitHub 502 风暴间歇式（tag push 后台循环第 1 轮即过、确认等 150s）。无迁移 | v1.33.0 |
| #130 | **v1.32.0 发布**（健壮性收尾，系统结构复盘 P1-5~10，2 笔提交含 README）：①P1-5 BomMapper.lockById+latestVersion 链尾重算（并发 revise 不再产出同号新版 DRAFT——锁行不锁重算不够：老 BOM 状态不变，须按同 parent+type 链尾（id 最大）重算 nextVersion）；doc/drawing checkIn 改 setSql("version_minor = version_minor + 1") 条件更新（affected=0 报并发变更）。②P1-6 OutboundHttpConfig 加 setDefaultRequestConfig（response 15s/connectionRequest 5s）——共享客户端层一处修复全族受益（钉钉/飞书 bot/AI 连通测试），慢速调用可 per-request 覆写。③P1-7 gateway 全局 response-timeout 130s（GATEWAY_RESPONSE_TIMEOUT_SECONDS 可配，兼容 LLM 链 120s clamp；普通 API 由前端 30s+后端超时兜底）+ ai/gateway chat 端点 threading.Semaphore（AI_MAX_CONCURRENT_LLM=8——sync 端点跑默认 40 线程池，LLM 全挂时不挤占 /healthz）。④P1-8 EventRetentionJob（auth，表 owner）：outbox 仅删 sent_at 非空超期行（未发送不删）/consumed 超期全删，30 天默认分批 500，EVENT_RETENTION_DAYS=0 关闭——六类表保留任务齐。⑤P1-9 前端双击守卫（ChangePage confirmLoading/DocPage uploading busy；后端真幂等键记观察项——需产品级设计）。⑥P1-10 drawing uploadFile 去 @Transactional（对齐 Doc 模式：行插入 autocommit 失败孤儿文件周清扫兜底；事务内 readAllBytes+落盘占 mono 单池 8 连接）+ Drawing/DocMinioStorage okhttp 显式超时（5/60/60s）。验证：全仓 mvn 绿+前端 66/66+tsc 0+smoke 35/0（Docker Desktop 中途摔线，Start-Process 拉起自愈重验）。实纱：GitHub 502 风暴期 push 假成功 "up-to-date" 反复出现（ls-remote 比对拦下两次）、发版各确认步骤均需多轮退避。无 Flyway 迁移 | v1.32.0 |
| #129 | **v1.31.0 发布**（R26 并发正确性专项，系统结构复盘驱动，2 笔提交含 README）：复盘方法=4 路专项扫描（JVM 并发/事务边界/资源幂等/数据层）+主模型高危逐行复核，结论"JVM 层并发纪律优秀、DB 层防线系统性缺位（零 @Version/零条件更新）+事件消费 at-most-once"。P0 六项：①AbstractEventConsumer `process()` 模板——失败补偿 DELETE 幂等行再上抛（重投可再处理）+INSERT 异常分类（仅 DuplicateKey 跳过，DB 瞬断上抛），4 消费者接入+6 用例；②WorkflowEngine.act 入口实例行 FOR UPDATE+锁内重读（同任务双推进/或签互覆死锁/会签双等待挂死三场景全解；锁顺序单一无互等）；③REFERENCE 校验补 tenant_id；④doc/drawing checkOut CAS 独占；⑤ECR detail/drawing syncWorkflowReview 值不变 CAS 抢占防双执行；⑥Part/BOM transition 前置状态条件更新+编辑删除带草稿条件+BOM 五草稿行操作事务化 claimDraftBom 占位。P1 四项：register 定点 UPDATE 不动 status；outbox afterCommit 回写 sent_at；drawing @Lazy 自代理（事务恢复+ECO 双触发消除）；ECR link_key 列唯一（Flyway V4__ecr_link_title_unique——实纱：首版 (tenant_id,title) 唯一被测试暴露"人工 ECR 同名合法"，改 link_key 精确语义+@JsonIgnore 防外部占坑）。验证：全仓 mvn test 绿+mono 真实栈 smoke 35/0+新增 AbstractEventConsumerTest 6 例。实纱：Mockito 5 varargs 的 any() 在 varargs 位吞整个数组致 matcher 静默错位（stub 失效无告警，须全精确 eq）；Bom 实体无 updated_by 列（Part 有——同族实体字段不同步）。含 Flyway 迁移 change V4 | v1.31.0 |
| #128 | **v1.30.1 发布**（C10 告警邮件渠道，1 笔提交）：monitoring 栈加 Alertmanager v0.27.0——compose `configs.content` 环境插值渲染**双模式**（未配 SMTP_HOST/ALERT_RECIPIENTS 走 drop 路由零配置起栈；配了走邮件：critical 30s/4h、warning 5m/12h、恢复随发）；prometheus.yml 补 alerting 段（规则文件头注释预留设计位）；B1 维持门控/B2 暂无判定落清单（**v1.30 清单 A/B/C 三组全闭环**）；二开指南用法+部署约束 §2 登记+基线 v1.30.0。孤立栈实测：drop 模式 9 条 ServiceDown active 送达 /api/v2/alerts；SMTP 模式密码含 `#&\` 原样安全渲染、容器重建后告警重新送达。实纱：①busybox printf '\n' 不换行（YAML 单行化）；②`name: null` 被 YAML 解析为 nil → "missing name in receiver"（receiver 名勿用 null）；③sed 转义链两层引号折叠后 busybox sed "unmatched /"（esc 方案废，configs.content 原生插值根治——纯文本替换密码特殊字符全安全）；④MSYS 把 docker exec 的 /tmp 路径转成 Windows 路径（MSYS_NO_PATHCONV=1）；⑤孤立 monitoring 栈 targets 全 down 正好触发 ServiceDown=免费链路验证器。零应用代码/无迁移 | v1.30.1 |
| #127 | **v1.30.0 发布**（v1.30 待办清单 A 组 4 项，1 笔提交）：①A1 Home 工作台测试 3 例——统计卡 Object.values 求和断言（2+4/3+2/1+2）、echarts 整模块 stub（jsdom 无 canvas；画布标题不进 DOM，改 setOption 参数取证）、API 全挂归零降级不初始化图表；**页面覆盖 23→24/24 全页，vitest 63→66**。②A2 SecurityDefaultsChecker 弱密钥长度校验——非默认但 <32 字节（UTF-8 字节计，对齐 yml 注释与 HS256）WARN + `openforge_weak_secret_length` 计数，JWT + internal-token 三键位覆盖；新增 5 测试（common 12→17）。③A3 门控复评制度进《部署约束》§4 第三条（判据+复评日期+季度扫描防僵尸）。④A4《架构文档》三处 HPA 愿景态标注（§2.1 †脚注/§6.1 弹性分级/§9 引用块补 §3 链接——与部署约束 §3 反向引用闭环）。顺手修：DelegatesPage 撤销用例 27 文件满载下 5s 超时（单独跑绿、无模块交集）加 per-test 15s（CI 慢机先例）。实纱：问候语+用户名同处一个 Title 的多个 text node，getByText 精确串不命中须正则；push disconnect 后重跑显示 "up-to-date" 但 ls-remote 仍旧 SHA（假成功实锤再现，双确认必须）；打 tag 需本地先有 merge commit 对象（fetch 502 后 cat-file 不存在 → 重 fetch 再 tag）。无迁移/无配置变更 | v1.30.0 |
| #126 | **v1.29.0 发布**（R14 测试基线补全五批，纯测试批次 1 笔提交）：17 页 36 例——核心四域 Material（含 v1.28 详情抽屉+关联图纸反查断言）/Doc/Drawing/Bom；Change（含流程不可达降级文案）/WorkflowDefs/Project；管理面 Role（成员弹窗+搜索式选人+分页计数）/Org/SecurityLog（双 Tab）/NumberRule/Tenant/Module；Knowledge/MetaObjects/ObjectData（自动选中首个已发布对象）/LayoutDesigner。**页面测试覆盖 9→23（除 Home 布局目录外全页），vitest 27→63**。实纱：metadata 域 MetaPageData 分页字段是 items 非 list（mock 形状对齐三处踩坑）；antd Tree 在 jsdom 虚拟列表零高度下不渲染节点文本（树断言退数据面：fetch 调用+容器挂载）；CI 慢机用例照旧锚定正则+per-test 15s。无后端改动/无迁移/无配置变更 | v1.29.0 |
| #125 | **v1.28.0 发布**（R25 补全与收敛，v1.27 交接清单剩余项清欠，7 笔提交）：①P2 补全——WorkflowClient.findByBizWithHealth（BizLookup 区分无实例/服务不可达）+ EcrDetailResponse.flowReachable + 前端降级文案；EmbeddingClient 降级 warn+embedding_fallback_total；common SecurityDefaultsChecker（生产形态默认密钥醒目 WARN+计数）；NumberRule 单实例语义注释。②P3 补全——MaterialPage 详情抽屉（by-part 关联图纸反查）；InstanceDetailDrawer 组件（待办+变更两处）；RoleAdmin 远程搜索式选人（前 100 截断修复）+角色表分页；删 5 个零引用 API 封装（client.ts del/put 清单过时实有调用未动）。③P5——common 三基类 InternalNumberClient/InternalNotifyClient/InternalAuditClient 收敛 11 份同构拷贝（四 Notify 子类 @Value 默认值保留零漂移；drawing NumberClient/connector AuthAuditClient bean 名域前缀规范化——by-type/Qualifier 已核）；ai print→logging+nl2sql 根因。④Ecr/MetaPublish 事务重构**判停**（原子性是设计语义；防线已够；重启条件=连接池告警/启动超时工单，见待办清单批次注记）。实纱：改生产调用面必同步测试 stub 面（findByBiz→WithHealth NPE 三处）；单模块 -pl 跑用 .m2 旧 common jar（全仓 reactor 才对）。收口：后端 18 模块全绿+前端 27/27+build+smoke 35/0×3+robust 13/0+v123 32/0+authz 21/0；无 Flyway 迁移 | v1.28.0 |
| #124 | **v1.27.0 发布**（R24 健壮性收口，v1.27 交接清单 §3 建议批次 15 项全清）：①**P1 故障放大器×8**——common 新增 InternalRestClientFactory（connect 3s/read 10s，LLM 30s）23 处裸建客户端全量接入（gateway WebFlux 隔离内联）；AfterCommit 事务边界助手（Doc/Workflow 通知回退移出事务，Part/Bom 样板收敛）；EventOutboxRelay producer 属主过滤（多服务不再互相代发）+死信指标；CRON 调度单实例护栏注释；前端 fetch AbortSignal.timeout（GET 15s/写 30s）；链骨架占位 URL；ModuleRoutePlan 裸端口推断告警（portInferred+周期 WARN）；EcrService 损坏载荷留痕。②**P2×3**——AbstractEventConsumer 挂 mq_consumer_up gauge 四消费组接线；三域周对账孤儿清扫（StorageClient/VectorStore default 列举+Local/MinIO/pgvector 实现，悬空只报告）；审计失败/事件丢失/outbox 死信三指标 + Prometheus 4 条告警。③**P3×3**——单步正式调用入口（试运行/正式调用并列）；凭据编辑（secret 留空=不覆盖）；showTotal×9 表（重点死信积压）。④**P4×2**——CredentialServiceTest 6 例（加密存取/轮换回落/校验拒绝）；vitest 首批四页 13 例（Login/Integration/UserAdmin/Delegates）。⑤P5：Placeholder.tsx+monitoring;C 清理。实纱新增：pipe 后 `$?` 取的是 tail 退出码（mvn 验证假绿两轮，改重定向文件+独立 echo）；批量插桩多行 log.warn 中间锚点会把语句插进参数区（connector AuthAuditClient 编译错，检查后修复）；CI 慢机 vitest 稳定性——两字按钮名须锚定 `/^停\s*用$/`（否则误匹配"批量启停"）+慢用例 per-test 15s；MinIO listObjects 返回 Item 须 .objectName()。真栈收口：smoke 35/0×3 + robustness 13/0 + v123 32/0(+1 EVENT 条件段) + authz 21/0；后端 18 模块全绿；无 Flyway 迁移 | v1.27.0 |
| #123 | **v1.26.0 发布**（剩余项全清+健壮性轮）：①动态对象回收站——探底修正（deleted 列/软删端点早已有，判停理由过时，教训=判停项重启前先探底现状），补 recycle/restore/purge 三端点；②渠道模板预置（presets 端点四模板+前端选类型自动预填）；③**R23 健壮性专项**（新增 scripts/robustness-probe.sh 13 断言：畸形输入/幂等/burst 不丢不重/内部面/重启持久性）——**真 bug 修复 agentId≤0 放行**；④MinIO 灰度就绪件（healthcheck+minio-init 桶自动初始化；实启动受阻镜像拉取 denied）。实纱：通知 title 前缀致探针 LIKE 锚定开头查不到（假失败三连根因，诊断日志实锤 insert 全成功）；Git Bash 后台 & job 不执行（burst 20 条全静默未发→串行化）；**tag 打错事故**——merge 成功但 fetch 502 致本地缓存旧 main，tag 指向旧 merge SHA，发现后删远端 tag 重打（教训：打 tag 前必须核验 origin/main=PR merge 提交） | v1.26.0 |
| #116 | **README 重塑（docs-only）**：9 张真实环境截图入册 docs/screenshots/（登录/工作台/物料/图纸详情 PDF 预览/流程设计器画布/编排链画布/BOM/知识库/AI 助手，主画廊 6 + 折叠 3）+ ASCII 架构框图 → Mermaid flowchart（GitHub 原生渲染）+ 首屏版本流水账折叠为 changelog + 功能矩阵补集成编排器/企业级安全两行 + CI 徽章 | 已随 v1.21.0 发布 |
| #115 | **图纸管理 openforge-drawing（:8095）**：四表 drw_*（档案/三类文件/发布快照/物料关联）+ 编号引擎取号（V29）+ 检入检出 + 状态机（submit/approve/reject/obsolete/revise 大版本升版）+ 发布快照（对齐 PartVersion）+ 流式下载端点（平台首个）+ drawing.released/obsolete 事件入 connector 触发白名单 + 前端 DrawingPage（PDF/图片内嵌预览）+ mono 10 模块 + 权限种子 V27/V28；**dev-up 启动期 OOM 根治**（AppCDS 仅 gateway——业务服务 A/B 收益仅 2-4% 而训练跑瞬时+1 JVM、构建护栏防栈运行中重打包）；实纱：mono LocalDiskStorage bean 名冲突/父 pom 未绑定 repackage goal（漏则无 -exec.jar）/Git Bash curl -F 不做 MSYS 路径转换（smoke cygpath 修复）；设计文档《OpenForge-图纸管理设计》入册 | v1.20.0 |
| #114 | **SSRF 根治（R6，生产前必须项闭环）**：EgressGuard.resolveValidated 解析+校验公共入口 + EgressPinningDnsResolver 挂 httpclient5 DnsResolver（解析即校验·所解即所连，重绑定 TOCTOU 窗口归零）+ OutboundHttpConfig 共享出站客户端（重定向禁用保持）；HttpRestConnector/AiProviderService.test 两路径迁移（重试/1MB 流式截断/脱敏/消息格式等价）；httpclient5 收编（BOM 管版本，JDK HttpClient 无解析器注入点）；EgressPinningDnsResolverTest 5 + connector 68 全绿 + 冒烟 28 全绿；出站脱敏代理通道（与 ai-gateway 外呼合并）仍列路线项 | v1.19.0 |

## 关键架构决策（已实施）

1. **模块注册机制**：openforge-module.yml 自描述 → auth sys_module 注册表 → 网关 DB 动态路由 + 启动自检（route-missing → DEGRADED）→ 依赖守护（BROKEN/4020/4022）→ 前端菜单注册表驱动
2. **事件总线 B2**：EventPublisher（信封 eventId/tenantId/traceId + 熔断 60s + outbox 原子落库）→ EventOutboxRelay（60s 补发）→ AbstractEventConsumer（幂等 sys_event_consumed + 租户回填 + MDC 串联）→ 死信 %DLQ%；EVENT_ENABLED=false 回退同步 HTTP（本地/CI 零依赖）
3. **多租户**：JWT tenant 声明 → 网关 X-User-Tenant → TenantLineInnerInterceptor（全局表清单 GLOBAL_TABLES）→ 动态表显式 tenant_id 过滤 → 文件 tenant/{id}/ 前缀
4. **pgvector**：VectorStore 接口（租户感知）→ InMemory（默认 memory，H2）/ PgVector（vector-store=pgvector，SQL 级租户过滤 + HNSW + @PostConstruct 程序化建表）；compose PG 镜像换 pgvector/pgvector:pg16
5. **性能知识制度化**：画像文档 §5 自检清单（设计期四问/实现期/合并门）→ PR 模板强制勾选 → MAS 验证器 V2+ → CONTRIBUTING 合并门
6. **流程可视化设计器**：自研 SVG 画布（零依赖）——bpmn-js 评估后否决（引擎为自有 JSON 非 BPMN 2.0，XML 双向映射层是纯开销 + bpmn.io 水印条款）；条件出口由 rules[].to 渲染（expr 标注），edges 仅存 START/APPROVAL 顺序流，部署前规范化剥离死边；节点 x/y 随定义 JSON 原样存储（引擎忽略未知字段，集成测试钉住契约）

## 下一步（按优先级，2026-12-06 重建——v1.48.0 批已发版并清出；供下个会话使用，旧清单中已交付/已判停项全部清出，划出项备查见文末）

**A. 待用户拍板（未拍板不开工）**
- **三项待拍板问题的 issue**：**暂不登记**（用户 2026-12-06 决定），要登记时下面三条的描述现成。其中「步骤命名」是编排画布 e2e 批唯一未修的缺陷；审查提示：新增节点现在预填 key 作显示名，用户更容易碰到改名丢失。
- **编排链步骤命名（编排画布 e2e 批发现，未修）**：画布「节点名称」改了保存重开即丢（`flowToChain` 不写 name、后端 `ChainSpecs.normalize` 不保留），key 在界面上也不可改——步骤没有任何可持久化的名字。候选：(a) 步骤 spec 增可选 `name`（后端 normalize 保留 + 前端读写，引擎忽略，存量零迁移）；(b) 不做显示名，隐藏步骤的「节点名称」输入、改为可编辑 key；(c) 维持现状。
- **链内是否支持通知类步骤**：前端 v1.22 把 SMTP / 钉钉 / 飞书加进步骤类型下拉，后端 2026-11-28 审查把链内步骤收窄到 HTTP / JDBC 两型——v1.48.0 已按后端契约收窄前端下拉。若需要「校验 → 发通知」这类链，要放开后端 `ChainSpecs.parse` 的类型校验并补集成测试。
- **步骤面板未应用修改的交互**：v1.48.0 只补了常驻提示（面板改动须「应用到步骤」才写入节点，直接关抽屉即丢）。候选：(a) 关抽屉时自动应用合法修改；(b) 有未应用修改时关抽屉先确认；(c) 维持现状。
- **对象建模页补服务端分页与搜索（#164）**：后端 `GET /meta/objects` 现只有 page/pageSize、按 id 倒序，前端固定只取首页 50 条且无搜索——已发布对象永久留存，较早的草稿会跌出界面可达范围（无法编辑/发布）。是补「关键字过滤 + 服务端分页」，还是与「对象下线」能力一并设计（下一条本地库清理的前置）。
- **低代码对象版本号口径**：发布成功提示显示快照版本（v1），对象列表与数据页显示对象版本（发布 +1，F2 设计 §5 的成文约定）——统一展示口径，还是补「新版本流程」把 +1 的语义落地。
- **BOM 页功能完整度**：新建 BOM / 提交发布 / 版本对比三项没有界面（目前只能走 API）——是否补界面。
- **动态记录回收站**：后端 recycle/restore/purge 端点齐全，前端没有任何入口（通用回收站页只有七个固定业务域）——是否补界面。
- **#138 mono 事务内回环根修**：重启条件已满足，量化证据已评论至该 issue。候选：(a) 维持判停，接受负载下的孤儿待办；(b) 中间缓解——afterCommit 通知回环改为连接归还后异步执行（连接需求 3→2，窗口收窄但不消除）；(c) 根修——命令消息 outbox 化。
- **本地 dev 库清理**：孤儿流程实例与待办；e2e 发布的固定对象 `e2e_device`（表、权限点、模块注册与菜单入口；没有删除入口——要清理需手工 SQL，或先补「对象下线」能力）；e2e 连接器的软删行与执行日志（每轮累积，仅本地库）及 2026-12-04 遗留的一条草稿 `e2e_hook_mx8v92cf`。

**B. 信号驱动组（未触发不开工，判据见对应 issue/部署约束 §2/§4）**
1. **MinIO 真容器端到端验证**——接线与双域 IT 已就绪（v1.42：compose 全量透传 MINIO 连接 env、IT 改外部端点直连模式），**阻塞于当前网络 Docker Hub 系镜像拉取全面 denied**（2026-12-04 重试仍 denied）；镜像可用后在 `backend/` 目录按部署约束 §2 一键补验（`EXTRAS=1` + `OPENFORGE_MINIO_IT=1 mvn -pl openforge-doc,openforge-drawing -am test -Dtest='*MinioStorageTest' -Dsurefire.failIfNoSpecifiedTests=false`）
2. **#143 后端真幂等键**——观察项：真实使用出现重复建单工单时，按创建类端点清单分批补 Idempotency-Key
3. **#145 门控组**——CADConverter（需转换二进制）/ 新内置连接器类型（需场景输入）/ 链断点续跑（链 >5 步）/ Milvus·SkyWalking·Grafana（随规模）
4. **规模化议题**——多租户数据量增长后的分区/归档、多消费组扩容（随规模信号）

**C. 可自主开工的工程候选（按价值排序）**
- Playwright e2e 再扩面：编排画布已覆盖（10→13 路径）。下一批候选：集成页其余三个 Tab（凭据库 / AI 模型 / 死信重放——重放是写路径且与连接器闭环）、工作流设计器画布（同一个 `FlowDesigner`，SVG 可驱动性已验证）、回收站页与系统管理页（用户 / 角色 / 租户）。每批 +1~2 路径，#144 模式复制；出站类契约用进程内回显服务
- 契约层回归扩面：contract-snapshot 真栈形状快照按页扩（Doc/Connector 关键字段）
- 连接器模板变量说明展示：presets 的 `variables`（变量名+说明）前端未使用——可做成占位符提示

**已完结（从旧清单划出）**：mono 刀 2 评估完成不实施（回环均有缓存/低频，直调化收益≈零，见 mono 设计 §3.2）· 连接器与行业模板包 = #145 门控（需外部场景输入）· Milvus/Neo4j/ES = 随规模引入

**近期已完成（旧清单划出备查）**：站内通知/审批委托/回收站（v1.23）· 订阅通知/保留期/vitest 基线/rocketmq profile（v1.24）· 动态对象回收站/渠道模板预置/健壮性专项（v1.26）· 通知渠道全家桶 SMTP/钉钉/飞书/WEBHOOK（v1.22）· 审签接流程/多模型分流（v1.25）· R14 全页 vitest（v1.29）· MinIO 灰度就绪件（v1.26）· 流程工具化四脚本+起栈冒烟门（v1.40）· 契约层 e2e 四骨架（v1.41）· 协作 e2e 两路径 + 契约快照（v1.43）· 文档/连接器模板流 e2e 两路径 + 「从模板新建」链路修复（v1.46） · 契约层 e2e 10 路径 + e2e 类型检查进 CI + BOM 页四处缺陷修复 + 审查遗留四项处置（v1.47）· 编排画布 e2e 13 路径 + 画布四处缺陷修复（v1.48）

### v1.11.0 冒烟证据快照（2026-09-05）

- **网关链路**：login→JWT→注册表 8/8 ENABLED→动态路由 10/10 前缀穿透→业务数据回流（parts/docs/projects/changes/knowledge/workflow/meta 直连断言；boms/part-categories 为 POST-only API 形状，链路同样穿透）；`/actuator/module-routes` 现场返回 `brokenModules:[]`（#92 生效）
- **浏览器级**：登录→注册表驱动菜单 8 模块→工作台真实计数→设计器画布（#94 缺陷发现+修复+现场复验三点坐标断言）。注意：IAB 自动化的 Playwright locator click 与 CUA 坐标 click 均不触发 React 合成事件——用 `evaluate` 程序化 `.click()` 可靠
- **AI 网关（离线模式）**：healthz llm_online=false / chat 降级提示 / sql validate LIMIT 强制+表白名单 / doc-parse degraded 规则抽取 / NL2SQL 按设计要求在线配置
- **CDS 校准**：业务服务 A/B 收益仅 ~2-4%（详见画像 §8.3），gateway -36% 为无 DB 特例

## 工程约定（全程遵守，遇新坑追加）

1. feature 分支 → PR 到 dev → CI 三语言全绿 → squash 合并；release PR → main（merge commit）→ tag → GitHub Release → 回灌 dev
2. 每刀 `mvn verify` 全绿 + 相关测试；Testcontainers 不可注释
3. 本机 JAVA_HOME 指向 JDK 8，构建前 `export JAVA_HOME="C:\Program Files\Java\jdk-21.0.11"`
4. 运行中 JVM 锁 jar——重打包前先停进程
5. **性能自检**：PR 模板合并门强制（内存上界/聚合下推/默认值显式/调度格式/环境画像），详见 docs/OpenForge-性能与容量画像.md §5
6. Windows 注意：WSL2 `.wslconfig` **默认 2GB**（仅 PG；extras/rocketmq/nacos 场景 4GB，模板有注）；Docker Desktop 闪退（wsl.exe 0xc00000fd 栈溢出）处置=完整杀进程（Docker Desktop/com.docker.backend）后重启，必要时 `wsl --shutdown` 先行
7. **文档断言「已落地」必须以 diff 为准**（#62 教训：commit message 称服务 JVM 已加 SerialGC/Xss512k，实际只落 MAVEN_OPTS，服务 JVM 跑了三版默认 G1——#86 才实装，见性能画像 §8.2）
8. **合并门前必须有真实网关链路冒烟**（#90 教训：MockMvc/Testcontainers 直连测不出网关动态路由/注册表链路缺陷——动态路由自 A4 交付以来从未真实生效，直到 #90 首次全链路冒烟才暴露；凡动网关/模块注册/路由，冒烟为合并门强制环节；**一键执行：`./scripts/smoke.sh`**——登录→注册表自检→8 业务域穿透 13 项断言，dev-up 后即可跑，full/mono 通用，含负向自检）
8. GitHub 间歇 502/startup_failure：空提交重触发 / close+reopen / 等待平台恢复；stacked PR 基分支被删连坐关闭 → rebase + 重建 PR
9.5. **Git Bash curl 实纱**：`-F "file=@/tmp/x;filename=y"` 复合参数不做 MSYS 路径转换（Windows curl 读不到 POSIX 临时路径，静默空响应）；`--data-binary @/tmp/x` 纯路径形态可以。multipart 上传统一 `cygpath -w` 转换后传 Windows 路径（smoke.sh 图纸节先例）
9. **前端交付合并门 = 浏览器级真实打开**（#94 教训：设计器只读预览自 #82 交付以来从未被真实打开——构建绿 + locator 断言测不出"节点全叠原点"这类视觉缺陷；自动化时 React 合成事件对 locator/CUA click 无响应，用 `evaluate` 程序化 `.click()`）；#101 扩展：**新页面交付走全页面巡检**（15 界面逐页，检查错误提示/表格渲染/空态一致性）——实锤了分页结构这类"构建绿但用户可见坏"的接口契约缺陷
10. **大版本测试/更新收尾必做 Docker 资产盘点**：`./scripts/docker-audit.sh` 分析 + `clean` 清理（十二轮实测 12.7GB→1.8GB：失败构建缓存 6.3GB/判停路线 ES 2GB/废弃选型 rabbitmq/悬空层/孤儿卷）。判定锚点已脚本化——保留=运行中容器引用 + `openforge*` 自建产物，其余（含 compose 有定义但零运行的 extras 镜像）一律清掉，需要时重拉分钟级；**先分析后 clean，clean 前过目孤儿卷清单**
11. **v1.46 实纱四条**：① vitest / Playwright 只转译不做类型检查——改 `src` 后必须 `npm run build`（`bodyTemplateOf` 的 `undefined` 类型错在 vitest 全绿下漏到 build 才翻红；e2e 目录不在 `tsc -b` include 内）；② 探针翻红先怀疑探针自身的环境假设（端口/栈形态/默认池）——「负载后首跑波动」误登记的真因是脚本硬编码 8081 与重启不带 PROFILE；③ `Map.of` 迭代序每个 JVM 实例随机，需要确定顺序的序列化用 `LinkedHashMap`；④ 发布文稿里的计数（审查条数/严重度/测试数）发前交叉核对——PR 正文、Release 说明、issue 草稿同源易漂移，公开后以 commit message 与 README 为准回查
12. **v1.47 实纱五条**：① 审查报的「连点 / 防重」类缺陷，先查组件库的内建行为再动手——antd `Popconfirm` 接 async `onConfirm` 自带防重入；「钉子换回修复前代码必须翻红」正是拦住冗余修复的机制（那条钉子修复前是绿的，才查出真相）；② vitest 的 `vi.clearAllMocks()` 只清调用记录、不还原 `mockResolvedValue` 持久实现，会泄漏到后续用例——用例自己声明前置状态；③ 声明「build 绿」之前，确认 build 是在最后一次 src/测试文件改动之后跑的（独立审查阻塞项：新单测夹具缺字段，vitest 全绿而 `tsc -b` 报错）；④ 固定键续跑的 e2e 不假设目标在列表首页，不可逆动作之前核对既有数据与用例完全一致；⑤ RTL 的 `findBy*` / `waitFor` 默认只等 1s——偏重的 antd 页面测试整文件 `configure({ asyncUtilTimeout: 30000 })`；**等待上限与用例超时要一起按实测定**——只放宽等待、不放宽用例超时，等于把瓶颈挪了个地方（v1.47.0 收口后放宽到 15s，v1.48.0 收口后同一条用例又抖：等满 15s，且压载下单条用例要 51~93s，旧的 30s 用例超时同样不够；现为等待 30s + 重用例超时 120s）
13. **编排画布 e2e 批实纱六条**：① 自动化零覆盖的界面，第一条 e2e 首跑翻缺陷的概率极高——编排画布自 v1.18 起只有一次人工巡检，三条路径翻出五处；「只有构建绿」的功能优先排 e2e，而不是再加一轮人工巡检；② 「试运行 / 预览」类入口执行的是已保存数据时，编辑器有未保存修改必须拦——否则结果与画面不符还显示成功（比报错更难发现）；③ 前后端各自扩展没人对齐，会留下「选了填完也永远存不上」的死选项（链内步骤类型：前端 v1.22 加到五型、后端 11-28 审查收窄到两型，存活八天）——下拉选项集合值得用 `optionTexts` 钉一次；④ Playwright 驱动 SVG 画布用真实指针事件即可，但开合动画期间别算坐标、别落指针：Modal 缩放动画里包围盒被缩小，抽屉「内容已隐藏」不等于「遮罩已撤」（关抽屉后立刻拖连线 3 次全败，中间隔一次点击才侥幸通过）；⑤ e2e 里按钮名的正则别写成字符串（`'编\s*排'` 是字面量，按原样匹配不到）——图标按钮的 accessible name 带图标前缀，仍然只锚尾部；⑥ 新钉子必须做「撤掉修复后翻红」验证，否则可能钉在不出问题的分支上——「焦点归还」的钉子最初放在直接点按钮打开的弹窗上（那条路径本来就没问题），撤掉修复照样绿；挪到出问题的路径、并把断言从「页面文字里包含」收紧为「焦点元素所在按钮就是它」之后才钉住

## 已知技术债 / 遗留

| 项 | 说明 |
|----|------|
| Nacos 回路测试 Harness | **已清偿** #93——publish 读可见性竞态实锤（退避重试），CI NACOS_LOOP_TEST 常开合并门（容器模式固定端口） |
| optional:nacos import 副作用 | **已清偿** #93——8 服务 test yml import 默认翻空（blank 才彻底跳过 loader），运行时由 dev-up NACOS_CONFIG_IMPORT="" 承担 |
| Grafana 看板告警规则 | 看板模板已内置，告警规则/通知渠道随部署环境补 |
| outbox P3（Schema 治理） | **评估判停**（v1.12.1 会话）——1 消费者规模成本>>收益；重启条件见 B2 设计 §7（消费者≥3/破坏性变更/事件≥10） |
| 动态元数据 TTL 缓存 | **已清偿** #84——PublishedMetaCache（租户键/TTL 30s/500 上界/afterCommit 驱逐） |
| 日志表保留期清理 | **已清偿** #84——LogRetentionJob（180 天可配/每日 03:30/分批 500 选删） |
| bpmn-js 流程设计器 | **已交付** #82——自研 SVG 画布实现（非 bpmn-js 库，决策见架构决策 6） |
| SkyWalking | 随规模引入（agent ~100MB 开销） |
