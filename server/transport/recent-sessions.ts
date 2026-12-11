import { z } from 'zod';
import type { RecentSessionDetail, TimelineEvent } from '../../src/types.js';

export const RECENT_SESSION_INTERVAL_MS = 2000;
export const RECENT_SESSION_TTL_MS = 8000;
export const RECENT_SESSION_WINDOW_MS = 10 * 60_000;
export const RECENT_SESSION_ROWS = 100;
export const RECENT_WORKSPACE_SESSIONS = 8;
export const RECENT_SESSION_BYTES = 48 * 1024;
export const RECENT_WORKSPACE_BYTES = 80 * 1024;

export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const integer = z.number().int().nonnegative();
const timestamp = z.number().min(0).max(8.64e15);
const text = z.string().max(RECENT_SESSION_BYTES);
const inlineData = /\bdata:[^\s,]*,/i;
export const reportableEvent = (event: TimelineEvent) =>
  !inlineData.test(event.text) && !inlineData.test(event.output ?? '');

const image = z.strictObject({
  id: text, name: text, index: integer.optional(), offset: integer.optional(),
  source: z.literal('computer-use').optional(),
});
const timelineEvent: z.ZodType<TimelineEvent> = z.strictObject({
  id: text,
  kind: z.enum(['user', 'assistant', 'tool', 'reasoning', 'system', 'plan']),
  timestamp, lastActivityAt: timestamp.optional(),
  text, name: text.optional(), title: text.optional(), callId: text.optional(),
  output: text.optional(), status: text.optional(), phase: text.optional(), durationMs: z.number().optional(),
  turnId: text.optional(), transient: z.boolean().optional(),
  image: image.optional(), images: z.array(image).optional(),
  files: z.array(z.strictObject({
    id: text, offset: integer, path: text, line: integer.optional(), endLine: integer.optional(),
    visualization: z.strictObject({ length: integer, title: text.optional() }).optional(),
  })).optional(),
  computerUse: z.boolean().optional(),
}).refine(reportableEvent);

export const recentSessionDetail: z.ZodType<RecentSessionDetail> = z.strictObject({
  page: z.strictObject({
    session: z.strictObject({
      id: z.string().regex(/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i),
      title: text, cwd: text, project: text, createdAt: timestamp, updatedAt: timestamp,
      archived: z.literal(false), model: text, tokens: z.number(), preview: text,
      status: z.enum(['running', 'waiting']), statusSource: text,
      parentId: text.optional(), latestTurn: text.optional(), hasPendingApproval: z.literal(true).optional(),
    }),
    reasoningEffort: text.optional(), total: integer, before: integer.nullable(), version: text,
    warnings: z.array(text), hasComputerUse: z.boolean().optional(), hasProcessCleanup: z.boolean().optional(),
    turnTiming: z.strictObject({ startedAt: timestamp, finishedAt: timestamp.nullable() }).optional(),
    reconnect: z.strictObject({ turnId: text, message: text, details: text.optional() }).optional(),
    context: z.strictObject({
      compactionCount: integer.optional(), usedTokens: z.number().nullable(),
      limitTokens: z.number().nullable(), percent: z.number().nullable(), updatedAt: timestamp.nullable(),
    }).optional(),
  }),
  rows: z.array(z.strictObject({ ordinal: integer, timestamp, event: timelineEvent.optional() }))
    .min(1).max(RECENT_SESSION_ROWS),
  live: z.array(timelineEvent).max(RECENT_SESSION_ROWS),
}).refine(({ page, rows }) =>
  (page.before === null || page.before === rows[0].ordinal) &&
  rows.every((row, index) => !index || row.ordinal > rows[index - 1].ordinal),
).refine((value) => {
  const json = JSON.stringify(value);
  return Buffer.byteLength(json) <= RECENT_SESSION_BYTES && !inlineData.test(json);
});

export const recentSessionReport = z.strictObject({
  type: z.literal('recent-sessions'),
  sampledAfterMs: integer,
  sessions: z.array(recentSessionDetail).max(RECENT_WORKSPACE_SESSIONS),
}).refine(({ sessions }) =>
  new Set(sessions.map(({ page }) => page.session.id)).size === sessions.length &&
  jsonBytes(sessions) <= RECENT_WORKSPACE_BYTES,
);
