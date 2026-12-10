# Codex Monitor MCP

管理员在「设置与访问管理 → MCP」签发全局 token。客户端使用 Streamable HTTP 连接 Server 的 `/mcp`，每次请求携带 `Authorization: Bearer <token>`。支持 `2026-07-28` 和 `2025-11-25` 两个协议版本。内置的 MCP 管理员身份作用于所有已注册工作空间，工作空间仍按本机的会话范围、附件归属、权限和平台能力校验。远程连接使用 HTTPS。

带附件的调用需要更新 Server 和目标 Client。`codex_monitor_get_workspaces_status` 返回 `attachmentRequests` 能力标记。旧版 Client 继续提供它原有的会话读写和回执接口。需要新版 Client 的操作会返回 `CLIENT_UPGRADE_REQUIRED`。

## Codex 的调用审批

发起请求的 Codex 按当前会话策略决定是否要求确认。上传附件和创建会话会修改目标工作空间的状态。需要确认时，在发起调用的会话中审批。Monitor 承载的会话使用网页「权限审批」面板，桌面持有的会话使用 Codex 桌面界面。

Codex 在审批被拒绝时可能返回 `user rejected MCP tool call`。若调用在审批阶段终止，Monitor Server 收不到这次写入，创建会话的 `requestId` 查不到投递回执。[Codex App Server 审批协议](https://learn.chatgpt.com/docs/app-server#mcp-server-elicitation-requests)

## 上传、创建和追加

1. 在调用方机器上读取文件，编码为标准 Base64。用 `codex_monitor_upload_attachment` 发送 `workspaceId`、`name`、`contentBase64` 和调用方生成的 UUID `requestId`，可选 `type`。单文件最多 20 MiB，反向代理须接受 Base64 编码后的 JSON 请求体，例如 28 MiB。
2. 使用返回的 `attachment.id` 调用 `codex_monitor_create_session` 或 `codex_monitor_append_message`。`attachments` 是同一工作空间内最多 10 个互不重复的附件 ID。只发送附件时传 `prompt: ""`。
3. 调用时为创建和追加各生成独立的 UUID `requestId`。断线后使用原工作空间、请求 ID 和参数重试。查询 `codex_monitor_get_request_receipt` 可以得到会话 ID 和投递状态。`succeeded` 表示 Codex 已接收操作，`queued` 表示待发送，`unknown` 表示提交结果待确认。已知的新会话 ID 会出现在首条消息待确认的回执中。

上传重试复用原工作空间、请求 ID、文件名、类型和内容。已保存的上传会返回原附件 ID，复用请求 ID 提交不同内容会报冲突。上传绑定、文件清理和附件重用遵循网页规则。上传、创建和追加分别使用各自的请求 ID。附件随消息受理后，移除接口会拒绝删除。

创建可选 `model`、`thinking`、`permissionMode`、`channel` 和 `asGoal: true`。追加可选前四项和 `nextTurn: true`。Server 核验为 Main Node 派发的追加默认走 Monitor 原生路径，由现有会话持有者接收并提供轮次回执。其他追加默认根据会话归属选择通道。`channel` 可显式指定 `desktop` 或 `monitor`，权限切换按现有 Monitor 通道限制执行。排队回执中的 `message` 会报告已确认的等待原因，可选 `queueCheckedAt` 为最近记录该原因的 Unix 毫秒时间。斜杠开头的追加内容按原文发送，执行命令使用 `codex_monitor_run_session_command`。读取会话时，`codex_monitor_get_session` 的 `state: "syncing"` 表示本机会话索引正在同步。

### 重命名会话

`codex_monitor_rename_session` 接收 `workspaceId`、`sessionId` 和 `title`。使用现有 MCP 管理员 token，可指定当前运行中的主会话或目标 Client 范围内可操作的会话。连续空白合并为一个空格，去掉首尾空白后标题须为 1–60 个 Unicode 字符。

```json
{
  "workspaceId": "workspace-a",
  "sessionId": "e7cd3e02-e56f-4ee0-a779-fdfcb05b81ae",
  "title": "完善 Main Code 登录入口与全览交互"
}
```

成功返回 `{workspaceId, status: 200, data: {sessionId, title}}`。Codex 保存会话名称，原轮次继续运行。可用 `codex_monitor_get_session` 或 `codex_monitor_read_session_timeline` 回读，网页列表和详情随正常刷新显示标题。归档或内部子代理会话返回 `CONFLICT`，找不到工作空间或会话返回 `NOT_FOUND`，节点离线返回 `WORKSPACE_OFFLINE`。Server 和目标 Client 都需要包含此接口的版本。

### 等待提交的轮次

把一次或多次创建、追加的原工作空间与请求 ID 交给 `codex_monitor_wait_for_turns`。每次接收 1–16 个唯一的目标，按传入顺序返回。可跨节点等待，同一轮追加的多个请求也可以一起等待。参数如下。

```json
{
  "requests": [
    { "workspaceId": "workspace-a", "requestId": "e7cd3e02-e56f-4ee0-a779-fdfcb05b81ae" },
    { "workspaceId": "workspace-b", "requestId": "c30dabc0-95b2-4e0e-9aa2-6c191b88f9ea" }
  ],
  "mode": "all",
  "timeoutMs": 45000
}
```

`mode` 默认为 `all`，等每项都已有结果或需要调用方处理。`any` 在任一项达到该条件时返回同一批的快照。任一精确轮次待审批或待答复时，两种模式都会立即返回全批快照，包含仍在运行的目标。`timeoutMs` 为 1–45,000，默认 45,000。返回 `{reason, results}`。达到返回条件时 `reason` 为 `condition_met`，到时仍未达到时为 `timed_out`。用原 `requests` 可以继续等待。关闭 HTTP 调用会释放服务端等待，已派发的工作继续按其原生命周期运行。

| 每项的 `status` | 含义 |
| --- | --- |
| `completed`、`failed`、`interrupted` | 精确轮次的结果，提供 `sessionId`、`turnId`、`finishedAt` |
| `blocked` | 精确轮次有待处理项，`blocker.kind` 为 `approval` 或 `input`，`blocker.id` 标识当前待处理项 |
| `delivery_failed`、`cancelled` | 投递回执确认发送失败或排队取消，可用 `get_request_receipt` 读取详情 |
| `running` | 已证实所绑定的轮次，仍在等待结果 |
| `pending_delivery` | 等待排队、提交回执或候选轮次的证据，`deliveryState` 表示已知回执状态 |
| `delivery_unconfirmed` | 交付不明、缺少回执或无法证实对应轮次。已知时仍返回 `sessionId` 和 `deliveryState`，可查询原回执或会话 |
| `offline`、`workspace_not_found` | 节点断开连接或登记已移除。已入库结果可在节点离线时返回 |

无阻塞时，`running` 和 `pending_delivery` 会继续等待，直到满足所选模式或超时。服务端通过已有的 Client 上报唤醒等待。进入时可按原请求补查一次回执或精确轮次。原生回执可能带已证实的 `turnId`。显式桌面 tools 通道和旧 Client 可能只提供会话 ID。旧 App Server 在追加到活跃轮次时还可能返回临时提交 ID，等待会将其视为候选。 [Codex App Server 上游记录](https://github.com/openai/codex/issues/36866)

拿到三元组 `{workspaceId, sessionId, turnId}` 后，调用 `codex_monitor_read_turn`。它读取该轮状态和已同步的最后回复。`state: "syncing"` 时可以稍后重读同一轮。`truncated: true` 表示正文受 MCP 大小限制，回复仍可在对应会话的轮次历史中查看。

### Main Node 子会话权限

通过 Main Node 网页或 Lark 在 Monitor 通道启动主会话时，`codex_monitor_create_session` 会自动沿用发起轮次的生效沙箱、网络、审批策略和审批人。已验证的主会话即使传入 `permissionMode`，也按发起轮次的实际权限创建。工作区写权限使用目标项目目录。子会话的首轮及后续由 Monitor 续接的轮次使用继承的设置，除非用户明确切换权限。普通 MCP 调用仍可指定权限预设。

使用设置页生成的 `codex-monitor` Streamable HTTP 配置。中心 Server、来源与目标 Client 都需要支持本功能，已验证的 CLI 版本为 0.174.0。升级前已运行的主会话需要由新版 Monitor 承载新的轮次后才能提供来源凭据。来源无法验证、目标版本不支持或权限不可等价应用时，工具返回相应反馈。查询或重试时沿用原请求 ID。 [App Server 协议](https://learn.chatgpt.com/docs/app-server)

### Main Node 托管等待与下一轮

在当前配置的 Main Node 项目内，由 Monitor 承载的运行轮次调用 `codex_monitor_register_turn_wait`。Server 复用子会话权限透传的来源绑定，核对实际 MCP 调用项和批次内容。父会话从运行时证据取得。

```json
{
  "batchId": "6bbb12d7-9b9c-4bd4-9ade-746fc8797b85",
  "requests": [
    { "workspaceId": "worker-a", "requestId": "e7cd3e02-e56f-4ee0-a779-fdfcb05b81ae" },
    { "workspaceId": "worker-b", "requestId": "c30dabc0-95b2-4e0e-9aa2-6c191b88f9ea" }
  ],
  "condition": "all"
}
```

`batchId` 是调用方生成的 UUID。每批包含 1–16 个已登记的 MCP 创建或追加请求。`condition` 默认为 `all`。同一发起会话使用同一批次 ID、凭据、配置版本和目标集合重复登记，会读取原批次，目标顺序可以调整。批次保留首次登记顺序。查询入口为 `codex_monitor_get_turn_wait({batchId})`，使用现有 MCP 管理员凭据。

登记和查询返回 `{batchId, condition, state, origin, results, resumes}`。`waiting` 表示仍等目标证据。`ready` 表示已齐终态并记录最终续跑。`cancelled` 表示配置版本或登记凭据已经失效。`results` 沿用批量等待的每项状态。最近的续跑记录包含可查询的 `requestId`、`reason` 和回执状态 `state`。其中 `pending`、`checking`、`queued` 分别表示待投递、待核对、已排队。`sent` 表示 Codex 已接收续跑提示。投递失败或结果不明时，用续跑的原 `requestId` 查询回执。

同一批次按工作空间、会话、轮次、待处理类型和 ID 对阻塞去重，每次发现的多个新阻塞共用一条续跑。所有目标进入终态后再记录一次 `all_terminal`。齐备时可合并尚未尝试的阻塞续跑。已经尝试的续跑先核对回执，最终续跑在其后投递。子任务离线或缺少轮次证据时保留等待。节点登记被移除、投递失败、队列取消和轮次中断都可进入最终汇总。

续跑提示第一行是 JSON，包含 `type: "codex_monitor.main_node_resume"`、`version: 1`、`batchId`、续跑的 `requestId`、`reason`（`blocked` 或 `all_terminal`）和原 `requests`。Server 保存这条提示并以 `nextTurn: true` 投递到已核验会话。父节点重连或 Server 重启后，沿原请求 ID 查回执再决定是否补投。

Main Node 的项目 `AGENTS.md` 可加入以下调用约定。

1. 用 `codex_monitor_create_session` 或 `codex_monitor_append_message` 派发子任务，保留每项的工作空间和请求 ID。用新 UUID 作为 `batchId`，登记 `codex_monitor_register_turn_wait`。取得登记结果后结束当前轮次。登记结果丢失时用同一 `batchId` 查询或重试。
2. 收到 `blocked` 续跑后，立即用 `codex_monitor_get_turn_wait` 读取原批次快照，按工作空间、会话、轮次和类型核对阻塞。分工、共享资源或交接冲突由主会话先在已有授权内协调，通过 `codex_monitor_append_message` 分别通知受影响的原有子会话，逐一核对投递回执。确需用户审批或补充信息时，指明待处理的子会话，引导用户从 Main Node 的原执行记录打开它。读取并汇总已完成的精确轮次，完成可独立开展的工作后尽快结束本轮。Server 会继续托管同一批次。
3. 收到 `all_terminal` 后按每项精确轮次调用 `codex_monitor_read_turn`，汇总完成、失败与中断。用原批次状态和回执排查投递不明。

### 可执行示例

保存下面的脚本为 `monitor-mcp-example.mjs`。先设置 `MONITOR_MCP_URL` 为完整 `/mcp` 地址并从安全来源设置 `MONITOR_MCP_TOKEN`。直接运行脚本列出工作空间，传入工作空间 ID 列出项目。提供完整参数后，脚本会上传两个文件并请 Codex 分别在首条和追加消息中读取它们。重试时沿用同一个计划文件和原附件。

```sh
node monitor-mcp-example.mjs
node monitor-mcp-example.mjs "$workspace_id"
node monitor-mcp-example.mjs "$workspace_id" "$project_id" ./requests.json ./first.txt ./follow-up.txt
```

```js
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const [workspaceId, projectId, planPath, firstPath, followUpPath] = process.argv.slice(2);
const { MONITOR_MCP_URL: url, MONITOR_MCP_TOKEN: token } = process.env;
const protocolVersion = '2025-11-25';
let id = 0;
if (!url || !token) throw new Error('请设置 MONITOR_MCP_URL 和 MONITOR_MCP_TOKEN。');

async function rpc(method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(method !== 'initialize' && { 'MCP-Protocol-Version': protocolVersion }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(response.status + ' ' + text);
  const message = JSON.parse(response.headers.get('Content-Type').includes('text/event-stream')
    ? text.split('\n').find((line) => line.startsWith('data: ')).slice(6)
    : text);
  if (message.error) throw new Error(JSON.stringify(message.error));
  return message.result;
}

async function call(tool, args) {
  const result = await rpc('tools/call', { name: 'codex_monitor_' + tool, arguments: args });
  if (result.isError) throw new Error(result.content[0].text);
  return result.structuredContent;
}

await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'example', version: '1' } });
if (!workspaceId) {
  console.log(await call('list_workspaces', {}));
} else if (!projectId) {
  console.log(await call('list_projects', { workspaceId }));
} else {
  if (!planPath || !firstPath || !followUpPath) throw new Error('请提供计划文件和两个附件路径。');
  if (!existsSync(planPath)) {
    writeFileSync(planPath, JSON.stringify({
      workspaceId, projectId, firstUpload: randomUUID(), create: randomUUID(),
      followUpUpload: randomUUID(), append: randomUUID(),
    }), { flag: 'wx', mode: 0o600 });
  }
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  if (plan.workspaceId !== workspaceId || plan.projectId !== projectId)
    throw new Error('计划文件属于另一个工作空间或项目。');
  async function upload(path, requestId) {
    const { attachment } = await call('upload_attachment', {
      workspaceId, requestId, name: basename(path), contentBase64: readFileSync(path).toString('base64'),
    });
    return attachment.id;
  }

  const created = await call('create_session', {
    workspaceId, projectId, requestId: plan.create,
    prompt: '请读取首条消息的附件并概述内容。',
    attachments: [await upload(firstPath, plan.firstUpload)],
  });
  console.log(created);
  if (created.state === 'succeeded') {
    const { sessionId } = created;
    let session;
    for (let attempt = 0; attempt < 15; attempt++) {
      session = await call('get_session', { workspaceId, sessionId });
      if (session.state === 'available') break;
      await wait(1000);
    }
    if (session?.state !== 'available') throw new Error('会话仍在同步，请稍后用同一个计划文件重试。');
    const appended = await call('append_message', {
      workspaceId, sessionId, requestId: plan.append, nextTurn: true,
      prompt: '请读取这条消息的附件。',
      attachments: [await upload(followUpPath, plan.followUpUpload)],
    });
    console.log(appended);
    if (['succeeded', 'queued', 'pending', 'unknown'].includes(appended.state)) {
      const waited = await call('wait_for_turns', {
        requests: [created, appended].map(({ workspaceId, requestId }) => ({ workspaceId, requestId })),
      });
      console.log(waited);
    }
  }
}
```

## 工具索引

工具名均以 `codex_monitor_` 开头。`tools/list` 返回每项工具的参数标准、可选字段和描述。

| 功能 | 工具名后缀 |
| --- | --- |
| 工作空间与项目 | `list_workspaces`、`get_workspaces_status`、`get_workspace_overview`、`rename_workspace`、`list_projects`、`get_control_options`、`list_models` |
| 会话与活动 | `list_sessions`、`get_session`、`read_session_messages`、`wait_for_turns`、`read_turn`、`read_session_timeline`、`read_session_outline`、`read_computer_use`、`get_attention`、`export_session` |
| 会话控制 | `create_session`、`append_message`、`rename_session`、`get_request_receipt`、`manage_request`、`register_turn_wait`、`get_turn_wait`、`get_session_control`、`get_session_goal`、`run_session_command`、`read_approvals`、`answer_approval` |
| 附件与文件 | `upload_attachment`、`read_attachment`、`remove_attachment`、`list_project_files`、`read_session_image`、`preview_session_file`、`download_session_file` |
| Git 和进程 | `read_git`、`list_git_branches`、`switch_git_branch`、`preview_process_cleanup`、`clean_session_processes`、`clean_workspace_processes` |
| 项目终端 | `open_terminal`、`read_terminal`、`write_terminal`、`resize_terminal`、`close_terminal` |

工作空间 JSON 工具通常返回 `{workspaceId, status, data}`。`rename_workspace` 返回 `{data: {ok: true}}`。项目和会话列表每页最多 50 条，通过 `nextCursor` 翻页。文本消息按日志页读取，每页最多 20 条，可能出现空页或截断标记。详细时间线使用 `data.before` 读旧页。若 JSON 响应超出 4 MiB，使用该工具提供的分页或筛选参数缩小结果。

附件、会话导出、截图和文件下载返回 `contentBase64`。按字节跟随 `nextOffset` 拼接内容，`null` 表示读完。单段最多 96 KiB，读取偏移最多 100 MiB。分段读取可变文件时，调用方需要保证各段来自同一版本。终端输出使用 `data.next` 作为下次读取的 `after`。终端与进程清理预览分别受当前 MCP 设备和工作空间约束。终端键入本身可能执行操作，重试前先读输出。

## 与网页的差异

| 网页能力 | MCP 行为及原因 |
| --- | --- |
| 初始化、登录、退出、密码、登录设备、访问账号和 MCP token 状态及管理 | 这些操作由网页处理。MCP 使用独立服务身份。 |
| 新注册、移除工作空间，读取或轮换 AES 连接密钥 | 这些操作建立或撤销节点信任，可能交付连接凭据，由网页管理员管理。MCP 可读取工作空间状态和修改名称。 |
| Server 与独立 Client 在线更新、用量统计与 Sub2API | 从网页中的对应入口操作。`get_workspaces_status` 提供 Client 更新状态。 |
| 飞书/Lark 设置、测试投递、会话关注及完成通知 | 网页提供配置、订阅和关闭通知。已授权接收人可通过飞书操作会话。 |
| 会话活动实时推送 | 网页通过 SSE 持续订阅。MCP 可读取任务状态，以及按投递请求批量等待轮次。 |
| 文件预览、截图和导出 | MCP 返回结构化预览或分段文件字节，浏览器负责渲染、文件保存和沙箱执行可视化页面。 |
| 草稿、主题、布局、全览分屏、滚动位置、唤醒锁和剪贴板 | 状态或能力位于浏览器标签页、浏览器存储或设备。 |
| 接手会话、插入文件路径和 Git 审查等编辑器快捷操作 | 网页在本地拼接提示词。MCP 调用方可读取相同的会话、文件和 Git 数据，再提交自己的提示词。 |
