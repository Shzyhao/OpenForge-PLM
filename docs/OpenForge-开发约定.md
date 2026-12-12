# OpenForge 开发约定

> 本文是开发层面的硬纪律汇编，每条背后都有真实实纱背书（来源标注在括号里）。流程/发版制度见
> [CONTRIBUTING.md](../CONTRIBUTING.md)；多轮测试方案见 `docs/OpenForge-多轮测试方案-*.md`。
> 配套工具：`scripts/verify-all.sh`（统一验证入口）、`scripts/check-syncpoints.sh`（同步点交叉检查）、
> `scripts/release.sh`（发版脚本化）、`scripts/handoff-snapshot.sh`（交接事实段）。

## 一、架构形态与分层

- 三语言：`backend/` Java Spring（17 业务/基建模块 + `openforge-mono` 单体聚合）、`frontend/` React+TS、
  `ai/` Python；网关（WebFlux）动态路由。
- **mono 与 scale-out 双形态并存是红线**：任何改动都要在两种形态下成立。
  - 同名 bean 必须 `{Domain}{Name}` 显式命名（AuthAuditClient、PartRecycleMapper 两次冲突实锤）。
  - mono 的 `application.yml` 必须补齐各域配置键（workflow/drawing base-url 漏过、
    `server.servlet.multipart` 写错前缀实为 1MB 上限实锤）。
- 横切基建在 `openforge-common`/`starter-*`：出站调用统一 `InternalRestClientFactory`
  （connect 3s/read 10s，禁裸建 RestClient）；内部调用三基类
  `InternalNumberClient/InternalNotifyClient/InternalAuditClient`；`AfterCommit` 事件模板；EventOutbox。

## 二、模块内布局与后端写法

每域固定六包：`controller / dto / entity / mapper / service / client`。

- **数据库变更一律 Flyway 迁移**：`db/migration/<域>/V{n}__xxx.sql` 递增；种子（权限码/角色绑定/流程模板）
  也走迁移。种子绑定的角色名要跟改名链走（ADMIN→ADMINS 漏迁移致 ECR 审批无人可办）。
- **权限三层对齐**：`@RequirePermission` + 码位种子（写 `part:create`、读 `*:view`）+ 前端 `hasPerm` 门控；
  平台级资源（租户/编号规则/流程定义）加平台租户(0)守卫。
  - 改权限注解前先 grep 全文件既有注解（knowledge 重复插入后误删全部实纱）。
  - 新增权限码必须同步测试的 `PermissionQueryClient` stub 权限列表。
- **写路径并发纪律**：状态机变更一律 CAS 条件更新或 `FOR UPDATE` 行锁；整行回写改
  `LambdaUpdateWrapper` 定点更新；事务内禁 HTTP 回环——通知/事件用 `AfterCommit` 移出事务，
  跨服务命令走 outbox。
- **事件面**：RocketMQ 由 `EVENT_BUS=1` 开关、总线关闭回退 HTTP；消费端 at-least-once + consumed 表
  幂等 + DLQ 认领式重放。**扩事件映射必同步查 consumer 的 subscribe() 清单**（doc.released 静默丢失实锤）。
- **错误返回**：统一 ErrorCode body（code/message），HTTP 映射集中在异常处理器
  （2004→403；MockMvc 断言用 `isForbidden()`）。
- **入参校验按列宽写，同一资源的写入口逐个对**：`@Valid` + `@Size` 与 DDL 列宽同口径（角色名 128 /
  描述 255），创建有的编辑也要有——角色编辑接口漏了 `@Valid`，超长值要到落库才被列宽兜底拦下
  （1000「数据不合法」+ 一行 WARN，报错点不到字段）。边界测试两头都钉（255 落库 / 256 拦下且不落库），
  断言只认报错点到的字段名——校验文案随 JVM 语言环境变（本机实测「description: 个数必须在0和255之间」），
  别把整句文案写进断言。

## 三、同步点清单（改一处动五处）

| 改动 | 必须同步的点 | 漏配症状 |
|---|---|---|
| 新权限码 | V 迁移种子 → 注解 → 前端门控 → 测试 stub | 上线即 2004 |
| 新连接器类型 | SUPPORTED_TYPES / parseSpec / validateSpec / credential 提取 | 四处报同一句「不支持的连接器类型」 |
| 新事件 | emit → consumer 订阅面 → ingest 映射 | 事件静默丢失 |
| 新触发主题 | connector yml allowed+subscribe → mono yml allowed+subscribe → `TriggerSpecs.DEFAULT_TOPICS` → 前端 `EVENT_TOPICS`（四处共六份清单） | UI 选不到主题 / 保存被拒 |
| 新服务 | repackage execution → module-routes → dev-up SERVICES → prometheus exposure | 路由 500 / 监控盲区 |
| 生产方法签名变更 | grep 全仓调用方 + 测试 stub 面 | 编译错/NPE（assignRoles 三轮实锤） |

以上第 1/2/4 类与触发主题白名单已由 `scripts/check-syncpoints.sh` 机器检查（PR 前跑，CI 可挂 `--strict`）。
触发主题这组两次漂移（v1.39 Java 兜底/mono yml 漏 notify，v1.46 前端下拉漏 notify）才补上机器检查——
**同一份清单在仓库里出现第二份拷贝时，就该进同步点脚本**。

## 四、前端约定

- 所有请求走 `src/api/client.ts`：401 按 body.code 分流（输错密码不被登出）、GET 15s/写 30s
  AbortSignal 超时、上传统一收口、非 JSON 体兜底提示。**禁止页面裸 fetch**。
- 每页配同名 `.test.tsx`（vitest+RTL；jsdom 需 matchMedia/ResizeObserver polyfill）；
  写按钮一律 `hasPerm` 门控对齐后端码位；测试注入权限上下文。
- **stale-closure 规**：异步加载完成后引用 state 的回调，新值必须作参数显式传入
  （连接器预填/图纸搜索/Home 三连实锤）。
- **表单实例随组件实例走**：列表行、展开行、`render` 属性里会同时出现多份的 `<Form>`，每份各持自己的
  `Form.useForm()`（抽成子组件），不得共用页面级同一个实例——rc-field-form 一个实例只有一组提交回调，
  后挂载的覆盖先挂载的：BOM 页多行展开时在 A 行加替代件被写进 B 行、各面板已选值串显（v1.47 e2e
  实锤）。同页多个表单给 `<Form name>` 作字段 id 前缀，否则同名项的输入框 id 重复、label 指向第一个。
- **远程搜索 Select 只采纳最后一次请求**：聚焦（不带关键字）/首屏/每次输入各发一次请求，先发的慢响应
  回来会覆盖后发请求的选项（BOM、变更、图纸三页同款）——请求序号守卫，序号落后的响应直接丢弃。
- **创建类 Popconfirm 的 `onConfirm` 要把 Promise 交给 antd**：直接接 async 函数（或箭头函数体直接返回它），
  不写 `() => void fn()`。antd `ActionButton` 拿到返回的 Promise 后，在它结束前忽略后续「确定」点击、
  保持确认框不关——BOM 升版的防重入就在这里，不在页面代码里（`BomPage.test` 有用例钉住这个前提；
  后端对重复升版按链尾重算版本号，两份新草稿都会留档）。删除/作废类不返回也无妨（重复提交只会得到
  「不存在/状态非法」）。
- **画布/树持有的才是数据，旁边的面板表单不是**：编排画布的步骤节点只认节点上的 `stepSpec`，步骤面板
  （`ConnectorConfigPanel`）里的修改必须点「应用到步骤」才写入节点，直接关抽屉即丢——这类「表单 ≠ 数据」
  的抽屉，提示要常驻而不是只在空态提示（骨架自带的占位 spec 非空，此前一个字都不提示）。
- **「试运行 / 预览」类入口执行的是服务端已保存的数据**：编辑器有未保存修改时直接放行，跑出来的是上一次
  保存的内容、结果却显示在当前画面之下（编排画布「整链试运行」实锤：画布已改 `/unsaved`，打出去的是
  `/saved`，界面照样 SUCCESS）——入口处比对进入时的快照，有修改先保存（确认框「保存并试运行」）。
- **下拉给得出的选项必须是后端接受的集合**：前后端各自扩展没人对齐就会留下「选了填完也永远存不上」的
  死选项（链内步骤类型：前端 v1.22 加到五型、后端 2026-11-28 审查收窄到两型）。这类契约用 e2e 的
  `optionTexts` 钉住。
- **新增节点的显示名与保存回填后的保持一致**：回填时以 key 作名称的类型（编排步骤 `chainToFlow`），
  新增时就把 name 缺省成 key——否则新增节点一律显示类型名，多个节点无从区分。
- **「有没有未保存修改」按将落库的内容比对**：编辑器状态里不落库的东西（显示名、`false` 与缺键等价、
  清空的表达式）会让「改了又还原」被判成未保存——比对「保存时会写出什么」（编排画布 `chainSnapshot` =
  `flowToChain` 的序列化），而不是控件状态本身。
- **带异步保存的确认框写成受控 `<Modal>`**：静态 `Modal.confirm` 的取消 / Esc 不看确定键的加载态——保存
  请求在途时关掉确认框，保存照常落库、后续动作照样执行。在途时不给关：`confirmLoading` +
  `cancelButtonProps.disabled` + `keyboard` / `closable` 随在途状态关闭；`onOk` 保持无参（antd 按形参个数
  分支：带形参时不等待返回的 Promise，立即关框）。
- **弹窗叠弹窗时的键盘焦点**：弹窗库（rc-dialog）要等入场动画结束才把焦点移进弹窗，关闭时把焦点还给
  「打开前的元素」。于是上层弹窗刚打开的约 0.3 秒里 Esc 仍由底下那层处理——上层弹窗开着时底层弹窗不响应
  关闭（否则关了底层、上层留下成孤儿）；经确认框转开的弹窗，关闭时焦点会被还给那时还在离场的确认框按钮
  而落空——用 `afterOpenChange(false)` 把焦点还给真正的触发按钮。
- **「当前状态」以打开编辑器时取回的最新详情为准**，不用列表行快照：行是加载列表那一刻的状态，别处可能
  已经改过（已停用的链仍被判成「已发布」）；保存时带回的名称同理，别拿旧行覆盖别处的修改。
- **进编辑器的所有解析入口走同一条规范化规则**：同一份「定义 → 画布」转换有几条入口（新建 / 行内部署 /
  只读预览 / JSON 源码切回），兜底逻辑收敛成一个函数供全部入口调用。#94 只给预览与编辑两条补了兜底，
  新建与 JSON 两条入口的节点全叠在原点、只剩最后渲染的一个可见（v1.50 e2e 量包围盒才翻出——节点数对、
  构建绿）。修「某入口缺兜底」类缺陷时先枚举同一转换的全部调用点。
- **「缺坐标」按 x / y 任一缺失判定，个别缺就只补缺的**：只查 x 会漏掉「只给 x 不给 y」的节点（照样
  渲染在原点）；而部分缺坐标时整体重排，会把已有的手工布局连同 JSON 文本一起改掉——全部缺才自动布局，
  个别缺补在最右侧一列，已有坐标一个不动。补位按网格步进并跳过已占位（按设计器节点尺寸量包围盒 +
  外边距）——只给 x 的节点可能与既有节点同列同行，直接取「最上一行」会盖上去。步进要有上限：手写 JSON
  里的天文数字坐标加一个列距不再变化，无上限的 `while` 就是主线程死循环。坐标只认有限数值：
  `parseDefinition` 原样透传，手写 JSON 里的 `null` / 数字字符串 / NaN 同样算缺（有效的那个轴保留）。
- **示例 / 模板里的硬编码引用要对种子负责**：示例流程的审批人角色 `ADMIN` 在 auth V14 改名 `ADMINS` 后
  没人跟——按示例原样部署的流程，任务落到无人可见的候选组。改种子常量（角色码 / 权限码 / 编号规则键）
  时全仓 grep 引用，示例与文档一并改。
- **表单里出现的字段必须随请求发出**：新建与编辑共用一张表单时逐字段核对两端载荷——新建角色的「描述」
  从 #27 起就在表单里，前端创建时不发、后端创建接口也不收，填了即丢（v1.50 e2e 首跑翻出）。
- **不可恢复的删除必须二次确认**：角色删除（权限配置一并清除）、用户删除（无法登录、界面没有恢复入口、
  用户名仍被占用）此前一点即发——与「停用角色」「重置密码」同款 `Modal.confirm` + 危险确认键；后端的
  仍有成员 / 固定 admin 等保护照旧兜底，确认框里写明后果。
- **「换发令牌保持会话」要端到端核对调用链**：弹窗保存了服务端换发的新令牌，外层回调却清令牌并整页跳
  登录页——新令牌一落地就被清掉，用户被静默登出（v1.39 成文的「本人改密换发令牌保持会话」自落地起就没
  真正生效，v1.50 e2e 翻出）。跨组件的约定（谁保存、谁清理）以调用链两端的代码为准，不以注释为准。
- **整页跳转会冲掉 message 提示**：`window.location.href = …` 之后的提示用户看不到——跨跳转的引导交给
  目标页展示（强制改密后带 `?changed=1`，登录页展示「请用新密码重新登录」并随即清掉地址栏参数）。要么用
  SPA 导航让提示留得住，要么别指望跳转前的 toast。
- **弹窗类异步回调回来时先核对「现在还是不是我这一回」**：打开回填与变更完成都是异步的，闭包里的目标是
  点击那一刻的值——请求在途时弹窗可能已关闭、切到别的目标、或关掉又重开了同一个，后到的响应照写就是
  串台（成员弹窗显示别的角色的成员、清掉刚选的待添加用户；权限矩阵把 A 的勾选写进 B 的弹窗，一点保存
  就把 A 的权限集写进 B）。守卫用「每一回打开」自增的令牌（`useOpenToken`），别用目标 id——重开同一个
  目标时 id 相同，分不清新旧；失败分支与成功分支同样要核对。覆盖式保存的弹窗在加载完成前不给保存
  （拿旧勾选或空集一点就改掉数据），加载被拒就关掉弹窗。
- **加载态别走 antd Modal 的 `confirmLoading`**：它在 `confirmLoading` 期间连关闭 / 取消 / Esc 一并忽略，
  请求卡住时用户关不掉弹窗——「保存」暂时不可点用确定键自己的 `disabled` + `loading`。反过来也要当心：
  `okButtonProps.loading` 会盖掉 `confirmLoading` 给按钮的 loading，而确定键的点击不受 `confirmLoading`
  拦截——给了 `okButtonProps` 的弹窗，保存中的禁点与转圈要自己带上（`loading: loading || saving`），
  提交函数入口再加一道在途判断（否则连点两次发两次覆盖式保存）。

## 五、测试编写约定

- Mockito stub 与生产调用面同步；varargs 位置单个 `any()` 吞整个数组——matcher 全用精确 `eq`。
- 测试 H2 同名库跨类共享，新增权限/数据语义测试必须 `@AfterEach` 自清理。
- 真容器集成测试用 `*IT` 命名避开 surefire，环境变量门控（`OPENFORGE_MINIO_IT=1`）；
  本机连不上 Docker 只认 CI。
- 断言失败先看 surefire 报告实值再改断言——多次「失败」其实是测试构造错，不是实现问题。
- 验证一律全仓 reactor：单模块 `-pl` 会吃 .m2 旧 common jar（须 `-am`，两次实锤）。
- vitest：`vi.clearAllMocks()` 只清调用记录，**不还原** `mockResolvedValue` 这类持久实现，会泄漏到后面的
  用例（上一条把 BOM 改成已发布态，下一条的草稿表单就不渲染）——用例自己声明前置状态，不依赖用例顺序。
  antd `Popconfirm` 的确定按钮在 `onConfirm` 返回 Promise 时转 loading（可访问名变成 `loading OK`），
  严格匹配 `/^OK$/` 的定位会落空。jsdom 单测没有中文 locale：antd 弹窗的默认按钮是 `OK` / `Cancel`
  （真实界面经 ConfigProvider 是「确 定 / 取 消」）——单测点默认键用 `OK`，显式 `okText` 的中文两字按钮
  仍按 `/^添\s*加$/`。antd `message` 挂在 `document.body` 上，RTL 的自动卸载清不掉它——错误提示自己存活
  约 3 秒并带到下一条用例（断言「不弹错误」的那条被上一条的提示命中：隔离跑绿、全量才翻）。文件级
  `afterEach(() => message.destroy())`；断言「没有提示」只数仍在排版的 `.ant-message-notice:not([class*="-leave"])`
  （`destroy()` 之后提示还有一段离场动画）。连续几条用例一起红时先看第一条：失败用例没消费完的
  `mockXxxOnce` 值会顶掉后面用例的桩（级联红，不是多个缺陷）。jsdom 里驱动 antd Select 的远程搜索：
  对 `.ant-select-selection-search-input` 触发 change 即触发 `onSearch` 并展开下拉，此时再 mouseDown
  反而把它收起（下拉收起后选项不渲染，`findByText` 找不到选项文字）。
- **重页面单测的等待上限与用例超时要一起按实测定**：偏重的 antd 页面（表格 + 树 + 抽屉）在 jsdom 里一次交互的整页重渲染约 1s，CI 争用下可放慢一个量级——RTL 的 `findBy*` / `waitFor` 默认只等 1s，而只放宽等待上限、不放宽用例超时，等于把瓶颈挪了个地方（v1.47.0 收口后放宽到 15s，v1.48.0 收口后同一条用例又抖：压载下单条用例要 51~93s）。做法：整文件 `configure({ asyncUtilTimeout: 30000 })` + 重用例 `{ timeout: 120000 }`，并用 CPU 过载（起满核数的 busy 循环）实测单条耗时来校准——通过时等待一满足即返回，不增加正常耗时。抖动先分清是「逻辑竞态」还是「预算不够」：带时间戳的探针在压载下打印各阶段耗时与现场状态（mock 调用次数 / 按钮态 / 节点数）。
- **Playwright e2e（frontend/e2e/，CI stack-smoke 回归）**：
  - antd Select 用 `dispatchEvent('mousedown')` 开下拉、点
    `.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option`
    （`getByRole('option')` 命中的是屏外 aria 隐藏列表；虚拟滚动只渲染中段，种子数据用
    `sort_order=-999` 保首位可见）；Select 元素 actionability 判定不稳定，禁用裸 click。
  - 图标按钮的 accessible name 带 icon 前缀（"undo 恢复"/"check 通过"）——正则只锚尾部；
    两字按钮插空格（登 录/确 定）；antd `Modal.info` 确认按钮默认「知道了」非「确定」。
  - 时序：click 后立即 `goto` 会中止在途请求——用 `waitForResponse(method+url)` 等落库再导航；
    任务类断言按「提交前基线 + 新 id」锚定（retries 重试会残留旧数据，不能按位置定位）。
  - ECR 审批闭环的列表状态走**详情惰性回流**（判停 #139）——审批后列表停在「评审中」是正常
    语义，断言必须先打开行内标题链接触发回流。
  - 全新库类缺陷（"陈库绿新库挂"）九成是种子链缺口——两批四连实纱（sys_tenant/等）；
    本地用侧端口 + `PG_DB` 指新库仿真，分钟级定位。
  - **出站契约用测试进程内回显服务**（`127.0.0.1` 随机端口，出站白名单含它）记录真实请求方法/头/体，
    零外部依赖——`integration.e2e.ts` 首跑即钉出「请求体多一层 body 包裹」。凡页面表单会被后端
    原样转成外部请求的字段，都值得这样对一次字节。
  - 同页多个 Modal 常驻 DOM（关闭只是隐藏）：用 `.ant-modal:visible` + 标题文本锚定当前弹窗；
    无 `name` 的 `Form.Item`（纯展示型 Select）label 无 `for`，按 `.ant-select` 已选文本或
    `.ant-form-item` 文本定位。
  - 唯一后缀在**用例体内**取（`runSuffix()`）——模块顶层常量在重试复用 worker 进程时不变，
    带唯一键的数据（connCode）会撞车。
  - 断言失败先看 `test-results/**/error-context.md` 的页面快照实值再改（文档初始版本是 `A/0` 不是 `0/0`）。
  - e2e 与 `playwright.config.ts` 不在 `tsc -b` 范围（Playwright 只转译不查类型）——改 e2e 后跑
    `npm run typecheck:e2e`（`e2e/tsconfig.json`，CI Frontend job 必跑）。同族盲区：vitest 也不查类型，
    改 `src` 后以 `npm run build` 为准（v1.46 实纱：vitest 全绿而 build 才翻红的 `undefined` 类型错）。
  - 连选两个 Select 时，前一个的下拉可能还在收起动画里（选项文字相同会被误中）——按输入框的
    `aria-controls` 认准本次打开的下拉（公共助手 `pickOption`/`searchAndPick` 已内置）。
  - 表格行展开区：主表行要用逐级子选择器限定（嵌套子表的行同样是 `tr.ant-table-row`）；收起后的
    展开行仍留在 DOM 里（隐藏），面板一律数 `:visible` 的。
  - 页面没有界面的操作（如 BOM 新建/发布、版本对比）走带登录令牌的 API 造数（`apiData`），界面操作
    同时断言请求体/响应体与渲染；前置主档的 id 因环境而异（CI 全新库 ≠ 本地库），按 code/名称查。
  - **发布即产生永久残留且无删除入口的资源，e2e 用固定键 + 按状态续跑**（低代码对象：发布即真实
    建表 + 权限点 + 菜单模块注册）——唯一后缀会让本地库每轮多一份清不掉的残留；CI 每轮全新库
    三个阶段都走全链。记录类数据仍用唯一后缀，收尾软删。
  - 固定键续跑**不假设目标排在列表首页**：列表按 id 倒序，每多一个新对象它就下沉一位，页面只取最新
    50 条做客户端分页又没有搜索——接口侧逐页翻到底再找，界面侧翻到它所在的那一页（`metadata.e2e.ts`）。
    续跑接手的旧草稿（手工改过/旧版用例留下）要在**不可逆动作之前**核对字段集与用例完全相等：
    「DDL 包含预期列」这类断言发现不了多出来的列，等发布之后才红已经收不回。
  - **SVG 画布（`FlowDesigner`）可以直接驱动**：指针交互对真实指针事件（`page.mouse` 的
    down/move/up）正常响应。节点本体是 `rect[data-node-id]`（`g`/`rect`/`text` 各带一份同名属性，
    `rect` 才是可点的主体），连线锚点是 `circle[data-handle-id]`（主线）/ `circle[data-branch-handle-id]`
    （条件分支），连线是 `path[data-edge-key]`（key 含序号，只认两端）；落点取目标节点矩形中心
    （画布松开时的命中测试按节点包围盒算）。点连线：标注 `text` 自身 `pointer-events:none`，
    点它的中心会穿透到连线的透明命中区。拖动节点本体（`dragNode`）只改坐标，但按下即选中——属性
    抽屉随之打开，先关抽屉再点页脚。
  - **开合动画期间不要算坐标、不要落指针**：Modal 缩放动画里节点包围盒被等比缩小；抽屉「内容已隐藏」
    不等于「遮罩已撤」——`destroyOnClose` 卸掉内容时遮罩还在淡出，此刻的指针事件全落在遮罩上
    （关抽屉后立刻拖连线，3 次复现 3 次）。等动作类（`ant-*-enter|leave|appear`）全部消失再动。
  - 钉「下拉里到底给了哪些选项」用 `optionTexts`（helpers）：收起点抽屉标题，**别按 Esc**——会连带
    关掉所在抽屉。多个新节点都落在画布中心附近（随机偏移）互相叠压，先点「自动布局」再连线。
  - **必然失败的出站目标**：先占一个端口再放掉（`freedPort()`），连接被拒、单次尝试即返回；别用
    「看起来没人用」的固定端口（可能被占，也可能被防火墙丢包拖成超时）。
  - **新钉子必须做「撤掉修复后翻红」验证**：只还原那一处修复、只跑对应用例，确认它翻红在预期的断言上，
    再按字节恢复源文件。否则钉子可能钉在不出问题的分支上——「焦点归还」的钉子最初放在直接点按钮打开的
    弹窗上（那条路径本来就没问题），撤掉修复照样绿；断言也别写成「页面文字里包含某词」（焦点落到页面本体时
    整页文字都算命中），要指明焦点元素本身。
  - **同一页面先后出现多个画布 / 弹窗**：关闭后 DOM 仍在，页面级 `[data-testid="flow-designer"]` 会命中
    两个——以所在弹窗为根（`designerIn(弹窗)`）。画布驱动助手在 `helpers.ts`（`nodeRect` / `edgePath` /
    `dragConnect` / `dragNode` / `waitMotionDone` / `closeDrawer` / `nodeDrawer` / `formItem`），别在用例文件里
    各写一份。审批节点有「标签 + 副标题」两个 `text`，标签取节点组内的第一个。
  - **「节点可见」要量包围盒**：节点数对不代表看得见——无坐标定义进画布时全部叠在原点、只剩最后渲染的
    一个。断言各节点两两不重叠（`workflow.e2e.ts` 的 `expectNodesSpread`）。
  - **等动画结束只看仍在排版的元素**：弹窗关闭与按钮 loading 复位同批发生时，加载图标的过渡事件永远不会
    触发，动画类名一直挂在这个看不见的元素上（重新打开时按钮是干净的，探针实测）——`waitMotionDone`
    过滤掉 `getClientRects()` 为空的元素，否则等到超时。
  - **整页跳转后读不到响应体**（`Network.getResponseBody: No resource with given identifier found`）：
    改密成功后页面立即整页跳登录页——这类请求只断言状态码与请求体，结果以跳转后的状态为准
    （旧密码失效 / 新密码可登录）。
  - **业务拒绝是 HTTP 200 + 非零业务码**（鉴权 403、登录 401 除外）：`okData` 只认 code=0，断言「被拒」
    读 `json.code` / `message`，别断言 400。
  - **隐藏不等于不存在**：硬强制改密的取消键是 `display:none`（仍在 DOM）——「没有取消键」数的是
    `:visible` 的页脚按钮。
  - **固定键续跑的两种形态**（无删除入口的资源）：部署即新版本的（流程定义）用固定键，本轮版本号按接口
    最高版本推算（本地库版本号逐轮累积，没有清理入口）；开通类带初始账号的（租户）首轮走开通 + 首登
    改密，之后各轮探测有效密码接续。带固定账号的资源**收尾停在停用态**——它的口令是仓库常量，不在库里
    带电留存；下一轮开头的恢复分支先启用再接续——**恢复动作放在进页面之前**（进了页面再改状态，页面
    自己的列表请求可能先落库，拿到的是旧状态；CI 每轮全新库，恒走全路径）。本地复验首轮全路径要先
    删掉固定数据。
  - **清掉固定数据后的首跑不等于全新库首跑**：旧库的序列位置、探针与历史轮次留下的行都与全新库不同。全新库形态用侧端口 + 新库仿真——mono 给 `MONO_PORT`、网关给 `SERVER_PORT` 与 `AUTH_SERVICE_URI`、库给 `PG_DB`；冒烟与探针用 `GW=`（探针另给 `PG_DB=`），e2e 用 `E2E_PROXY_TARGET=`；按 CI 的步骤顺序走（v1.50.0 实锤：骨架16 在旧库上首跑全过，在全新库上「开通租户」必撞 `sys_tenant_pkey`，CI 里靠重试才绿）。
  - **CI 的 retries 会把「首跑必红」变成一句 `1 flaky`**：e2e 汇总行要 `N passed` 等于用例总数、且没有 flaky 行才算过。重试那次耗时与首跑预期明显不同时，多半是换了分支在跑（骨架16：重试 10.2 秒 = 开通 + 首登改密全路径，续跑形态只要 5.8 秒——说明首跑时开通根本没落库）。
  - **显式 id 插入带序列的表之后要对齐序列**（探针脚本、种子、手工 SQL 同理）：`SELECT setval(pg_get_serial_sequence('sys_tenant','id'), (SELECT max(id) FROM sys_tenant))`——显式 id 不推进序列，全新库里此后第一个走序列的插入会撞主键（v1.50.0 实锤：越权探针建探针租户之后，e2e 开通租户首跑必红）。
  - **读代码看到的疑点先用探针量再定性**：改密后旧令牌仍 200——量出 10.4 秒后首次 401，正是网关账号
    校验缓存的成文上限（不是缺陷）；默认画布「看着不对」——量出开始 / 结束节点包围盒完全相同（是缺陷）。
    探针是临时 `zz-probe.e2e.ts`，量完即删，结论写进文档。
  - **钉子脚本的六个坑**：替换串要成对完整（少一个 `}` 把 JSX 写坏 → 转换失败报红不算钉住）；锚点带足
    上下文（同名的一行在文件里出现两次时，先断言命中次数再替换）；前后端两套脚本别并行（各自用
    `git diff` 哈希证明「恢复原状」，并行时哈希里混进对方故意撤掉的修复——改用逐文件 sha 比对）；vitest
    输出带 ANSI 颜色码，剥色后再解析堆栈行与汇总行（否则「翻红行 = 预期行」的比对静默落空）；等待循环的
    完成标记别用子串匹配（日志里的 `TC_E2E_EXIT` 含 `E2E_EXIT`，循环秒退把正常进度误判成卡死）；「防死循环」
    类的钉子撤掉修复后测试进程会同步挂死、超时器都触发不了——脚本给子进程设时限，超时强杀进程树
    （Windows 用 `taskkill /T /F`）算翻红。
  - 首登、越权视角用 `browser.newContext()` 另开会话（不带管理员令牌），用完在 `finally` 关闭；
    用例中途失败的残留（唯一键的角色 / 用户）在下一轮开头的兜底清理里扫掉——按完整前缀精确过滤，
    别用 `LIKE 'e2e_u_%'`（`_` 是单字符通配符，再加子串匹配，会扫到非测试数据）。
  - 目标行不一定在列表首页（角色表每页 10 条、无搜索、无固定排序）：接口侧逐页翻到底再找，界面侧
    翻到它所在的那一页（`pageToRoleRow`），每次重新进入列表页都要重新定位一次。

## 六、环境与构建纪律

- **构建与服务绝不并行**：栈运行中禁 `mvn package`（jar 替换会击落在跑服务，内存争用 OOM）。
  `dev-up` 已内置护栏，`verify-all.sh` 默认拒绝在栈运行时构建（`FORCE=1` 跳过）。
- 容器内 Maven 构建在 WSL2 2GB 限制下必闪退——构建走宿主机，运行时验证用参数化 Dockerfile。
- `dev-down` 后可能残留旧 java 进程占端口：**重启后必须核对新进程日志特征行**（如消费者 topics= 清单），
  不能只信健康扫描（健康扫描可能打在旧进程上）。
- Git Bash 环境坑：curl 响应含中文时 GBK 解析失败≠功能故障（先看原始响应再定性）；JSON 体一律
  python 写 UTF-8 文件 + `--data-binary`；`-F` multipart 的复合参数用 `cygpath -w` 转换。
- Docker Desktop 闪退：杀进程 + `wsl --shutdown` + 重启（或 Start-Process 拉起自愈）。

## 七、验证与收尾

- 发版前验证基线：全仓 `mvn verify`（18 模块）+ vitest + build + `smoke.sh` 35 断言 ×
  （所需形态）+ `authz-probe.sh` 21 断言；**动网关的批次合并门必须起栈冒烟**
  （v1.38.0 P0 回归教训——CI 现已固化 stack-smoke job）。
- 验证命令一律**重定向文件 + 独立 `echo EXIT=$?`**（管道后 `$?` 是 tail 的，假绿两轮实锤）——
  用 `scripts/verify-all.sh` 免记忆。
- 发版收尾四件套：smoke + 日志 ERROR=0 扫描、RSS 画像、`docker-audit.sh` 盘点（clean 后必复查
  `docker system df`）、README 版本对齐（版本徽章 + 「快速开始」开头的当前版本行；`release.sh preflight`
  内置检查目标版本号至少出现在 2 行）。
