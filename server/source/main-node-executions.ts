import { stat } from 'node:fs/promises';
import { z } from 'zod';
import {
  MAIN_NODE_EXECUTION_PAGE_SIZE,
  type MainNodeExecutionCount,
  type MainNodeExecutionLink,
} from '../../src/control-types.js';
import { createKeyedExecutor } from '../keyed-executor.js';
import { latestActivityTimestamp } from '../normalize.js';
import type { RolloutStore } from './rollouts.js';
import { completeRolloutLines } from './rollout-lines.js';
import type { InternalSession } from './session.js';
import { rolloutUserMessageTime } from './user-message-time.js';

const MAX_REQUESTS_PER_SESSION = 4096;
const MAX_SESSIONS = 12;
const MAX_COUNT_SNAPSHOTS = 1024;
const MAX_CACHED_TARGETS_PER_SESSION = 128;
const MAX_DELIVERY_RECORD_BYTES = 1024 * 1024;
const MAX_ROLLOUT_RECORD_BYTES = 8_000_000;
const workspaceId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const requestAddress = z.object({ workspaceId, requestId: z.uuid() });
const receipt = requestAddress.extend({
  state: z.enum(['succeeded', 'queued', 'pending', 'unknown']),
  sessionId: z.uuid().optional(),
  mode: z.enum(['create', 'append', 'start']).optional(),
  acceptedAt: z.number().int().min(0).max(8.64e15).optional(),
});
const createTool = 'codex_monitor_create_session';
const appendTool = 'codex_monitor_append_message';
const receiptTool = 'codex_monitor_get_request_receipt';
const event = z.object({
  type: z.literal('event_msg'),
  timestamp: z.string().optional(),
  payload: z.object({
    type: z.literal('item_completed'),
    thread_id: z.uuid(),
    turn_id: z.string().min(1).max(150),
    item: z.object({
      type: z.literal('McpToolCall'),
      server: z.literal('codex-monitor'),
      tool: z.enum([createTool, appendTool, receiptTool]),
      status: z.literal('completed'),
      arguments: requestAddress.extend({
        projectId: z.uuid().optional(),
        sessionId: z.uuid().optional(),
      }),
      result: z.object({ isError: z.literal(false).optional(), structuredContent: receipt }),
    }),
  }),
});
type Attempt = {
  originTurnId: string;
  observedAt?: number;
  kind: 'create' | 'append';
  projectId?: string;
  sessionId?: string;
  delivery?: Omit<MainNodeExecutionLink, 'dispatchCount'>;
};
type RolloutVersion = {
  file: string;
  identity: string;
  size: number;
  mtime: number;
};
type Snapshot = RolloutVersion & {
  offset: number;
  attempts: Map<string, Attempt>;
  limited: boolean;
  lastUserMessageAt?: number;
  latestTurn?: { turnId: string; startedAt: number };
};
type ExecutionTargets = [workspaceId: string, sessionId: string][];
type RequestAddress = [workspaceId: string, requestId: string];
type UnresolvedAttempt = Pick<Attempt, 'originTurnId' | 'observedAt'> & { request: RequestAddress };
type ExecutionSummary = {
  count: MainNodeExecutionCount;
  targets?: ExecutionTargets;
  unresolved?: UnresolvedAttempt[];
  lastUserMessageAt?: number;
  latestTurn?: Snapshot['latestTurn'];
};
const turnStart = z.object({
  type: z.literal('event_msg'),
  timestamp: z.string(),
  payload: z.object({
    type: z.enum(['task_started', 'turn_started']), thread_id: z.uuid().optional(),
    turn_id: z.string().min(1).max(200),
  }),
});

function collect(snapshot: Snapshot, threadId: string, line: string, withinDeliveryLimit: boolean) {
  const delivery = withinDeliveryLimit && line.includes('"item_completed"') && line.includes('"McpToolCall"');
  const userMessage = line.includes('"user"') || /"user_?message"/iu.test(line);
  const started = line.includes('"task_started"') || line.includes('"turn_started"');
  if (!delivery && !userMessage && !started) return;
  let record: unknown;
  try {
    record = JSON.parse(line);
    if (userMessage) {
      const at = rolloutUserMessageTime(record, threadId);
      if (at && at > (snapshot.lastUserMessageAt ?? 0)) snapshot.lastUserMessageAt = at;
    }
  } catch {
    return;
  }
  if (started) {
    const turn = turnStart.safeParse(record);
    if (turn.success && (turn.data.payload.thread_id ?? threadId) === threadId) {
      const at = latestActivityTimestamp(Date.parse(turn.data.timestamp));
      if (at && at > (snapshot.latestTurn?.startedAt ?? 0))
        snapshot.latestTurn = { turnId: turn.data.payload.turn_id, startedAt: at };
    }
  }
  if (!delivery) return;
  const parsed = event.safeParse(record);
  if (!parsed.success || parsed.data.payload.thread_id !== threadId) return;
  const { item, turn_id: originTurnId } = parsed.data.payload;
  const input = item.arguments;
  const result = item.result.structuredContent;
  if (input.workspaceId !== result.workspaceId || input.requestId !== result.requestId) return;
  const observedAt = latestActivityTimestamp(Date.parse(parsed.data.timestamp ?? ''));

  const key = `${input.workspaceId}:${input.requestId}`;
  let attempt = snapshot.attempts.get(key);
  if (attempt?.delivery) return;
  if (item.tool === receiptTool) {
    // A receipt lookup alone does not identify the session that issued the write.
    if (!attempt || result.state !== 'succeeded') return;
  } else {
    const kind = item.tool === createTool ? 'create' : 'append';
    if (kind === 'create' ? !input.projectId : !input.sessionId) return;
    if (
      attempt &&
      (attempt.kind !== kind ||
        (kind === 'create'
          ? attempt.projectId !== input.projectId
          : attempt.sessionId !== input.sessionId))
    )
      return;
    attempt ??= { kind, originTurnId, projectId: input.projectId, sessionId: input.sessionId, observedAt };
  }
  if (result.mode && (result.mode === 'create') !== (attempt.kind === 'create')) return;
  if (attempt.sessionId && result.sessionId && attempt.sessionId !== result.sessionId) return;
  if (result.state === 'succeeded' && !result.sessionId) return;

  if (!snapshot.attempts.has(key) && snapshot.attempts.size >= MAX_REQUESTS_PER_SESSION) {
    snapshot.attempts.delete(snapshot.attempts.keys().next().value!);
    snapshot.limited = true;
  }
  snapshot.attempts.set(key, attempt);
  attempt.sessionId ??= result.sessionId;
  if (result.state === 'succeeded' && result.sessionId) {
    attempt.delivery = {
      workspaceId: input.workspaceId,
      sessionId: result.sessionId,
      originTurnId: attempt.originTurnId,
      dispatchedAt: result.acceptedAt ?? observedAt ?? 0,
    };
  }
}

function groupDeliveries(attempts: Map<string, Attempt>, includeDispatches = false) {
  const links = new Map<string, MainNodeExecutionLink>();
  for (const [request, { delivery }] of attempts) {
    if (!delivery) continue;
    const key = `${delivery.workspaceId}:${delivery.sessionId}`;
    const previous = links.get(key);
    const latest =
      !previous || delivery.dispatchedAt >= previous.dispatchedAt ? delivery : previous;
    const dispatches = includeDispatches ? (previous?.dispatches ?? []) : undefined;
    dispatches?.push({
      requestId: request.slice(request.indexOf(':') + 1),
      originTurnId: delivery.originTurnId,
      dispatchedAt: delivery.dispatchedAt,
    });
    links.set(key, {
      ...latest,
      dispatchCount: (previous?.dispatchCount ?? 0) + 1,
      ...(dispatches && { dispatches }),
    });
  }
  return [...links.values()];
}

/** Cache validated delivery IDs and the last user message timestamp from each source rollout. */
export class MainNodeExecutionReader {
  private cache = new Map<string, Snapshot>();
  private summaries = new Map<string, { version: RolloutVersion; summary: ExecutionSummary }>();
  private readInOrder = createKeyedExecutor();
  constructor(private rollouts: Pick<RolloutStore, 'safeFile'>) {}

  private async version(session: InternalSession): Promise<RolloutVersion | null> {
    const file = this.rollouts.safeFile(session.file);
    if (!file) return null;
    const info = await stat(file);
    if (!info.isFile()) return null;
    return {
      file,
      identity: `${info.dev}:${info.ino}:${info.birthtimeMs}`,
      size: info.size,
      mtime: info.mtimeMs,
    };
  }

  read(session: InternalSession, offset: number, includeDispatches = false) {
    return this.readInOrder(session.id, async () => {
      const version = await this.version(session);
      if (!version) return null;
      const { snapshot, links: grouped, count } = await this.readSnapshot(session.id, version);
      const links = includeDispatches ? groupDeliveries(snapshot.attempts, true) : grouped;
      links.sort((a, b) => b.dispatchedAt - a.dispatchedAt);
      return {
        links: links.slice(offset, offset + MAIN_NODE_EXECUTION_PAGE_SIZE),
        hasMore: offset + MAIN_NODE_EXECUTION_PAGE_SIZE < links.length,
        limited: count.limited,
      };
    });
  }

  summary(session: InternalSession, signal: AbortSignal, includeTargets: boolean, includeUnresolved: boolean) {
    return this.readInOrder(session.id, async () => {
      signal.throwIfAborted();
      const version = await this.version(session);
      if (!version) return null;
      const cached = this.summaries.get(session.id);
      if (
        cached?.version.file === version.file &&
        cached.version.identity === version.identity &&
        cached.version.size === version.size &&
        cached.version.mtime === version.mtime &&
        (!includeTargets || cached.summary.targets) &&
        (!includeUnresolved || cached.summary.unresolved)
      ) {
        this.summaries.delete(session.id);
        this.summaries.set(session.id, cached);
        return cached.summary;
      }
      const { snapshot, count, links, unresolved } = await this.readSnapshot(session.id, version, signal);
      return {
        count,
        targets: includeTargets ? executionTargets(links) : undefined,
        unresolved: includeUnresolved ? unresolved : undefined,
        lastUserMessageAt: snapshot.lastUserMessageAt,
        latestTurn: snapshot.latestTurn,
      };
    });
  }

  private async readSnapshot(id: string, version: RolloutVersion, signal?: AbortSignal) {
    const { file, identity, size, mtime } = version;
    let snapshot = this.cache.get(id);
    if (
      !snapshot ||
      snapshot.file !== file ||
      snapshot.identity !== identity ||
      size < snapshot.size ||
      (size === snapshot.size && mtime !== snapshot.mtime)
    ) {
      snapshot = {
        file,
        identity,
        size: 0,
        mtime: 0,
        offset: 0,
        attempts: new Map(),
        limited: false,
      };
    }
    if (size !== snapshot.size || mtime !== snapshot.mtime) {
      try {
        for await (const row of completeRolloutLines(
          file,
          snapshot.offset,
          size,
          MAX_ROLLOUT_RECORD_BYTES,
          signal,
        )) {
          const withinDeliveryLimit = row.bytes <= MAX_DELIVERY_RECORD_BYTES;
          if (!withinDeliveryLimit) snapshot.limited = true;
          collect(snapshot, id, row.line, withinDeliveryLimit);
          snapshot.offset = row.next;
        }
      } catch (error) {
        // Discard a partly updated snapshot so the next read uses a coherent file version.
        this.cache.delete(id);
        throw error;
      }
      snapshot.size = size;
      snapshot.mtime = mtime;
    }
    this.cache.delete(id);
    if (this.cache.size >= MAX_SESSIONS) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(id, snapshot);
    const links = groupDeliveries(snapshot.attempts);
    const unresolved: UnresolvedAttempt[] = [];
    for (const [request, attempt] of snapshot.attempts) {
      if (!attempt.delivery) {
        const split = request.indexOf(':');
        unresolved.push({
          request: [request.slice(0, split), request.slice(split + 1)],
          originTurnId: attempt.originTurnId, observedAt: attempt.observedAt,
        });
      }
    }
    const count = { count: links.length, limited: snapshot.limited || snapshot.offset < size };
    const targets = links.length <= MAX_CACHED_TARGETS_PER_SESSION ? executionTargets(links) : undefined;
    this.summaries.delete(id);
    if (this.summaries.size >= MAX_COUNT_SNAPSHOTS)
      this.summaries.delete(this.summaries.keys().next().value!);
    this.summaries.set(id, {
      version,
      summary: {
        count,
        targets,
        unresolved: unresolved.length <= MAX_CACHED_TARGETS_PER_SESSION ? unresolved : undefined,
        lastUserMessageAt: snapshot.lastUserMessageAt,
        latestTurn: snapshot.latestTurn,
      },
    });
    return { snapshot, links, count, unresolved };
  }
}

function executionTargets(links: MainNodeExecutionLink[]): ExecutionTargets {
  return links.map(({ workspaceId, sessionId }) => [workspaceId, sessionId]);
}
