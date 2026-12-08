import { z } from 'zod';
import type { SessionStatus } from '../../src/types.js';

export const MAX_MCP_CALLS = 4;
export const MAX_MCP_RESULT_BYTES = 32 * 1024;
export const workspaceId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
export const sessionId = z.uuid();
export const projectId = z.uuid();
export const requestId = z.uuid();
export const prompt = z.string().trim().min(1).max(12000);
export const sessionStatus = z.enum([
  'running',
  'waiting',
  'completed',
  'interrupted',
  'failed',
  'idle',
  'stale',
]) satisfies z.ZodType<SessionStatus>;
export const sessionLimit = z.number().int().min(1).max(50);
export const messageLimit = z.number().int().min(1).max(20);
const position = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const mcpWorkspaceRequest = z.discriminatedUnion('operation', [
  z.strictObject({
    operation: z.literal('listProjects'),
    offset: position.max(100000),
    limit: sessionLimit,
  }),
  z.strictObject({
    operation: z.literal('listSessions'),
    status: sessionStatus.optional(),
    offset: position.max(100000),
    limit: sessionLimit,
  }),
  z.strictObject({ operation: z.literal('getSession'), sessionId }),
  z.strictObject({
    operation: z.literal('readMessages'),
    sessionId,
    before: position.optional(),
    limit: messageLimit,
  }),
  z.strictObject({ operation: z.literal('createSession'), projectId, requestId, prompt }),
  z.strictObject({
    operation: z.literal('appendMessage'),
    sessionId,
    requestId,
    prompt,
    nextTurn: z.boolean(),
  }),
  z.strictObject({ operation: z.literal('getReceipt'), requestId }),
]);

export const projectList = z.strictObject({
  projects: z.array(z.strictObject({ projectId, name: z.string().max(80) })).max(50),
  next: position.nullable(),
});
const sessionSummary = z.strictObject({
  sessionId,
  title: z.string().max(100),
  project: z.string().max(40),
  status: sessionStatus,
  updatedAt: z.number(),
});
export const sessionList = z.strictObject({
  sessions: z.array(sessionSummary).max(50),
  next: position.nullable(),
});
const sessionDetails = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('available'),
    ...sessionSummary.shape,
    latestTurnId: z.string().max(100).optional(),
    turnTiming: z
      .strictObject({ startedAt: z.number(), finishedAt: z.number().nullable() })
      .optional(),
  }),
  z.strictObject({ state: z.literal('syncing'), sessionId }),
]);
export const messagePage = z.strictObject({
  messages: z
    .array(
      z.strictObject({
        id: z.string().max(200),
        role: z.enum(['user', 'assistant']),
        timestamp: z.number(),
        text: z.string(),
        phase: z.string().max(50).optional(),
        truncated: z.boolean(),
      }),
    )
    .max(20),
  next: position.nullable(),
  truncated: z.boolean(),
});
export const receiptDetails = z.strictObject({
  requestId,
  sessionId: sessionId.optional(),
  state: z.enum(['queued', 'pending', 'succeeded', 'failed', 'unknown', 'cancelled']),
  mode: z.enum(['create', 'append', 'start']).optional(),
  acceptedAt: z.number().optional(),
  message: z.string().max(500).optional(),
  error: z.string().max(500).optional(),
});
const mcpWorkspaceResult = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('listProjects'), data: projectList }),
  z.strictObject({ operation: z.literal('listSessions'), data: sessionList }),
  z.strictObject({ operation: z.literal('getSession'), data: sessionDetails }),
  z.strictObject({ operation: z.literal('readMessages'), data: messagePage }),
  z.strictObject({ operation: z.literal('createSession'), data: receiptDetails }),
  z.strictObject({ operation: z.literal('appendMessage'), data: receiptDetails }),
  z.strictObject({ operation: z.literal('getReceipt'), data: receiptDetails }),
  z.strictObject({
    operation: z.literal('error'),
    code: z.enum([
      'NOT_FOUND',
      'WORKSPACE_OFFLINE',
      'CLIENT_UPGRADE_REQUIRED',
      'WORKSPACE_TIMEOUT',
      'BUSY',
      'TOKEN_REVOKED',
      'REQUEST_ID_CONFLICT',
      'OPERATION_FAILED',
    ]),
    message: z.string().max(500),
  }),
]);

export type McpWorkspaceRequest = z.infer<typeof mcpWorkspaceRequest>;
export type McpWorkspaceResult = z.infer<typeof mcpWorkspaceResult>;
export type McpWorkspaceError = Extract<McpWorkspaceResult, { operation: 'error' }>;

export function mcpError(code: McpWorkspaceError['code'], message: string): McpWorkspaceError {
  return { operation: 'error', code, message };
}
