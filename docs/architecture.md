# 代码结构与职责边界

项目按功能组织前端，按 HTTP、数据读取和控制能力组织后端。入口负责组合依赖；视图负责显示状态和触发操作；请求、持久化及异步状态转换由 hooks 或服务处理。

持续治理记录：[进度](governance/progress.md)、[架构与状态地图](governance/map.md)、[架构决策](governance/decisions.md)、[优化任务池](governance/backlog.md)。

运行时采用 Server / client 架构，详细部署、固定 AES 密钥和故障语义见 [Server / client 说明](server-client.md)。`server/index.ts` 根据模式装配；`server-app.ts` 组合中心 Web、认证、网关和统一通知投递；`client/connection.ts` 建立主动加密 ws 并装配通知事件上报；`workspace-runtime.ts` 在 client 本机装配读取、控制、附件和用量。原 `app.ts` 保留为本机能力测试入口，并将通知采集器和 Server 投递服务直接连接。

## 前端

```text
src/
  main.tsx                 # 挂载 React
  app/                     # 应用装配、主题
  features/
    auth/                  # 登录视图、认证恢复、登录操作
    workspaces/            # client 注册、状态、固定 AES 密钥配置及工作空间选择
    workspace/             # 侧栏、概览、会话列表、筛选与实时同步
    main-node/             # Main Node 任务台、项目会话筛选及主会话导航
    session/               # 详情、时间线、目录、历史读取、导出和图片
    processes/             # 会话与工作空间的进程扫描、选择和终止确认
    terminal/              # 项目终端弹窗、终端屏幕、输入顺序与输出游标
    git/                   # 会话项目 diff、范围切换、逐行展示和审查请求
    control/               # 消息草稿、回执、队列、命令、目标、新建会话
    attachments/           # 上传、移除、缩略图、项目文件树与文件名搜索
    usage/                 # 用量查询、筛选、指标、图表、请求日志
    settings/              # 设备、密码、访问账户、MCP 和私聊通知配置
  shared/                  # 通用展示组件、格式化、剪贴板
  api.ts                   # HTTP、认证令牌与 SSE 传输
  workspace-scope.ts       # 文档级工作空间 URL 与草稿范围；切换通过导航取消旧页面请求
  detail-loader.ts         # 串行详情请求、刷新合并与取消
  types.ts                 # 前后端共享的数据契约
  styles/                  # 按 UI 区域和响应式布局拆分的样式
```

每个功能模块中的 `*.tsx` 负责布局、文案、可访问性和事件绑定，`use*.ts` 负责请求、轮询、草稿恢复和状态转换。折叠、输入焦点等展示状态可留在组件中。视图不直接调用 HTTP，也不读写浏览器存储。

关键边界：

| 模块               | 负责的工作                                     | 视图使用方式                  |
| ------------------ | ---------------------------------------------- | ----------------------------- |
| `useSessionList`   | 筛选、分页、保留已加载数量、忽略过期响应       | 消费列表状态，调用 `loadList` |
| `useSessionDetail` | 详情与目录读取、历史合并、定位前补齐历史、全览面板轮询 | 独立详情响应 SSE 刷新，全览按面板作用域读取 |
| `useRealtime`      | SSE 连接、退避重连、定期校准                   | 注入刷新回调，读取连接状态    |
| `useTimeline`      | 阅读位置、自动跟随、历史触发、目录跳转         | 绑定滚动事件，展示时间线模型  |
| `useDesktopLayout` | PC 面板偏好、响应式抽屉与恢复自动布局        | 绑定布局控件和框架状态类      |
| `usePromptForm`    | 草稿与请求 ID 持久化、发送、查询回执、队列取消 | 绑定表单，展示发送状态        |
| `useApprovals`     | 审批轮询、单次答复锁、未知回执查询恢复        | 显示审批与回执，调用答复动作 |
| `useRunningOverview` | 本次访问面板跟踪、排序与布局偏好持久化    | 展示面板，触发布局切换、移动、添加和移除 |
| `useSub2ApiUsage`  | 订阅快照读取、分页、日期及筛选联动、显式刷新  | 展示指标与分页，提交筛选     |
| `useSub2ApiSummary` | 读取订阅额度摘要和采集状态，按登录用户在浏览器记忆端点与订阅账号 ID | 在全览顶栏切换各窗口最高值和指定账号用量 |
| `useUsage`         | 用量请求取消、筛选切换、扫描轮询               | 消费查询结果，触发刷新        |

`session-model.ts`、`session-list-model.ts` 和 `running-overview-model.ts` 是不依赖 React、网络或存储的纯模型。历史合并、活动分组和列表分组通过独立测试约束行为，依赖闭包由架构守卫验证。图片格式探测由 image-preview 负责，HTTP/Blob 请求统一通过 api。

独立页面和全览面板都通过 `SessionDetail.tsx` 装配时间线、目录、消息编辑器和会话工具。全览根据所属工作空间隔离详情请求、工具请求和时间线锚点。主会话与分屏共用已打开的面板，全览从工作空间的任务动态快照取得待审批和待答复状态。

`/main-code` 是认证后的默认首页，与 `/main-node` 共用 Main Node 任务台。配置目标后，两个入口默认展示主子会话任务全览。`overview=0` 打开主会话列表，`overview=1` 打开全览，具体链接按查询参数进入对应视图。见 [ADR-027](governance/decisions.md#adr-027-main-node-工作空间和项目由中心设置指定)。

任务台读取中心保存的工作空间和项目，沿用配置版本和会话路由。普通工作区与 Main Node 共用会话栏、窄宽抽屉、详情、新建界面和运行中入口。两页分别把查询结果和切换回调传给 `TaskDock`。Main Node 的运行列表查询固定项目里的未归档主会话，独立于历史筛选和分页。提交仍由中心校验配置版本和会话归属，再交由目标 Client 的会话 API 处理。Lark 的默认新建目标读取同一份 Main Node 配置。旧请求回执继续在受理请求的工作空间查询。

执行记录从主会话的 rollout 提取已确认的 MCP 投递。来源 Client 在读取前核对项目和会话范围，中心经原有加密连接补充目标会话的最小摘要。条数查询复用来源读取器的分组与文件版本缓存，返回每个来源会话的条数和完整性。已加载列表与当前会话入口共用该结果。任务台按记录的工作空间和会话打开独立详情弹窗，沿用工作空间的详情、历史、编辑器和授权。执行会话草稿与主会话草稿分别保存。桌面详情右侧显示记录栏，窄宽桌面可从详情标题栏打开覆盖式记录列表，手机使用任务底栏的「子会话」。

Main Node 的主会话列表在筛选进行中和分页之前汇总已有执行关联。Server 按工作空间批量读取目标会话状态、最后活跃时间和可见的项目名。父会话自身或任一当前归属的子会话正在运行时，主会话计入进行中。列表、详情、任务全览和手机运行入口使用同一汇总规则，父轮次事实继续由原详情和控制接口提供。执行记录卡片通过目标摘要读取会话上下文用量。兼容读取见 [ADR-029](governance/decisions.md#adr-029-main-node-从来源会话读取-mcp-执行记录)。

Main Node 任务全览默认打开主子会话和独立普通会话混排列表。Server 返回配置项目的主会话及来源 Client 执行绑定与中心已验证投递回执形成的关联。`useMainNodeOverview` 分工作空间独立读取普通会话、会话摘要、待处理状态和可见组进展。浏览器按完整关联去重，合并搜索、筛选、计数和分页。展开的父组各自筛选子行，默认显示进行中的子会话。节点状态入口位于筛选工具栏，初次读取、离线或失败时可展开详情和重试。只有选中的会话挂载详情。桌面把详情放在列表右侧，手机返回恢复列表的筛选、展开项和滚动位置。见 [ADR-050](governance/decisions.md#adr-050-main-node-全览按工作空间逐步加载) 和 [ADR-053](governance/decisions.md#adr-053-任务全览混排和进展回退)。

选中全览行时，右侧详情用已读的标题、位置、状态和进展填充首屏。时间线沿用 `useSessionDetail` 和 `DetailLoader`。Server 工作空间网关经中心鉴权直接返回进行中会话的近期记录。超出近期窗口、显式轮次和缓存未命中时沿原接口向 Client 读取。见 [ADR-051](governance/decisions.md#adr-051-工作空间网关缓存进行中会话的近期详情)。

主子会话全览按每个主会话自身的最后一条实际用户消息时间排序。来源 Client 通过既有内部执行计数批次提供可选时间，Server 对基本列表应用顺序。主行标题下显示子会话去重后的节点／项目。详情从执行记录或进展入口定位后可继续滚到顶部加载历史。见 [ADR-047](governance/decisions.md#adr-047-主子会话全览按主会话用户消息排序)。

全览和分屏在现有视图内打开固定项目的新建主会话表单。创建成功后由当前布局选中新会话。全览按工作空间与会话 ID 关联子会话，打开普通子行后用同一地址轮询详情和发送控制。主子行将相对活动时间放在会话标题末尾，将助手消息时刻与 Markdown 正文放入固定三行预览。会话列的工具入口显示最后一次调用，按事件 ID 展开对应的时间线分组。子行的最近活动同时作为子行的排序时间。显式执行记录与审批沿用派发轮次和负责权校验。见 [ADR-043](governance/decisions.md#adr-043-全览内创建与精确执行轮次)。

新建主会话页面、全览及分屏共用可选记忆主题。浏览器按配置的工作空间和项目读取 Client 的 `memory/README.md`，提交选择的条目标识。Client 从创建会话的项目目录确认条目，把可定位的文件入口写入首条消息。见 [ADR-045](governance/decisions.md#adr-045-新建主会话读取项目记忆索引)。

桌面「分屏」复用普通全览的详情面板及访问期间的面板跟踪，其运行范围与手机任务底栏共用配置项目的运行查询。手机使用单栏列表与详情。桌面分屏缩至手机断点时，选中会话在单栏详情中打开。全览共用任务台的快捷入口、目录、编辑器和项目工具。详情的请求和草稿按工作空间和会话隔离。见 [ADR-040](governance/decisions.md#adr-040-main-node-主子会话全览)。

主会话详情的「接手主会话」沿用引用选择器样式。中心 Server 保存已确认的管理变更和交接回执。主会话列表、执行记录和全览按当前负责会话归并历史投递，原始会话、请求、轮次和审批地址供详情与通知查询。Markdown 交接记录复用 Client 导出、附件上传和现有消息队列。见 [ADR-042](governance/decisions.md#adr-042-main-node-主会话交接与执行归属)。

工作空间管理用普通「运行中」查询返回的分空间总数展示各空间的指标。Main Node 打开管理弹窗时也采用该查询。系统设置接收现有的账号退出回调。引用会话和继续历史会话复用原生模态选择器。

Main Code 和 Main Node 的列表与分屏共用 `MainNodeOverviewHeader`。分屏组件提供当前视图切换及同步状态，再由任务全览排列入口。全览与工作空间侧栏共用主题按钮及 `App` 的本地主题偏好。桌面端管理员的 Sub2API 摘要位于主题按钮和更多菜单之间。手机端单行显示标题、连接状态、用量与重置倒计时、新建、更多和退出；工作空间和项目全名、主题切换收进更多菜单。摘要从所有端点的 SQLite 快照独立取两个窗口的最高值，弹窗按来源显示账号读数、采集时间和失败状态。用量页按当前端点切换订阅账号、API Key 和调用记录，订阅账号视图可显式采集当前端点。

## 后端

```text
server/
  index.ts                 # 一体、纯 Server、纯 client 启动组合
  cli.ts                   # 启动参数、环境变量覆盖、帮助及启动前配置校验
  config.ts                # 运行配置默认值和范围校验
  server-app.ts            # Server Web、认证和工作空间网关
  mcp/                     # Server MCP 入口、全局 token 和工作空间 API 组合
  turn-waits/              # Server 持久化轮次、限时订阅与托管续跑，Client 回执与精确轮次读取
  workspaces/              # 持久注册、签名握手、请求路由、背压与连接管理
  transport/protocol.ts    # 固定 AES-256-GCM、本次握手绑定、上传/响应分片与协议校验
  client/                  # 连接配置、主动 ws 与 SSH SOCKS 隧道、本地临时授权与 loopback HTTP
  workspace-runtime.ts     # Client 本机能力装配与资源关闭
  authorization.ts         # 身份契约、本地/远程/再次本地的设备权限复核
  main-node.ts             # 中心 Main Node 配置、版本和项目校验
  main-node-merge*.ts      # 中心交接事务、执行归属投影和交接消息回执
  audit.ts                 # 在调用方事务内写用户操作审计
  keyed-executor.ts        # 按键串行执行；控制层与原生层各自持有实例
  path-boundary.ts         # 等价词法包含规则；各域仍自行检查符号链接/私有范围
  image-previews.ts        # AVIF/WebP 尺寸分级、并发与像素上限、源版本缓存和原图回退
  terminal.ts              # 登录设备隔离、目录校验、容量与输出上限、授权复核和终端生命周期
  git.ts                   # 会话目录中的只读 Git 查询、字面路径、文件校验与 diff 大小上限
  project-files.ts         # 已登记项目／会话目录内的文件列表、按文件名递归搜索及定长文本读取
  project-memory.ts        # 工作空间项目记忆索引与首条消息合成
  terminal-process.ts      # 子进程 IPC 与终止兜底
  terminal-worker.mjs       # 独立进程内的 node-pty；原生 PTY 句柄随进程回收
  session-processes.ts      # 会话残留进程扫描和终止的适配契约
  macos-session-process-helper.m # macOS 进程归属读取、身份复核和终止
  desktop-watchdog.ts      # Windows 桌面主进程检查、缺失自动启动、冷却与退出清理
  app.ts                   # 本机能力单元／接口测试入口
  http/
    account-api.ts         # 两入口统一安装安全头、公共/认证路由和共享限速器
    access.ts              # 身份认证、管理员权限、认证限速
    security.ts            # Host/Origin、响应头、压缩、JSON 限制
    *-routes.ts            # 认证、用户、会话、用量各自的 HTTP 边界
    frontend.ts            # 静态文件、API 404、错误响应
  source.ts                # 会话读取门面，组合各读取器
  source/
    databases.ts           # 只读数据库发现和打开
    session-index.ts       # 元数据缓存、列表查询、概览
    session-files.ts       # 无数据库时的文件索引
    rollouts.ts            # 路径校验、有界 JSONL 读取、解析缓存
    outline.ts             # 对话目录投影与缓存
    images.ts              # 已记录图片的回溯
    computer-use.ts        # 操作时间线、增量索引、截图位置与认证接口的数据读取
    computer-use-parser.ts # Computer Use 识别、返回内容和完整截图解析
    rollout-lines.ts       # 有界 JSONL 字节位置读取，支持部分写入后的增量恢复
    main-node-executions.ts # 增量校验 MCP 投递证据与目标会话归并
    message-images.ts      # 正文图片解析、引用校验与预览标识
    sql.ts                 # 安全的历史字段投影
    completions.ts         # SQLite 与 JSONL 中的成功和失败轮次读取
    input-requests.ts      # 结构化待答问题、选项、已答过滤与实时记录去重
  notifications/
    lark.ts                # 飞书/Lark 卡片格式和限时 HTTP 传输
    store.ts               # 私有配置、持久化去重、投递队列和历史
    events.ts              # 通知策略、结构化事件和批次契约；不包含接收凭据
    reporter.ts            # Client 后台扫描、已回答问题识别和确认后清理
    report-store.ts        # Client 扫描断点、事件上报日志和待答问题状态
    messages.ts            # Server 统一格式化消息、工作空间及会话链接
    service.ts             # Server 接收去重、统一投递、退避重试和资源关闭
    main-node-tasks.ts     # Server 按已验证的派发和精确轮次暂存网页汇总及最终托管续跑卡
    completions.ts         # 网页任务通知快照、订阅与 Client 轮次结果日志
    lark-read-tracker.ts    # 已读事件与私聊卡片匹配、处理早到回执
  usage.ts                 # 增量扫描、SQLite 缓存和查询失效策略
  usage-query.ts           # 流式用量汇总、分页结果与时间分桶
  sub2api.ts                # Sub2API 请求、版本兼容和用量字段投影
  sub2api-usage.ts          # Server 订阅账号采集、配置归属和 SQLite 快照
```

HTTP 路由依赖其需要的方法集合，例如用量路由只依赖 `sync` 和 `query`，目录读取器只依赖日志读取能力。具体实现由 `createApp` 和会话读取门面组合，不需要通用基类或服务定位器。

Main Code／Main Node 的主轮次结束上报在 Server 接收事务内直接写飞书私聊队列。已确认子会话按工作空间和会话地址抑制两端独立结束通知，终态写入原轮次账本。网页汇总和最终托管续跑卡读取原派发与轮次账本，私聊队列由通知服务持有。见 [ADR-049](governance/decisions.md#adr-049-main-node-私聊按主轮次结束投递)。

认证中间件先于所有受保护路由注册。密码变更与登录共用限速器。退出、权限复核、文件路径限制、请求 ID 去重和资源关闭的处理顺序继续由现有接口测试约束。

Sub2API 配置生效和 Server 启动时尝试采集，之后每五分钟更新。同一端点的并发触发共用采集任务，关闭 Server 时取消并等待。订阅账号列表、搜索、分页、详情和摘要从 `monitor.sqlite` 读取，采集失败时保留对应端点的上次成功快照。见 [ADR-048](governance/decisions.md#adr-048-sub2api-订阅账号快照由-server-采集) 和 [ADR-054](governance/decisions.md#adr-054-sub2api-配置与快照按端点隔离)。

## 维护约定

- **SRP**：新增功能放入对应模块；不要向应用入口追加请求、解析或业务状态。
- **OCP**：新增视图、读取适配器或统计展示时，优先在对应功能内扩展，通过现有数据契约与回调接入。
- **LSP / ISP**：实现满足调用方需要的契约；使用窄类型或方法集合，避免要求无关能力。
- **DIP**：在组合入口创建具体适配器；视图通过模型和回调消费能力，路由只使用服务公开的方法。
- 样式统一由 `styles.css` 按顺序导入。移动样式时保留选择器及覆盖顺序；响应式媒体查询可按区域拆开。
- TypeScript 开启未使用变量和参数检查。日常用 `npm run check:quick` 验证真实构建和受影响用例。明确需要全量时运行 `npm run check`，覆盖所有单元／接口测试及桌面／手机 Chromium 回归。命令和产物见 [验证说明](e2e.md#日常验证与全量回归)。
- `npm run check:architecture`（也包含在 build 中）解析 src/server 的类型与值依赖，禁止依赖环、浏览器依赖 server、后端依赖 UI、shared 反向依赖 feature/app、无生产调用方的前端实现。顶层契约与纯模型的依赖闭包禁止平台能力和外部模块。视图通过 hooks 读取 API 和浏览器存储，fetch 统一在 api.ts。检查范围及共享产品词汇例外见 [ADR-004](governance/decisions.md)。
