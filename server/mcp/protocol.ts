import { z } from 'zod';
import { MAX_ATTACHMENTS, MAX_UPLOAD_BYTES } from '../../src/attachment-types.js';
import { sessionPermissionModes } from '../../src/approval-types.js';
import { reasoningEfforts, type SessionStatus } from '../../src/types.js';
import { turnIdSchema } from '../turn-waits/protocol.js';

export const MAX_MCP_CALLS = 4;
export const MAX_MCP_RESULT_BYTES = 32 * 1024;
export const workspaceId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
export const sessionId = z.uuid();
export const projectId = z.uuid();
export const requestId = z.uuid();
export const prompt = z.string().trim().max(12000);
export const attachments = z
  .array(z.uuid())
  .max(MAX_ATTACHMENTS)
  .refine((ids) => new Set(ids).size === ids.length)
  .describe('Attachment IDs returned by upload_attachment in this workspace.');
const modelSettings = {
  model: z.string().trim().min(1).max(150).optional(),
  thinking: z.enum(reasoningEfforts).optional(),
  permissionMode: z.enum(sessionPermissionModes).optional(),
  channel: z.enum(['monitor', 'desktop']).optional(),
};
export const createFields = {
  projectId,
  prompt,
  requestId,
  attachments: attachments.optional(),
  asGoal: z.literal(true).optional(),
  ...modelSettings,
};
export const appendFields = {
  sessionId,
  prompt,
  requestId,
  nextTurn: z.boolean().optional(),
  attachments: attachments.optional(),
  ...modelSettings,
};
export const hasMessage = (input: {
  prompt: string;
  attachments?: string[];
  model?: string;
  thinking?: string;
}) => (!!input.prompt || !!input.attachments?.length) && (!input.thinking || !!input.model);
export const uploadFields = {
  requestId,
  name: z.string().min(1).max(500),
  type: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[-+.\w]+\/[-+.\w]+$/)
    .optional(),
  contentBase64: z
    .string()
    .max(4 * Math.ceil(MAX_UPLOAD_BYTES / 3))
    .describe(
      'Standard base64 of the file bytes, up to 20 MiB decoded. Read and encode the file on the calling machine.',
    ),
};
export const attachment = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  size: z.int().nonnegative(),
  type: z.string(),
});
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
export const sessionFilters = {
  status: z.union([sessionStatus, z.literal('all')]).optional(),
  q: z.string().max(200).optional(),
  project: z.string().max(1000).optional(),
  archived: z.enum(['true', 'false', 'all']).optional(),
  subagents: z.boolean().optional(),
  sort: z.enum(['recent', 'running']).optional(),
};
const position = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const mcpWorkspaceRequest = z.discriminatedUnion('operation', [
  z.strictObject({
    operation: z.literal('listProjects'),
    offset: position.max(100000),
    limit: sessionLimit,
  }),
  z.strictObject({
    operation: z.literal('listSessions'),
    ...sessionFilters,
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
  z.strictObject({ operation: z.literal('createSession'), ...createFields }),
  z.strictObject({
    operation: z.literal('appendMessage'),
    ...appendFields,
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
  state: z.literal('syncing').optional(),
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
  turnId: turnIdSchema.optional(),
  state: z.enum(['queued', 'pending', 'succeeded', 'failed', 'unknown', 'cancelled']),
  mode: z.enum(['create', 'append', 'start', 'interrupt', 'compact', 'help', 'goal']).optional(),
  acceptedAt: z.number().optional(),
  queueCheckedAt: z.number().int().nonnegative().optional(),
  goalState: z.enum(['pending', 'saved', 'unknown', 'failed', 'conflict']).optional(),
  goalError: z.string().max(500).optional(),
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
      'MAIN_NODE_SOURCE_UNVERIFIED',
      'MAIN_NODE_PERMISSIONS_UNSUPPORTED',
      'REQUEST_ID_CONFLICT',
      'INVALID_ARGUMENT',
      'FORBIDDEN',
      'CONFLICT',
      'RESULT_TOO_LARGE',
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
