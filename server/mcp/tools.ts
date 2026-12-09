import { createHmac, timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { OperationError } from '../http/operation.js';
import { createKeyedExecutor } from '../keyed-executor.js';
import {
  turnIdSchema, turnResultSchema, turnWaitInputSchema, turnWaitOutputSchema,
} from '../turn-waits/protocol.js';
import type { TurnWaits } from '../turn-waits/service.js';
import { mcpCallOrigin, type McpCallOrigin } from './main-node-origin.js';
import { registerManagedWaitTools } from './managed-wait-tools.js';
import type { ManagedTurnWaits } from '../turn-waits/managed.js';
import { workspaceName, type WorkspaceGateway } from '../workspaces/gateway.js';
import type { McpCredentials } from './credentials.js';
import { readOnly, toolError, toolResult, write } from './results.js';
import { registerWorkspaceTools } from './workspace-tools.js';
import { errorFrom, type createMcpWorkspace } from './workspace.js';
import {
  appendFields,
  attachment,
  createFields,
  hasMessage,
  messageLimit,
  messagePage,
  projectList,
  receiptDetails,
  requestId,
  sessionId,
  sessionLimit,
  sessionList,
  sessionFilters,
  uploadFields,
  workspaceId,
  type McpWorkspaceRequest,
} from './protocol.js';

const cursorSchema = z.string().max(61);
const nextCursor = cursorSchema.nullable();

export function createMonitorMcpTools(
  workspace: ReturnType<typeof createMcpWorkspace>,
  gateway: Pick<WorkspaceGateway, 'renameWorkspace'>,
  credentials: Pick<McpCredentials, 'identity'>,
  credentialId: string,
  signal: AbortSignal,
  turnWaits: TurnWaits,
  managedWaits: ManagedTurnWaits,
  originHeader: string | null = null,
) {
  const server = new McpServer({ name: 'codex-monitor', version: '1.0.0' });
  const signCursor = (scope: string, position: number) =>
    position +
    '.' +
    createHmac('sha256', credentialId)
      .update(scope + ':' + position)
      .digest('base64url');
  function readCursor(scope: string, cursor: string) {
    const value = /^(\d{1,16})\.[A-Za-z0-9_-]{43}$/.exec(cursor);
    if (!value) return;
    const position = Number(value[1]);
    if (!Number.isSafeInteger(position)) return;
    const expected = Buffer.from(signCursor(scope, position));
    const actual = Buffer.from(cursor);
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) return position;
  }

  async function invoke(
    id: string, request: McpWorkspaceRequest, cursorScope = '', origin?: McpCallOrigin,
  ) {
    const result = await workspace.call(id, credentialId, request, signal, origin);
    if (result.operation === 'error') return toolError(result.code, result.message);
    if ('next' in result.data) {
      const { next, ...data } = result.data;
      return toolResult({
        workspaceId: id,
        ...data,
        nextCursor: next === null ? null : signCursor(cursorScope, next),
      });
    }
    return toolResult({ workspaceId: id, ...result.data });
  }

  const invalidCursor = () =>
    toolError('INVALID_CURSOR', '请使用本次查询返回的游标，或从第一页重新读取。');
  server.registerTool(
    'codex_monitor_list_workspaces',
    {
      description:
        'List the registered Codex Monitor workspaces and whether each Client supports MCP.',
      inputSchema: z.strictObject({}),
      outputSchema: z.strictObject({
        workspaces: z.array(
          z.strictObject({
            workspaceId,
            name: z.string(),
            online: z.boolean(),
            mcpTools: z.boolean(),
          }),
        ),
      }),
      annotations: readOnly,
    },
    () => toolResult({ workspaces: workspace.list() }),
  );
  server.registerTool(
    'codex_monitor_rename_workspace',
    {
      description: 'Rename an existing workspace registration.',
      inputSchema: z.strictObject({ workspaceId, name: workspaceName }),
      outputSchema: z.strictObject({ data: z.unknown() }),
      annotations: write,
    },
    ({ workspaceId, name }) => {
      signal.throwIfAborted();
      const identity = credentials.identity(credentialId);
      if (!identity) return toolError('TOKEN_REVOKED', 'MCP token 已换发或撤销。');
      if (identity.user.role !== 'admin') return toolError('FORBIDDEN', '此操作需要管理员权限');
      try {
        return toolResult({ data: gateway.renameWorkspace(workspaceId, name) });
      } catch (error) {
        if (!(error instanceof OperationError)) throw error;
        const failure = errorFrom({ status: error.status, body: { error: error.message } });
        return toolError(failure.code, failure.message);
      }
    },
  );

  server.registerTool(
    'codex_monitor_list_projects',
    {
      description: 'List projects available for creating a Codex session in a workspace.',
      inputSchema: z.strictObject({
        workspaceId,
        cursor: cursorSchema.optional(),
        limit: sessionLimit.optional(),
      }),
      outputSchema: z.strictObject({
        workspaceId,
        projects: projectList.shape.projects,
        nextCursor,
      }),
      annotations: readOnly,
    },
    ({ workspaceId, cursor, limit = 20 }) => {
      const scope = JSON.stringify(['projects', workspaceId]);
      const offset = cursor === undefined ? 0 : readCursor(scope, cursor);
      if (offset === undefined) return invalidCursor();
      return invoke(workspaceId, { operation: 'listProjects', offset, limit }, scope);
    },
  );

  server.registerTool(
    'codex_monitor_list_sessions',
    {
      description: 'List active and past primary sessions by most recent update in one workspace.',
      inputSchema: z.strictObject({
        workspaceId,
        ...sessionFilters,
        cursor: cursorSchema.optional(),
        limit: sessionLimit.optional(),
      }),
      outputSchema: z.strictObject({
        workspaceId,
        sessions: sessionList.shape.sessions,
        nextCursor,
      }),
      annotations: readOnly,
    },
    ({ workspaceId, status, cursor, limit = 20, ...filters }) => {
      const scope = JSON.stringify([
        'sessions',
        workspaceId,
        status,
        ...(Object.keys(filters).length ? [filters] : []),
      ]);
      const offset = cursor === undefined ? 0 : readCursor(scope, cursor);
      if (offset === undefined) return invalidCursor();
      return invoke(
        workspaceId,
        { operation: 'listSessions', status, offset, limit, ...filters },
        scope,
      );
    },
  );

  server.registerTool(
    'codex_monitor_get_session',
    {
      description:
        'Get a session status, title and most recent turn information. A newly created session may still be syncing.',
      inputSchema: z.strictObject({ workspaceId, sessionId }),
      outputSchema: sessionList.shape.sessions.element.partial().extend({
        workspaceId,
        sessionId,
        state: z.enum(['available', 'syncing']),
        latestTurnId: z.string().optional(),
        turnTiming: z
          .strictObject({ startedAt: z.number(), finishedAt: z.number().nullable() })
          .optional(),
      }),
      annotations: readOnly,
    },
    ({ workspaceId, sessionId }) => invoke(workspaceId, { operation: 'getSession', sessionId }),
  );

  server.registerTool(
    'codex_monitor_read_session_messages',
    {
      description:
        'Read recent user and assistant text. Use nextCursor for older history. A page can have a cursor and no text messages when that part of the timeline contains only other events.',
      inputSchema: z.strictObject({
        workspaceId,
        sessionId,
        cursor: cursorSchema.optional(),
        limit: messageLimit.optional(),
      }),
      outputSchema: messagePage.omit({ next: true }).extend({ workspaceId, nextCursor }),
      annotations: readOnly,
    },
    ({ workspaceId, sessionId, cursor, limit = 10 }) => {
      const scope = JSON.stringify(['messages', workspaceId, sessionId]);
      const before = cursor === undefined ? undefined : readCursor(scope, cursor);
      if (cursor !== undefined && before === undefined) return invalidCursor();
      return invoke(workspaceId, { operation: 'readMessages', sessionId, before, limit }, scope);
    },
  );

  const receiptOutput = receiptDetails.extend({ workspaceId });
  server.registerTool(
    'codex_monitor_upload_attachment',
    {
      description:
        'Upload a file from the calling machine into a workspace. Use its attachment.id when creating or appending a message. Reuse the same UUID requestId, name, type and bytes after a connection failure.',
      inputSchema: z.strictObject({ workspaceId, ...uploadFields }),
      outputSchema: z.strictObject({ workspaceId, attachment }),
      annotations: { ...write, destructiveHint: false },
    },
    async ({ workspaceId, ...input }) => {
      const result = await workspace.upload(workspaceId, credentialId, input, signal);
      return 'operation' in result
        ? toolError(result.code, result.message)
        : toolResult({ workspaceId, ...result });
    },
  );
  server.registerTool(
    'codex_monitor_create_session',
    {
      description:
        'Create a Codex session in a listed project and submit its first message with optional uploaded attachments. Use an empty prompt for an attachment-only message. Main Node sessions inherit the verified calling turn’s effective permissions. Reuse the same UUID requestId and arguments for retries.',
      inputSchema: z.strictObject({ workspaceId, ...createFields }).refine(hasMessage),
      outputSchema: receiptOutput,
      annotations: write,
    },
    ({ workspaceId, attachments, ...input }, ctx) =>
      invoke(workspaceId, {
        operation: 'createSession',
        ...input,
        ...(attachments?.length && { attachments }),
      }, '', mcpCallOrigin(originHeader, ctx.mcpReq._meta)),
  );

  server.registerTool(
    'codex_monitor_append_message',
    {
      description:
        'Send literal text and optional uploaded attachments to an existing Codex session. Set nextTurn to wait for the active turn to finish. Use an empty prompt for an attachment-only message. Reuse the same UUID requestId and arguments for retries.',
      inputSchema: z.strictObject({ workspaceId, ...appendFields }).refine(hasMessage),
      outputSchema: receiptOutput,
      annotations: write,
    },
    ({ workspaceId, nextTurn = false, attachments, ...input }, ctx) =>
      invoke(workspaceId, {
        operation: 'appendMessage',
        nextTurn,
        ...input,
        ...(attachments?.length && { attachments }),
      }, '', mcpCallOrigin(originHeader, ctx.mcpReq._meta)),
  );

  server.registerTool(
    'codex_monitor_get_request_receipt',
    {
      description:
        'Get the delivery receipt for a create or append request. If delivery was uncertain, check the original requestId and any returned sessionId.',
      inputSchema: z.strictObject({ workspaceId, requestId }),
      outputSchema: receiptOutput,
      annotations: readOnly,
    },
    ({ workspaceId, requestId }) => invoke(workspaceId, { operation: 'getReceipt', requestId }),
  );
  server.registerTool(
    'codex_monitor_wait_for_turns',
    {
      description:
        'Wait on Server for create/append requests across workspaces. Pass their workspaceId and requestId. Default all and 45000 ms. An exact turn awaiting approval or input immediately returns the full batch in either mode, including running items. Otherwise wait until all or any items are ready, according to mode. Use read_turn with the exact returned turnId.',
      inputSchema: turnWaitInputSchema,
      outputSchema: turnWaitOutputSchema,
      annotations: readOnly,
    },
    async (input) => {
      const recoverInWorkspace = createKeyedExecutor();
      const wait = turnWaits.wait(input, signal, (initial, active) =>
        recoverInWorkspace(initial.workspaceId, async () => {
          if (active.aborted) return;
          const { workspaceId, requestId } = initial;
          const target = { workspaceId, requestId };
          let receipt = turnWaits.snapshot(target);
          if (!receipt.turnId && !turnWaits.getCandidate(target)) {
            await workspace.call(workspaceId, credentialId, { operation: 'getReceipt', requestId }, active);
            if (active.aborted) return;
            receipt = turnWaits.snapshot(target);
          }
          if (receipt.status !== 'running' && receipt.status !== 'pending_delivery') return;
          const { sessionId } = receipt;
          const turnId = receipt.turnId ?? turnWaits.getCandidate(target);
          if (!sessionId || !turnId) return;
          const result = await workspace.readTurn(workspaceId, credentialId, sessionId, turnId, active, false);
          if (active.aborted || 'operation' in result || result.state !== 'available') return;
          turnWaits.recordDelivery(workspaceId, { requestId, sessionId, turnId, state: 'succeeded' });
          if (result.status !== 'running' && result.finishedAt !== undefined)
            turnWaits.recordOutcome(workspaceId, { sessionId, turnId, status: result.status, finishedAt: result.finishedAt });
          turnWaits.publish(workspaceId);
        }),
      );
      if (!wait) return toolError('BUSY', '同时等待的 MCP 调用过多，请稍后重试。');
      const result = await wait;
      if (!credentials.identity(credentialId)) return toolError('TOKEN_REVOKED', 'MCP token 已换发或撤销。');
      return toolResult(result);
    },
  );
  server.registerTool(
    'codex_monitor_read_turn',
    {
      description:
        'Read the status and final assistant reply for one exact turn. Use the workspaceId, sessionId and turnId returned by wait_for_turns. A syncing result means the turn is not yet readable.',
      inputSchema: z.strictObject({ workspaceId, sessionId, turnId: turnIdSchema }),
      outputSchema: turnResultSchema.partial().extend({
        workspaceId, sessionId, turnId: turnIdSchema, state: z.enum(['available', 'syncing']),
      }),
      annotations: readOnly,
    },
    async (target) => {
      const result = await workspace.readTurn(
        target.workspaceId, credentialId, target.sessionId, target.turnId, signal,
      );
      return 'operation' in result ? toolError(result.code, result.message) : toolResult({ ...target, ...result });
    },
  );
  registerManagedWaitTools(server, workspace, managedWaits, () => credentials.identity(credentialId), signal, originHeader);
  registerWorkspaceTools(server, workspace, credentialId, signal);
  return server;
}
