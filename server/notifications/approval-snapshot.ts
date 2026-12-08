import { z } from 'zod';
import type { ApprovalControl, ApprovalRequest } from '../../src/approval-types.js';
import type { CodexSource } from '../source.js';

export const larkApprovalsPath = '/api/control/lark-approvals';
export const isLarkApprovalsPath = (path: string) =>
  /^\/api\/control\/lark-approvals(?:\/|$)/i.test(path);

const threadId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const turnId = z.string().min(1).max(200);
export const approvalDecision = z.enum(['accept', 'decline']);
const approvalRevision = z.number().int().nonnegative();
const approvalIdentity = {
  id: z.uuid(),
  threadId,
  turnId,
};
const pendingApproval = z.strictObject({
  ...approvalIdentity,
  revision: approvalRevision,
  expiresAt: z.number().int().positive(),
  canAccept: z.boolean(),
  title: z.string().max(80),
  scope: z.string().max(80),
  session: z.string().max(120),
  project: z.string().max(80),
  summary: z.array(z.string().max(180)).max(8),
  targetWorkspaceId: z.union([z.uuid(), z.literal('local')]).optional(),
});
const settledApproval = z.strictObject({
  ...approvalIdentity,
  state: z.enum(['answered', 'expired', 'cancelled']),
  decision: approvalDecision.optional(),
});
export const approvalSnapshot = z.strictObject({
  pending: z.array(pendingApproval).max(64),
  settled: z.array(settledApproval).max(256),
});
export const larkApprovalAnswer = z.strictObject({ turnId, revision: approvalRevision, decision: approvalDecision });
export const larkApprovalResult = z.strictObject({
  state: z.enum(['answered', 'expired', 'cancelled', 'changed', 'unavailable']),
  decision: approvalDecision.optional(),
  applied: z.boolean().optional(),
});
export type PendingLarkApproval = z.infer<typeof pendingApproval>;
export type LarkApprovalSnapshot = z.infer<typeof approvalSnapshot>;
export type LarkApprovalAnswer = z.infer<typeof larkApprovalAnswer>;
export type LarkApprovalResult = z.infer<typeof larkApprovalResult>;

export function approvalLabel(value: string, limit: number) {
  return value.slice(0, 512)
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/(?:https?|ssh):\/\/\S+/gi, '［链接］')
    .replace(/(?:bearer\s+|(?:api[-_ ]?key|token|password|secret|密码|密钥)\s*[:=]\s*)\S+/gi, '［凭据］')
    .replace(/\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ya29\.)\S+/gi, '［凭据］')
    .replace(/\b(?:[A-Fa-f0-9]{32,}|[A-Za-z0-9+/_=-]{40,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+)\b/g, '［已隐藏］')
    .replace(/\s+/g, ' ').trim().slice(0, limit);
}

const operationNames = {
  command: '执行命令',
  'file-change': '修改文件',
  permissions: '申请额外权限',
  'mcp-tool-call': '执行 MCP 工具',
};
const commandNames = new Set([
  'bash', 'sh', 'zsh', 'fish', 'powershell', 'pwsh', 'cmd', 'git', 'node', 'npm', 'npx',
  'pnpm', 'yarn', 'python', 'python3', 'rg', 'grep', 'cat', 'ls', 'curl', 'make', 'cargo', 'go',
  'docker', 'kubectl', 'ssh', 'cp', 'mv', 'rm', 'mkdir', 'printf',
]);
const knownToolArguments = z.object({
  workspaceId: z.union([z.uuid(), z.literal('local')]).optional().catch(undefined),
  projectId: z.uuid().optional().catch(undefined),
  sessionId: z.uuid().optional().catch(undefined),
  prompt: z.string().optional().catch(undefined),
  attachments: z.array(z.unknown()).optional().catch(undefined),
});

function approvalSummary(request: ApprovalRequest) {
  const values = (label: string) => request.details.filter((detail) => detail.label === label).map(({ value }) => value);
  const first = (label: string) => values(label)[0];
  const summary: string[] = [];
  let targetWorkspaceId: PendingLarkApproval['targetWorkspaceId'];
  if (request.kind === 'mcp-tool-call') {
    const server = approvalLabel(first('MCP 服务') ?? '', 72);
    const tool = approvalLabel(first('工具') ?? '', 96);
    if (server) summary.push('MCP 服务：' + server);
    if (tool) summary.push('工具：' + tool);
    const size = first('附件大小');
    if (size && /^\d+ 字节$/.test(size)) summary.push('附件大小：' + size);
    if (tool === 'codex_monitor_create_session' || tool === 'codex_monitor_send_message') {
      const args = knownToolArguments.safeParse(JSON.parse(first('工具参数') ?? '{}')).data;
      targetWorkspaceId = args?.workspaceId;
      if (args?.projectId) summary.push('目标项目：' + args.projectId);
      if (args?.sessionId) summary.push('目标会话：' + args.sessionId);
      if (args?.prompt !== undefined) summary.push('消息长度：' + args.prompt.length + ' 字符');
      if (args?.attachments?.length) summary.push('已选附件：' + args.attachments.length + ' 个');
    }
  }
  if (request.kind === 'command') {
    const command = first('命令');
    const executable = command?.trim().match(/^(?:["']?)([^"'\s;&|]+)/)?.[1]?.split(/[\\/]/).pop()?.toLowerCase();
    const name = executable?.replace(/\.exe$/, '');
    if (name && commandNames.has(name)) summary.push('程序：' + name);
    if (command) summary.push('命令长度：' + command.length + ' 字符');
    const network = first('连接目标')?.match(/^(https?|tcp|udp|socks5):\/\/([A-Za-z0-9.-]{1,96}(?::\d{1,5})?)$/i);
    if (network) summary.push('连接目标：' + approvalLabel(network[2], 100));
  }
  if (request.kind === 'file-change') {
    const changes = values('修改类型');
    for (const type of ['新增', '修改', '删除']) {
      const count = changes.filter((change) => change === type).length;
      if (count) summary.push(type + ' ' + count + ' 个文件');
    }
    if (!request.canAccept) summary.push('正在等待文件差异。');
  }
  if (request.kind === 'permissions' || request.kind === 'command') {
    const network = first('网络访问');
    if (network === '允许访问网络' || network === '禁止访问网络') summary.push(network);
    for (const label of ['读取路径', '写入路径', '禁止访问路径']) {
      const count = values(label).length;
      if (count) summary.push(label + '：' + count + ' 项');
    }
  }
  return { summary, targetWorkspaceId };
}

export async function readApprovalSnapshot(
  source: Pick<CodexSource, 'get'>,
  approvals?: ApprovalControl,
): Promise<LarkApprovalSnapshot> {
  const pending = await Promise.all((approvals?.list() ?? []).map(async (request) => {
    const session = await source.get(request.threadId);
    if (!session || session.archived || session.subagent) return;
    // The session lookup can yield while a browser answers or the process exits.
    const current = approvals!.get(request.threadId, request.id);
    if (current.state !== 'pending') return;
    return pendingApproval.safeParse({
      id: current.id,
      threadId: current.threadId,
      turnId: current.turnId,
      revision: current.revision ?? 0,
      expiresAt: current.expiresAt,
      canAccept: current.canAccept,
      title: current.kind === 'command' && current.title === '向终端发送输入'
        ? current.title : operationNames[current.kind],
      scope: current.kind === 'permissions' ? '仅本轮有效' : '仅允许本次操作',
      session: approvalLabel(session.title, 120),
      project: approvalLabel(session.project, 80),
      ...approvalSummary(current),
    }).data;
  }));
  return {
    pending: pending.filter((entry) => entry !== undefined),
    settled: (approvals?.settled() ?? []).flatMap((entry) => {
      const parsed = settledApproval.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    }),
  };
}
