import { z } from 'zod';
import type { MainNodeStore } from '../main-node.js';
import {
  mainNodeOriginResult,
  mainNodeOriginRoute,
  mcpOriginAttestation,
  originKey,
  type MainNodeOriginRequest,
} from '../main-node-permissions.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import { mcpError, requestId, sessionId, workspaceId } from './protocol.js';

const codexMeta = z.object({
  threadId: z.unknown().optional(),
  callId: z.unknown().optional(),
  'x-codex-turn-metadata': z.unknown().optional(),
});
const turnMetadata = z.object({
  thread_id: z.unknown().optional(),
  turn_id: z.unknown().optional(),
});
const callId = z.string().min(1).max(200);
const binding = z.tuple([workspaceId, originKey]);

export function mcpCreationOrigin(header: string | null, metadata: unknown) {
  const meta = codexMeta.safeParse(metadata).data;
  const turn = turnMetadata.safeParse(meta?.['x-codex-turn-metadata']).data;
  const threadId = sessionId.safeParse(meta?.threadId).data;
  const turnThreadId = sessionId.safeParse(turn?.thread_id).data;
  if (header === null && !threadId && !turnThreadId) return;
  return {
    hasHeader: header !== null,
    binding: header === null ? undefined : binding.safeParse(header.split('.')).data,
    threadId: turnThreadId ?? threadId,
    conflictingThread: !!(threadId && turnThreadId && threadId !== turnThreadId),
    turnId: threadId === turnThreadId ? z.uuid().safeParse(turn?.turn_id).data : undefined,
    callId: callId.safeParse(meta?.callId).data,
  };
}

export type McpCreationOrigin = NonNullable<ReturnType<typeof mcpCreationOrigin>>;

const unverified = () =>
  mcpError(
    'MAIN_NODE_SOURCE_UNVERIFIED',
    '无法确认发起新建的 Main Node 会话及轮次。请用支持权限透传的 Monitor Client 运行该会话后重试。',
  );
const oldSource = () =>
  mcpError('CLIENT_UPGRADE_REQUIRED', 'Main Node Client 版本需要更新才能确认来源权限。');

export function createMainNodePermissionResolver(
  gateway: Pick<WorkspaceGateway, 'requestJson'>,
  target: MainNodeStore['target'],
) {
  return async (
    origin: McpCreationOrigin,
    destination: { workspaceId: string; requestId: z.infer<typeof requestId> },
    authorize: Parameters<WorkspaceGateway['requestJson']>[1],
    signal: AbortSignal,
  ) => {
    const main = target();
    if (!main) return;
    if ((origin.hasHeader && !origin.binding) || !origin.threadId || origin.conflictingThread)
      return unverified();
    const call = {
      ...destination,
      threadId: origin.threadId,
      turnId: origin.turnId,
      callId: origin.callId,
    };
    const scopeError = () => {
      if (!authorize()) return mcpError('TOKEN_REVOKED', 'MCP token 已换发或撤销。');
      if (target()?.revision !== main.revision)
        return mcpError('CONFLICT', 'Main Node 配置已变更，请重试创建。');
    };
    if (origin.binding && origin.binding[0] !== main.workspaceId && call.turnId && call.callId) {
      const [sourceWorkspace, key] = origin.binding;
      const response = await gateway.requestJson(
        sourceWorkspace,
        authorize,
        'POST',
        mainNodeOriginRoute,
        { ...call, key } satisfies MainNodeOriginRequest,
        signal,
      );
      const error = scopeError();
      if (error) return error;
      if (response.status === 200 && mcpOriginAttestation.safeParse(response.body).success) return;
    }
    const key = origin.binding?.[0] === main.workspaceId ? origin.binding[1] : undefined;
    const response = await gateway.requestJson(
      main.workspaceId,
      authorize,
      'POST',
      mainNodeOriginRoute,
      {
        ...call,
        projectPath: main.projectPath,
        key,
      } satisfies MainNodeOriginRequest,
      signal,
    );
    const error = scopeError();
    if (error) return error;
    if (response.status === 404) {
      // An old Client cannot attest any new call. Its session metadata can identify
      // likely Main Node traffic so an upgrade is requested before dispatch.
      if (key) return oldSource();
      const legacy = await gateway.requestJson(
        main.workspaceId,
        authorize,
        'GET',
        '/api/sessions/' + origin.threadId + '?limit=1',
        undefined,
        signal,
      );
      const error = scopeError();
      if (error) return error;
      if (legacy.status === 404) return;
      if (legacy.status === 200) {
        const session = z.object({ session: z.object({ cwd: z.string() }) }).safeParse(legacy.body);
        if (session.success && session.data.session.cwd !== main.projectPath) return;
      }
      if (legacy.status === 200 || legacy.status === 202) return oldSource();
      return unverified();
    }
    const result = mainNodeOriginResult.safeParse(response.body);
    if (response.status !== 200 || !result.success) return unverified();
    switch (result.data.state) {
      case 'other':
        return;
      case 'unverified':
        return unverified();
      case 'unsupported':
        return mcpError(
          'MAIN_NODE_PERMISSIONS_UNSUPPORTED',
          '当前轮次的沙箱、网络或审批配置无法等价传输。请检查来源的自定义权限和 Codex CLI 版本。',
        );
      case 'verified':
        return {
          source: main.workspaceId + '/' + origin.threadId,
          permissions: result.data.permissions,
        };
    }
  };
}
