import { z } from 'zod';

export const MAX_WAIT_TARGETS = 16;
export const TURN_WAIT_TIMEOUT_MS = 45_000;
export const deliveryStates = [
  'queued',
  'pending',
  'succeeded',
  'failed',
  'unknown',
  'cancelled',
] as const;
export const turnOutcomes = ['completed', 'failed', 'interrupted'] as const;
export const turnIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,200}$/)
  .refine((id) => !/^legacy-\d+$/.test(id));
export const turnLocationSchema = z.strictObject({
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  turnId: turnIdSchema,
});
export const turnOutcomeSchema = turnLocationSchema.extend({
  status: z.enum(turnOutcomes),
  finishedAt: z.int().nonnegative(),
});
export const turnResultSchema = z.strictObject({
  status: z.enum(['running', ...turnOutcomes]),
  finishedAt: z.int().nonnegative().optional(),
  reply: z
    .string()
    .max(128 * 1024)
    .optional(),
  truncated: z.boolean().optional(),
});
export const turnBlockSchema = turnLocationSchema.extend({
  kind: z.enum(['approval', 'input']),
  id: z.string().min(1).max(200),
});
export const turnDeliverySchema = z.strictObject({
  requestId: z.uuid(),
  sessionId: z.uuid().optional(),
  turnId: turnIdSchema.optional(),
  turnCandidateId: turnIdSchema.optional(),
  state: z.enum(deliveryStates),
});
export const turnWaitTargetSchema = z.strictObject({
  workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  requestId: z.uuid(),
});
export const turnWaitInputSchema = z.strictObject({
  requests: z
    .array(turnWaitTargetSchema)
    .min(1)
    .max(MAX_WAIT_TARGETS)
    .refine(
      (requests) =>
        new Set(requests.map(({ workspaceId, requestId }) => `${workspaceId}:${requestId}`))
          .size === requests.length,
    ),
  mode: z.enum(['any', 'all']).optional(),
  timeoutMs: z.int().min(1).max(TURN_WAIT_TIMEOUT_MS).optional(),
});
export const turnWaitResultSchema = turnWaitTargetSchema.extend({
  sessionId: z.uuid().optional(),
  turnId: turnIdSchema.optional(),
  status: z.enum([
    ...turnOutcomes,
    'running',
    'blocked',
    'cancelled',
    'delivery_failed',
    'pending_delivery',
    'delivery_unconfirmed',
    'offline',
    'workspace_not_found',
  ]),
  deliveryState: z.enum(deliveryStates).optional(),
  finishedAt: z.int().nonnegative().optional(),
  blocker: turnBlockSchema.pick({ id: true, kind: true }).optional(),
});
export const turnWaitOutputSchema = z.strictObject({
  reason: z.enum(['condition_met', 'timed_out']),
  results: z.array(turnWaitResultSchema).max(MAX_WAIT_TARGETS),
});

export type TurnDelivery = z.infer<typeof turnDeliverySchema>;
export type TurnOutcome = z.infer<typeof turnOutcomeSchema>;
export type TurnBlock = z.infer<typeof turnBlockSchema>;
export type TurnWaitTarget = z.infer<typeof turnWaitTargetSchema>;
export type TurnWaitResult = z.infer<typeof turnWaitResultSchema>;
export type TurnWaitInput = z.infer<typeof turnWaitInputSchema>;
export type TurnWaitOutput = z.infer<typeof turnWaitOutputSchema>;

export function isTerminalTurnWait(status: TurnWaitResult['status']) {
  return status === 'completed' || status === 'failed' || status === 'interrupted' ||
    status === 'delivery_failed' || status === 'cancelled' || status === 'workspace_not_found';
}

export type WorkspaceTurn = Pick<TurnOutcome, 'sessionId' | 'turnId'> & { workspaceId: string };
