import { createHmac, timingSafeEqual } from 'node:crypto';
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { createMcpWorkspace } from './workspace.js';
import {
  messageLimit,
  messagePage,
  projectId,
  projectList,
  prompt,
  receiptDetails,
  requestId,
  sessionId,
  sessionLimit,
  sessionList,
  sessionStatus,
  workspaceId,
  type McpWorkspaceRequest,
} from './protocol.js';

const cursorSchema = z.string().max(61);
const nextCursor = cursorSchema.nullable();
const readOnly = { readOnlyHint: true };
const write = { readOnlyHint: false, idempotentHint: true };

function toolResult(data: object): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data as Record<string, unknown>,
  };
}

function toolError(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] };
}

export function createMonitorMcpTools(
  workspace: ReturnType<typeof createMcpWorkspace>,
  credentialId: string,
  signal: AbortSignal,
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

  async function invoke(id: string, request: McpWorkspaceRequest, cursorScope = '') {
    const result = await workspace.call(id, credentialId, request, signal);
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
        status: sessionStatus.optional(),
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
    ({ workspaceId, status, cursor, limit = 20 }) => {
      const scope = JSON.stringify(['sessions', workspaceId, status]);
      const offset = cursor === undefined ? 0 : readCursor(scope, cursor);
      if (offset === undefined) return invalidCursor();
      return invoke(workspaceId, { operation: 'listSessions', status, offset, limit }, scope);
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
    'codex_monitor_create_session',
    {
      description:
        'Create a Codex session in a listed project and submit its first text message. Generate a UUID requestId once and reuse it for retries and receipt lookup.',
      inputSchema: z.strictObject({ workspaceId, projectId, prompt, requestId }),
      outputSchema: receiptOutput,
      annotations: write,
    },
    ({ workspaceId, ...input }) => invoke(workspaceId, { operation: 'createSession', ...input }),
  );

  server.registerTool(
    'codex_monitor_append_message',
    {
      description:
        'Send a text message to an existing Codex session. Set nextTurn to wait for the active turn to finish. Generate a UUID requestId once and reuse it for retries and receipt lookup.',
      inputSchema: z.strictObject({
        workspaceId,
        sessionId,
        prompt,
        requestId,
        nextTurn: z.boolean().optional(),
      }),
      outputSchema: receiptOutput,
      annotations: write,
    },
    ({ workspaceId, nextTurn = false, ...input }) =>
      invoke(workspaceId, { operation: 'appendMessage', nextTurn, ...input }),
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
  return server;
}
