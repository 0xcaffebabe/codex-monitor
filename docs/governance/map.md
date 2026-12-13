# 架构、依赖与状态地图

此文补充 [模块结构](../architecture.md)，记录治理时确认的真实职责、边界和演进约束。细粒度依赖由架构检查从源代码重新解析，文档不维护一份易过期的逐文件边表。

## 产品与部署

产品是面向自有 Codex 的多工作空间观察和控制台。浏览器提供账户、工作空间、会话、目标/消息/审批、文件/Git/终端、用量和通知管理。中心 Server 拥有账户与设备、工作空间注册、通知投递；每台机器的 Client 拥有本地 Codex 数据读取与执行能力。

```mermaid
flowchart TD
  Browser[React 浏览器] -->|HTTP / SSE| Server[server-app: 认证与中心路由]
  Mcp[MCP 调用方] -->|Streamable HTTP| Server
  Server --> Gateway[workspaces: 注册与网关]
  Gateway <-->|签名握手 / AES-GCM WebSocket| Client[client: 连接与临时身份]
  Client --> Runtime[workspace-runtime: 本机装配]
  Runtime --> Routes[http / control: 请求与业务编排]
  Routes --> Source[source: 会话读取门面]
  Routes --> Controller[native-control / desktop: 执行与所有权]
  Routes --> Local[uploads / git / terminal / usage]
  Source --> Codex[(Codex SQLite / JSONL)]
  Controller --> Native[Codex App Server / desktop owner / 显式旧 pipe]
  Client --> Reporter[通知采集与可重传日志]
  Reporter --> Gateway
  Server --> Delivery[notifications: 去重队列与 Lark 投递]
  Browser --> Contracts[src 顶层: 无平台依赖的共享契约]
  Routes --> Contracts
```

一体模式也经过真实加密 WebSocket。`server/app.ts` 是大量接口测试所用的本机装配入口；生产分别由 `server-app.ts` 和 Client 装配。它不是可直接删除的重复生产入口。

## 边界与权威来源

| 概念 | 当前权威模块 | 依赖/修改约束 |
| --- | --- | --- |
| 共享 API 数据结构 | `src/types.ts`、顶层 `*-types.ts`、`workspaces.ts` | 与浏览器/Node 运行环境解耦；server 不依赖 feature 内部类型 |
| 浏览器认证、请求、SSE | `src/api.ts` | token 和 HTTP 错误在此处理；SSE 保留流式生命周期 |
| 工作空间隔离与取消 | `src/workspace-scope.ts` | URL、草稿命名空间与切换取消统一处理 |
| 会话列表/详情/时间线 | workspace/session hooks 与纯模型 | hooks 拥有 IO 和状态转换，纯模型拥有合并/分组算法 |
| 控制表单 | `features/control` | 草稿/请求 ID/回执在 hooks；共享请求/结果类型在顶层 |
| 设计与布局 | `styles.css` 有序导入、`styles/*`、`shared/ui` | 保留 CSS 覆盖顺序；通用展示不反向依赖业务 feature |
| Server 身份 | `auth.ts`、`authorization.ts`、`http/access.ts` | Server DB 是用户、设备和审计权威；authorization 拥有设备复核规则，HTTP adapter 负责身份提取与响应 |
| MCP 接入 | `mcp/http.ts`、`mcp/tools.ts`、`mcp/workspace.ts`、`mcp/workspace-tools.ts` | Server 在读取附件请求体前校验全局 token，按固定工具转发工作空间操作。工作空间改名复用中心登记操作 |
| Main Node 路由 | `http/main-node-routes.ts` | Server 确认配置版本及项目归属，经网关复用 Client 会话提交与回执 |
| Main Node 记忆主题 | `project-memory.ts`、`control.ts`、`useProjectMemoryTopics.ts` | Client 按注册项目读取索引和合成首条消息。表单记录当前选择，中心沿用版本化创建与工作空间转发 |
| Main Node 执行记录 | `source/main-node-executions.ts`、`http/main-node-execution-routes.ts`、`MainNodeExecutionRecords.tsx` | 来源 Client 共享投递分组与版本缓存，Server 为卡片查询目标摘要及上下文，为列表批量读取计数、关联目标活动和项目，浏览器按工作空间和会话隔离详情及处理 |
| Main Node 子会话权限 | `native-mcp-origin.ts`、`source/turn-permissions.ts`、`mcp/main-node-origin.ts` | 来源 Client 确认运行时、轮次与调用凭据，Server 复核当前项目并经加密网关传递，目标 App Server 确认并保存实际权限 |
| 工作空间转发与能力校验 | `workspaces/gateway.ts`、`transport/protocol.ts` | 协议 schema、帧大小/容量、签名、分片不可弱化 |
| Client 到 Server 的网络连接 | `client/connection.ts`、`client/ssh-proxy.ts` | SOCKS agent 只用于主动 WebSocket，目标域名由 SSH 主机解析，WSS 校验原地址的证书 |
| 本机能力装配 | `workspace-runtime.ts` | 创建依赖并负责 close；不把业务继续堆进入口 |
| 控制请求/幂等/队列 | `control.ts`、`message-queue.ts` | 用户请求的持久回执与队列语义不同于原生执行会话；与 native-control 分别持有 keyed executor |
| 原生运行时与桌面所有权 | `native-control.ts`、`native.ts`、`desktop.ts` | 一个会话不得出现第二 writer；不确定发送不能自动重放 |
| 原生会话审批 | `native-approvals.ts` | Monitor 承载的原进程等待网页答复，MCP 审批归发起调用的会话 |
| 会话残留进程 | `http/session-process-routes.ts`、`session-processes.ts`、各平台适配器 | 所属 Client 按会话状态分组并复核管理员设备及选中的会话。Windows 用进程句柄复核进程身份并终止，macOS 用 audit token 绑定身份并发信号 |
| 会话事实 | `source.ts` + 专用 readers | Codex 原始库只读；SQLite 与 rollout 是不同版本和故障回退来源 |
| 会话标题 | Codex App Server / `session-title.ts`、`source/session-index.ts` | Client 经管理员与会话范围校验调用原生标题写入。列表和详情读取 Codex 保存的名称，JSONL 回退从名称索引刷新 |
| 上传与文件读取 | uploads、project-files、file-preview、media | 上传绑定/范围/路径校验不同，不合并成万能文件服务 |
| 会话可视化预览 | source/message-files、file-preview、visualization-preview.html | 按消息引用和会话归属读取，HTML 以 JSON 传输并在隔离框架内执行 |
| 用量与计价 | usage、usage-parser、usage-query、pricing | parser 版本决定缓存失效；配置 JSON 是价格权威 |
| Sub2API 订阅用量 | `sub2api.ts`、`sub2api-usage.ts`、`http/sub2api-routes.ts` | Server 按配置端点采集和保存快照。管理员的列表和详情读取所选端点，全览读取全部端点。API Key 和调用记录查询所选上游 |
| 通知 | reporter/report-store、service/store、Lark adapters | Client 采集事实，Server 决定投递；LarkReadTracker 按私聊卡片与收件人匹配已读，CompletionNotifications 发布网页快照，不能合并两端队列 |
| 用户操作审计 | `audit.ts` | 唯一参数化写入；调用方拥有事件含义/时机及事务，AuthStore.log保留公开契约 |
| 运行配置 | config、cli、client/config、平台启动器 | 优先级是 CLI > 进程 env > 启动器 .env > 默认值；Node 入口不自动加载 .env |

## 状态所有权

| 状态 | 唯一拥有者/存储 | 生命周期与一致性 |
| --- | --- | --- |
| 用户、密码、登录设备、审计 | Server AuthStore / monitor.sqlite | 设备到期、撤销和角色变更必须在执行时复核 |
| MCP token 和请求指纹 | McpCredentials / Server monitor.sqlite | 管理员换发或撤销，Server 按当前凭据签发工作空间授权。Client 保存执行回执 |
| MCP 投递与轮次等待 | TurnWaits / Server monitor.sqlite，Client control_requests | 原生回执和精确轮次记录确认归属。上报提交后唤醒订阅，断线时保留已入库事实 |
| Main Node 托管等待与续跑 | ManagedTurnWaits / Server monitor.sqlite，现有 Client 消息队列 | 登记和去重绑定原始发起会话。续跑首次投递前解析负责会话，随后按持久的目标和请求 ID 查回执 |
| Main Node 结束通知与汇总 | MainNodeTasks / Server monitor.sqlite | 按核验派发及成功回执中的目标工作空间与会话 ID 判断子会话。用原始来源与实际续跑的精确地址计算网页汇总和最终托管续跑卡，按当前负责会话提供跟进入口 |
| Main Node 配置 | MainNodeStore / Server monitor.sqlite | 管理员按 workspaceId 和 projectId 保存，项目目录由 Client 查得。网页任务台和 Lark 默认创建读取同一配置，提交前复核配置版本 |
| Main Node 管理归属与交接 | MainNodeMerges / Server monitor.sqlite，MainNodeHandoffs 与原 Client 消息队列 | 在已核验的工作空间、项目 ID 和路径内持久化交接方向。写入归属、交接请求和审计使用一个事务。交接消息查询原回执后进入队列 |
| Main Node 父会话活动 | Server 批量查询与共用展示规则 | 来源项目与关联目标遵循既有可见范围和接手归属。运行状态由父会话与当前归属子会话各自的会话状态汇总。展示与排序使用活跃父会话的自身时间，其余状态使用最新有效子会话时间并回退到父会话时间。控制、审批与托管等待继续读原始轮次 |
| Client 临时授权 | client/access 本地库 | 从加密请求注入，不能替代中心最终授权 |
| 工作空间注册/AES 密钥 | WorkspaceStore / Server DB | 密钥固定持久化，握手证明不传密钥；重连不派生新密钥 |
| WS 连接/请求/背压 | 每实例 Gateway / MonitorClient | 断连取消，握手隔离，close 清理；不跨实例共享 |
| SSH SOCKS 隧道 | 启用代理的 MonitorClient 实例 | 隧道就绪后才连接 Server，隧道退出后随 WebSocket 退避重建，关闭 Client 时回收 |
| 会话执行/审批 | NativeDesktopControl / native runtimes | 原请求进程/会话绑定，断连取消审批，禁止在替代进程重放 |
| 会话压缩 | NativeDesktopControl / 当前运行时与轮次，CodexSource.activity / SQLite 兜底 | 自动压缩随条目生命周期，手动压缩随独立轮次。桌面读取当前轮的未完成压缩条目，旧模式沿用按轮次判定 |
| Lark 审批卡片 | Server LarkApprovals / `notification_lark_approval_cards` | 绑定原审批与私聊消息，存储安全摘要和已渲染状态。原始审批及一次性答复由 Client 持有 |
| 控制请求/队列/附件绑定 | Client SQLite 的 control/queue/upload tables | 消息和上传各自按请求 ID 幂等，发送结果不确定时保留事实 |
| Codex 会话与历史 | Codex SQLite / JSONL | 只读读取，可容忍版本差异/部分写入；Monitor 缓存不是事实权威 |
| 会话索引/outline/图片缓存 | Source readers / ImagePreviews 实例 | 按来源版本失效，限制体积和并发，close 释放 |
| 用量扫描断点/派生缓存 | UsageStore / usage.sqlite | 可重建；parser/价格变化触发对应失效 |
| Sub2API 配置及订阅账号快照 | Sub2ApiUsageCache / Server monitor.sqlite | 按端点 ID 保存账号、额度、账号详情和各自的采集状态。地址或 Key 变更原子废弃对应旧数据，关闭 Server 停止全部采集 |
| Sub2API 顶栏账号 | useSub2ApiSummary / localStorage | 按登录用户保存端点与订阅账号 ID，默认取所有端点各窗口最高值。切换更新当前浏览器的展示偏好 |
| 通知事件与待答问题 | Client report-store | Server 确认后清理，重启/重连可重传 |
| 通知策略/投递/去重 | Server notification store | 主轮次私聊卡随终态上报入队，工作空间、会话和轮次共用原持久去重，有限重试，不确定回执不能当成未发送 |
| Lark卡片已读跟踪 | Server LarkReadTracker / 内存Map | 按消息 ID 和收件人匹配，支持发送响应前到达的回执；配置变更使旧关联失效 |
| Lark `now` 会话卡片 | Server LarkNow / 内存 Map，Client 会话读取器 | 卡片绑定私聊发起人，切换取消过期读取，写入按卡片串行。会话和消息队列事实沿用 Client |
| 网页任务通知 | Server CompletionNotifications / 内存列表和 SQLite 去重 | 成功和失败上报提交后发布，关闭广播给所有连接。SSE 重连返回当前快照，已发布的 Main Node 汇总在 Server 重启后仍可关闭 |
| 认证 token | 浏览器 localStorage 或 sessionStorage / api | remember 决定位置；logout 清理两处并广播 |
| 草稿、请求 ID、附件引用 | control hooks / sessionStorage | 按账号、工作空间和会话隔离。Main Node 执行会话弹窗使用独立草稿，兼容同一会话作为投递目标 |
| 主题、布局、新建偏好 | 对应 hook / localStorage | 用户展示偏好，不是服务器业务事实 |
| 当前列表/详情/查询/展开 | 对应 feature hooks / React | SSE 通知失效，HTTP 重新读取，取消过期请求 |
| 全览面板与排序 | useRunningOverview / localStorage + React | 面板为本次访问状态。只有显式重排写持久排序，Main Node 排序与布局按用户和配置版本隔离 |
| Main Node 主子会话全览 | main-node-overview / useMainNodeOverview / main-node-overview-model | Server 返回已排序的主会话与关联，按登录设备及配置版本授权分空间读取。浏览器按当前查询和筛选分别保留已返回数据，逐空间合并状态、搜索、计数和分页。子行筛选按主会话独立保存，正文随选中的详情挂载 |
| Main Node 全览用户消息时间 | CodexSource / SQLite 与执行绑定的增量 JSONL 快照 | 来源 Client 按配置项目及原会话投影时间。内部执行计数批次按需返回时间，旧 Client 缺少时间时用创建时间和会话 ID |
| Main Node 主子会话及各派发轮次的进展 | main-node-overview / main-node-execution-turns / CodexSource | 全览读取助手消息的实际时刻。会话列用工具调用的时刻和事件 ID 显示并定位执行过程。标题末尾的相对活动时间与子行排序共用会话时间。子行、普通详情和发送控制按目标工作空间和会话 ID 定位。显式执行记录与审批使用原轮次 |
| Main Node 分屏与底栏运行入口 | useMainNodeRunningSessions / MainNodeOverview | 共用配置项目的运行查询与总数。分屏复用普通全览的面板跟踪，执行明细随记录窗口挂载与取消 |
| 工作空间运行计数 | useWorkspaceRunningSessions / useSessionList | 共用全项目运行查询。成功结果提供分空间总数，未同步、离线或读取失败的空间显示未知 |
| 会话历史与阅读锚点 | useSessionDetail / DetailLoader、useTimeline | 全览的每个面板独立持有同一套 hooks，隐藏或离线停止详情轮询，放大沿用该面板状态 |
| 正在执行的会话近期详情 | Client 本地会话读取器、Server WorkspaceGateway / RecentSessionCache | 协商后按当前连接上报，Server 按工作空间和线程索引内存窗口，中心鉴权后读取。历史分页沿用 Client 卷宗的原始游标，结束、断开、过期及 Server 重启淘汰对应窗口 |

## 技术方案清单与兼容约束

- TypeScript strict + React 19 + Vite；Express 5 + Node 24 SQLite；tsx 的 Node test runner；Playwright 桌面/移动 Chromium。无需新增状态框架、ORM、通用 DI 或测试框架。
- HTTP/SSE 用于浏览器；WebSocket/AES 用于 Server/client；原生 JSON-RPC、owner IPC、显式旧 pipe 用于不同会话所有权。这些协议不属于同义重复。
- Zod 校验外部输入，TypeScript 表达内部契约。不能用仅编译期类型替代运行时校验。
- 多个领域错误类携带不同恢复语义：ControlError 的 uncertain/code、HTTP ApiError 的 status/state、文件/Git/终端的领域失败。统一日志格式前先保留这些语义。
- 通知、HTTP、原生执行、SSE 的重试条件不同；禁止以通用 retry 包装器抹平幂等性与不确定结果。
- Windows ConPTY 与 macOS shell/权限路径是产品支持约束。自动测试不能替代真实桌面审批、macOS 权限或生产升级验收。

## 已识别偏离

初始重复/越界包括 Attachment、Project、Goal/Receipt 跨端定义、三处授权 SQL/复核顺序、两套 per-thread promise lane、图片请求绕过统一 API、部分视图直接请求/持久化、无调用方 OverviewCards、用量类型环，以及 CI 遗漏单元/接口检查。逐项状态和优先级见 [任务池](backlog.md)。文件较长本身不是抽象依据；通知服务和任务概览须先按状态与行为确定边界。

治理后上述已迁移或删除，新增机器约束见 ADR-004/007/009。按 feature 目录聚合时仍存在 control 使用 GitBranchSelector、git 使用 PromptForm，以及附件使用 workspace 会话选择器的双向组合关系；它们通过具体组件契约协作，没有文件级类型/运行时环。当前不为目录图形式改造为复杂的 render callback 链；若未来拆为独立包，再按包契约重新选择归属。
