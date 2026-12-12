import { createHash } from 'node:crypto';
import { z } from 'zod';
import { turnWaitInputSchema, turnWaitResultSchema } from './protocol.js';

export const registerTurnWaitTool = 'codex_monitor_register_turn_wait';
export const managedWaitInput = z.strictObject({
  batchId: z.uuid(),
  requests: turnWaitInputSchema.shape.requests,
  condition: z.literal('all').default('all'),
});
export type ManagedWaitInput = z.infer<typeof managedWaitInput>;

export function managedWaitFingerprint({ requests, condition }: ManagedWaitInput) {
  const keys = requests
    .map(({ workspaceId, requestId }) => [workspaceId, requestId].join(':'))
    .sort();
  return createHash('sha256')
    .update(JSON.stringify([condition, keys]))
    .digest('hex');
}

export const resumeReason = z.enum(['blocked', 'all_terminal']);
export const resumeState = z.enum([
  'pending',
  'checking',
  'queued',
  'sent',
  'failed',
  'unknown',
  'superseded',
]);
export const managedWaitStatus = z.strictObject({
  batchId: z.uuid(),
  condition: z.literal('all'),
  state: z.enum(['waiting', 'ready', 'cancelled']),
  error: z.enum(['main_node_changed', 'credential_revoked', 'not_execution_owner', 'user_stopped']).optional(),
  origin: z.strictObject({ workspaceId: z.string(), sessionId: z.uuid(), turnId: z.uuid() }),
  results: z.array(turnWaitResultSchema),
  resumes: z.array(
    z.strictObject({
      requestId: z.uuid(),
      reason: resumeReason,
      state: resumeState,
      error: z.string().optional(),
    }),
  ),
});
export type ManagedWaitStatus = z.infer<typeof managedWaitStatus>;

export const mainNodeResumeRoute = '/api/control/main-node-resume';
export const mainNodeResumeInput = z.strictObject({
  sessionId: z.uuid(),
  requestId: z.uuid(),
  projectPath: z.string().min(1).max(1000),
  prompt: z.string().min(1).max(12000),
  nextTurn: z.literal(true),
});
export type MainNodeResumeInput = z.infer<typeof mainNodeResumeInput>;
