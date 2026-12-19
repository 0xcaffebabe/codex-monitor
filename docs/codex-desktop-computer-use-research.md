# Codex 桌面端 Computer Use 接入调研

2026-12-19，Apple Silicon，macOS 27.2.1，ChatGPT 桌面端 `26.1215.40051`（构建 `44273`），内置 Codex CLI `0.179.0-alpha.5.1`，REA `7.2.0`。

**当前版本没有找到可供 Monitor 独立调用、同时保留桌面 Computer Use 和交互审批的接口。** 官方远程访问使用主机上的会话、插件、权限和 Computer Use，支持已配对的 ChatGPT 移动端和桌面端。Monitor 若要保留这些能力，可以验证通过获得系统授权的界面操作，把发送动作交给正在运行的 Codex 桌面端。此次未完成桌面端到端验收。[官方远程访问](https://developers.openai.com/codex/remote-connections) · [Computer Use](https://learn.chatgpt.com/docs/computer-use)

## 现有调用链

- Monitor 的 `NativeRpc` 启动独立的 `app-server --listen stdio://`，创建或恢复会话，并在原连接处理审批与回执。项目也保留桌面 owner 转发和显式旧 tools pipe。此次观察到的桌面 `app-server` 使用应用自身的 stdio 连接，本机未发现正在监听的旧 owner socket，CLI 的共享 daemon 也未在运行。[原生控制与审批](native-control.md) · [桌面与原生控制装配](../server/desktop-control.ts) · [App Server 启动](../server/native.ts)
- 桌面版启动自己的 App Server 时，配置应用托管的 `unified-computer-use` 插件。该插件经 `cua_repl` 将操作交给原生 Computer Use 服务，并使用桌面提供的权限与审批上下文。服务代码中可见调用进程身份检查。此前 macOS 实测也确认了旧 tools pipe 的对端鉴权，但那份记录针对桌面会话工具。[旧 tools pipe 实测](macos-client-test-report.md)
- 从本机 CLI 生成的 App Server schema 包含 Computer Use 策略类型和通用 `mcpServer/tool/call`。后者调用目标会话已经配置的 MCP 工具。生成的请求表未发现独立的 Computer Use 点击或截图方法。[App Server 协议](https://learn.chatgpt.com/docs/app-server)

## 隔离实测

使用独立的 Codex 数据目录、回环模型与只返回固定字符串的 MCP fixture，测试使用桌面包自带的 CLI。

| 路径 | 结果 |
| --- | --- |
| Monitor 的 `NativeRpc` 连接独立 App Server | 可创建会话。创建前和创建后只发现显式配置的 fixture MCP，远控状态为 `disabled`。 |
| 官方 App Server Unix socket | 两路 WebSocket 连接访问同一个隔离 App Server。第一路新建会话，第二路从已加载列表与详情读到同一个会话。另测 `app-server proxy` 初始化超时。 |
| 在会话活跃时从外部 `codex queue` 入队 | 原运行时可读到队列项，前轮结束后自动启动下一轮。两轮在同一个会话里完成。原会话保留 fixture 工具，后续用 `mcpServer/tool/call` 成功调用。测试模型发出的轮次内调用未触发 fixture。 |
| 在会话空闲时从外部 `codex queue` 入队 | 原运行时可查询该队列项，五秒观察窗口内未自动启动。由原运行时执行 `thread/queue/start` 后，同一会话启动新轮并完成，队列清空。 |

`codex queue` 的成功回执对应入队。若将它接入 Monitor，应以原会话的实际轮次确认执行，并保留已有请求去重及结果不明时查询原回执的语义。桌面代码使用了 `thread/queue/*`，但此次的入队、唤醒与工具验证都发生在隔离 App Server 中。[CLI 命令参考](https://learn.chatgpt.com/docs/developer-commands?surface=cli) · [现有队列](../server/message-queue.ts)

## 桌面端待验证事项

- 桌面包存在使用本地共享 daemon 的实验分支。本机实际走 stdio。静态观察显示共享分支先于桌面插件启动参数的组装，仍需在该模式下核对真实会话的工具与审批。
- 通过系统授权的 UI 操作，验收在桌面中打开项目、提交首条消息、继续同一会话，以及在实际轮次中调用 Computer Use 并显示原生审批。`codex app <path>` 是可用的项目导航入口。此次终端探针的 Accessibility 授权为 `false`，屏幕捕获授权为 `true`，尚未运行桌面发送验证。[CLI 命令参考](https://learn.chatgpt.com/docs/developer-commands?surface=cli)
- Windows 和 Linux 未验。此次探测未向真实会话发送消息，也未重新启动本机桌面应用或 Monitor 服务。

## REA 证据范围

- 对安装包执行 `inspect-desktop-application`，对 `app.asar` 的启动与 App Server 模块执行定向 `analyze-javascript-application`，并用 `inspect-macho` 检查 Computer Use 服务。`app.asar` 的 SHA-256 为 `0a3404124bb6202728d1d508b2042aea05cb0a9d7eca6c60627b1526ff243ced`。
- REA 记录了七个 unpacked 文件的 ASAR 摘要不符。主 App Server 模块的成员变更分析达到资源上限，`webview.asar` 的队列模块因体积跳过 AST 分析。结合归档原文、本机进程与隔离运行结果核对了启动和队列行为。原生服务探测脚本的响应解析有误，因此该次直连探测未作为鉴权实证。[REA](https://github.com/morluto/rea)
