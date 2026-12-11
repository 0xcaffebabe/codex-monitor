import type { Express } from 'express';
import { z } from 'zod';
import type { MainNodeExecutionBinding, MainNodeExecutionTurn } from '../../src/control-types.js';
import type { TimelineActivitySummary } from '../../src/types.js';
import type { CodexSource } from '../source.js';
import { turnLocationSchema, type TurnWaitResult, type WorkspaceTurn } from '../turn-waits/protocol.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import { OperationError, sendOperation } from './operation.js';

export type ExecutionGateway = Pick<WorkspaceGateway, 'list' | 'requestJson'>;
export type Grant = Parameters<ExecutionGateway['requestJson']>[1];
export type ExecutionAddress = [workspaceId: string, sessionId: string];
export type OverviewDispatch = {
  parentId: string;
  originSessionId?: string;
  originTurnId: string;
  dispatchTimeUpperBound?: number;
  retryOf?: string;
  managing?: boolean;
  owner?: WorkspaceTurn;
  result: TurnWaitResult;
};

export const executionKey = ([workspaceId, id]: ExecutionAddress) => `${workspaceId}:${id}`;
export const turnKey = ({ workspaceId, sessionId, turnId }: WorkspaceTurn) => `${workspaceId}:${sessionId}:${turnId}`;
export const confirmed = (result: TurnWaitResult) => result.deliveryState === 'succeeded' && !!result.sessionId;
export const rejected = (result: TurnWaitResult) => result.status === 'delivery_failed' || result.status === 'cancelled';

export function executionTurn({ result }: OverviewDispatch): WorkspaceTurn | undefined {
  const { workspaceId, sessionId, turnId } = result;
  if (confirmed(result) && sessionId && turnId) return { workspaceId, sessionId, turnId };
}

type ExecutionDispatches = { latest: OverviewDispatch; confirmedTurn?: OverviewDispatch };

export function confirmedExecutionTurn(dispatches: ExecutionDispatches | undefined) {
  const dispatch = dispatches?.confirmedTurn;
  return dispatch && executionTurn(dispatch);
}

function executionActivity(dispatch: OverviewDispatch, turn: WorkspaceTurn, turns: Map<string, MainNodeExecutionTurn>) {
  const { status, finishedAt } = dispatch.result;
  const observation = turns.get(turnKey(turn));
  const terminal = status === 'completed' || status === 'failed' || status === 'interrupted';
  return terminal ? { ...observation, status, updatedAt: finishedAt ?? observation?.updatedAt } : observation;
}

export function executionBinding(dispatches: ExecutionDispatches | undefined, turns: Map<string, MainNodeExecutionTurn>): MainNodeExecutionBinding {
  if (!dispatches) return { state: 'historical' };
  const { latest, confirmedTurn } = dispatches;
  const turn = confirmedExecutionTurn(dispatches);
  const activity = turn && confirmedTurn ? executionActivity(confirmedTurn, turn, turns) : undefined;
  if (turn && latest === confirmedTurn)
    return { state: 'turn', turnId: turn.turnId, managing: latest.managing !== false, activity };
  const { status, deliveryState } = latest.result;
  const syncing = status === 'pending_delivery' || deliveryState !== 'succeeded';
  return {
    state: syncing ? 'syncing' : 'historical',
    delivery: deliveryState === 'succeeded' ? 'turn-unconfirmed' : deliveryState === 'queued' ? 'queued' : 'unconfirmed',
    ...(turn && { previousTurn: { turnId: turn.turnId, activity } }),
  };
}

export function groupExecutionDispatches(dispatches: OverviewDispatch[]) {
  const parents = new Map<string, Map<string, ExecutionDispatches>>();
  for (const dispatch of dispatches) {
    const { parentId, result } = dispatch;
    if (!result.sessionId || rejected(result)) continue;
    const children = parents.get(parentId) ?? new Map<string, ExecutionDispatches>();
    const key = executionKey([result.workspaceId, result.sessionId]);
    const confirmedTurn = executionTurn(dispatch) ? dispatch : children.get(key)?.confirmedTurn;
    children.set(key, { latest: dispatch, confirmedTurn });
    parents.set(parentId, children);
  }
  return parents;
}

const batchSize = 30;
const route = '/api/sessions/main-node/execution-turns';
const addressQuery = z.string().max(batchSize * 305).transform((text) => text.split(',').map((address) => {
  const [sessionId, turnId] = address.split(':');
  return { sessionId, turnId };
})).pipe(z.array(turnLocationSchema).min(1).max(batchSize));
const querySchema = z.strictObject({
  turns: addressQuery, progress: z.literal('1').optional(), includeProcessTime: z.literal('1').optional(),
});
const positiveTime = z.number().positive().max(8.64e15);
const timeRange = z.strictObject({ startAt: positiveTime, endAt: positiveTime })
  .refine(({ startAt, endAt }) => startAt <= endAt).optional().catch(undefined);
export const processSummary = z.strictObject({
  eventId: z.string().min(1).max(512),
  tools: z.int().nonnegative(),
  reasoning: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  running: z.boolean(),
  timeRange,
}).optional().catch(undefined);
const summary = z.strictObject({
  status: z.enum(['running', 'completed', 'failed', 'interrupted']),
  updatedAt: positiveTime.optional().catch(undefined),
  latestActivity: z.strictObject({
    text: z.string().max(480), occurredAt: positiveTime,
  }).optional().catch(undefined),
  latestProcess: processSummary,
});
const responseSchema = z.object({ turns: z.record(z.string(), summary) });

export function executionProcessResponse(process: TimelineActivitySummary | undefined, includeProcessTime: boolean) {
  if (!process || includeProcessTime) return process;
  const { timeRange: _timeRange, ...summary } = process;
  return summary;
}

export function installWorkspaceExecutionTurns(app: Express, source: Pick<CodexSource, 'getMany' | 'mainNodeExecutionTurn'>) {
  app.get(route, sendOperation(async (req, signal) => {
    const query = querySchema.safeParse(req.query);
    if (!query.success) throw new OperationError('执行轮次查询参数无效。', 400);
    const { turns, progress, includeProcessTime } = query.data;
    const sessions = new Map((await source.getMany([...new Set(turns.map(({ sessionId }) => sessionId))]))
      .map((session) => [session.id, session]));
    const resolved: Record<string, MainNodeExecutionTurn> = {};
    for (const { sessionId, turnId } of turns) {
      signal.throwIfAborted();
      const session = sessions.get(sessionId);
      if (!session) continue;
      const item = await source.mainNodeExecutionTurn(session, turnId, !!progress, signal);
      if (item) resolved[`${sessionId}:${turnId}`] = {
        ...item, latestProcess: executionProcessResponse(item.latestProcess, !!includeProcessTime),
      };
    }
    return { turns: resolved };
  }));
}

export async function readExecutionTurns(
  gateway: ExecutionGateway, authorize: Grant, turns: Iterable<WorkspaceTurn>, signal: AbortSignal,
  { progress = false, strict = false, includeProcessTime = false } = {},
) {
  const online = new Set(gateway.list(false).filter(({ online }) => online).map(({ id }) => id));
  const workspaces = new Map<string, Set<string>>();
  for (const { workspaceId, sessionId, turnId } of turns) {
    if (!online.has(workspaceId)) continue;
    const addresses = workspaces.get(workspaceId) ?? new Set<string>();
    addresses.add(`${sessionId}:${turnId}`);
    workspaces.set(workspaceId, addresses);
  }
  const batches: { workspaceId: string; addresses: string[] }[] = [];
  for (const [workspaceId, addresses] of workspaces) {
    const keys = [...addresses];
    for (let offset = 0; offset < keys.length; offset += batchSize)
      batches.push({ workspaceId, addresses: keys.slice(offset, offset + batchSize) });
  }
  const resolved = new Map<string, MainNodeExecutionTurn>();
  for (let offset = 0; offset < batches.length && !signal.aborted; offset += 8) {
    await Promise.all(batches.slice(offset, offset + 8).map(async ({ workspaceId, addresses }) => {
      try {
        const params = new URLSearchParams({ turns: addresses.join(',') });
        if (progress) params.set('progress', '1');
        if (includeProcessTime) params.set('includeProcessTime', '1');
        const read = () => gateway.requestJson(workspaceId, authorize, 'GET', `${route}?${params}`, undefined, signal);
        let response = await read();
        if (response.status === 400 && includeProcessTime) {
          params.delete('includeProcessTime');
          response = await read();
        }
        if (response.status === 404 || (progress && response.status === 400)) return;
        const data = response.status === 200 ? responseSchema.safeParse(response.body) : undefined;
        if (!data?.success) {
          if (strict) throw new OperationError('暂时无法读取执行轮次。', 503);
          return;
        }
        for (const address of addresses) {
          const turn = data.data.turns[address];
          if (turn) resolved.set(`${workspaceId}:${address}`, turn);
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }));
  }
  return resolved;
}
