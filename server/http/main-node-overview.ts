import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  mainNodeOverviewTurnKey,
  usesMainNodeSessionActivity,
  type MainNodeExecutionCount,
  type MainNodeExecutionCounts,
  type MainNodeExecutionTarget,
  type MainNodeExecutionTurn,
  type MainNodeOverviewBase,
  type MainNodeOverviewBlocker,
  type MainNodeOverviewLink,
  type MainNodeOverviewProgress,
  type MainNodeOverviewWorkspace,
  type MainNodeTarget,
} from '../../src/control-types.js';
import type { Session } from '../../src/types.js';
import type { MainNodeOwnership } from '../main-node-merge.js';
import type { WorkspaceTurn } from '../turn-waits/protocol.js';
import {
  confirmed, confirmedExecutionTurn, executionBinding, executionKey, groupExecutionDispatches, readExecutionTurns,
  rejected, turnKey, type ExecutionAddress, type ExecutionGateway, type Grant, type OverviewDispatch,
} from './main-node-execution-turns.js';
import { OperationError } from './operation.js';

export type TargetSummary = Pick<MainNodeExecutionTarget, 'status'> & Partial<MainNodeExecutionTarget>;
export type ExecutionBindings = {
  state: MainNodeExecutionCounts['state'];
  counts: Record<string, MainNodeExecutionCount>;
  targets: Record<string, ExecutionAddress[]>;
  unresolved: Record<string, ExecutionAddress[]>;
};
export type MainNodeOverviewServices = {
  dispatches: (workspaceId: string, sessionIds: string[]) => OverviewDispatch[];
  waiting: (target: MainNodeTarget, sessionIds: string[]) => Map<string, Set<string>>;
  ownership?: (target: MainNodeTarget) => MainNodeOwnership;
};

type WorkspaceScope = {
  parents: Set<string>;
  sessions: Set<string>;
  sessionsByParent: Map<string, string[]>;
  turns: Map<string, WorkspaceTurn>;
  turnsByParent: Map<string, WorkspaceTurn[]>;
};

export function mainNodeOverviewBase({
  workspaces, target, parents, bindings, lastUserMessages, dispatches, waiting, ownership, admin,
}: {
  workspaces: ReturnType<ExecutionGateway['list']>;
  target: MainNodeTarget;
  parents: Session[];
  bindings: ExecutionBindings;
  lastUserMessages: Record<string, number>;
  dispatches: OverviewDispatch[];
  waiting: Map<string, Set<string>>;
  ownership?: MainNodeOwnership;
  admin: boolean;
}) {
  const byParent = new Map<string, OverviewDispatch[]>();
  const grouped = groupExecutionDispatches(dispatches);
  for (const dispatch of dispatches) {
    if (!byParent.has(dispatch.parentId)) byParent.set(dispatch.parentId, []);
    byParent.get(dispatch.parentId)!.push(dispatch);
  }

  const scope = new Map<string, WorkspaceScope>();
  function scopeFor(workspaceId: string) {
    let workspace = scope.get(workspaceId);
    if (!workspace) {
      workspace = {
        parents: new Set(), sessions: new Set(), sessionsByParent: new Map(),
        turns: new Map(), turnsByParent: new Map(),
      };
      scope.set(workspaceId, workspace);
    }
    return workspace;
  }
  const noTurns = new Map<string, MainNodeExecutionTurn>();
  const groups: MainNodeOverviewBase['groups'] = parents.map((parent) => {
    scopeFor(target.workspaceId).parents.add(parent.id);
    const sourceAddresses = bindings.targets[parent.id] ?? [];
    const addresses = new Map(sourceAddresses.map((address) => [executionKey(address), address]));
    const results = grouped.get(parent.id);
    const outcomes = new Map<string, OverviewDispatch['result']>();
    for (const { result } of byParent.get(parent.id) ?? []) {
      outcomes.set(executionKey([result.workspaceId, result.requestId]), result);
      if (!confirmed(result)) continue;
      const address: ExecutionAddress = [result.workspaceId, result.sessionId!];
      addresses.set(executionKey(address), address);
    }
    addresses.delete(executionKey([target.workspaceId, parent.id]));

    const links = [...addresses].map(([key, [workspaceId, sessionId]]): MainNodeOverviewLink => {
      const workspace = scopeFor(workspaceId);
      workspace.sessions.add(sessionId);
      const dispatch = results?.get(key);
      const binding = executionBinding(dispatch, noTurns);
      const sessionActivity = usesMainNodeSessionActivity(binding);
      const exact = sessionActivity ? undefined : confirmedExecutionTurn(dispatch);
      if (sessionActivity) {
        const sessions = workspace.sessionsByParent.get(parent.id) ?? [];
        sessions.push(sessionId);
        workspace.sessionsByParent.set(parent.id, sessions);
      } else if (exact) {
        workspace.turns.set(mainNodeOverviewTurnKey(sessionId, exact.turnId), exact);
        const turns = workspace.turnsByParent.get(parent.id) ?? [];
        turns.push(exact);
        workspace.turnsByParent.set(parent.id, turns);
      }
      return {
        workspaceId, sessionId, binding,
        managedWaiting: exact && waiting.get(parent.id)?.has(turnKey(exact)) ? true : undefined,
        reportedBlocker: admin && dispatch?.latest.result.blocker ? { kind: dispatch.latest.result.blocker.kind } : undefined,
      };
    });
    const count = bindings.counts[parent.id];
    const unresolved = bindings.unresolved[parent.id];
    const queuedDeliveries = [...outcomes.values()].filter(({ deliveryState }) => deliveryState === 'queued').length;
    const unconfirmed = (result: OverviewDispatch['result']) =>
      result.deliveryState !== 'queued' && !confirmed(result) && !rejected(result);
    const unconfirmedDelivery = [...outcomes.values()].some(unconfirmed) ||
      !!unresolved?.some((address) => {
        const result = outcomes.get(executionKey(address));
        return !result || unconfirmed(result);
      });
    const associationsComplete = bindings.state === 'available' && !!count && !count.limited &&
      count.count === sourceAddresses.length && !!unresolved && !unconfirmedDelivery && !queuedDeliveries;
    const failures = [...outcomes.values()].filter(rejected);
    const deliveryFailure = failures.some(({ status }) => status === 'delivery_failed')
      ? 'failed'
      : failures.length ? 'cancelled' : undefined;
    return {
      parent: {
        ...parent,
        executionState: bindings.state,
        executionCount: (associationsComplete && !deliveryFailure) || links.length
          ? { count: links.length, limited: !associationsComplete }
          : undefined,
        managingSessionId: ownership?.origins(parent.id).length === 0 ? ownership.managerOf(parent.id) : undefined,
      },
      links, associationsComplete, deliveryFailure, unconfirmedDelivery, queuedDeliveries,
      blocker: admin && parent.hasPendingApproval ? { kind: 'approval' } : undefined,
    };
  });
  groups.sort(({ parent: a }, { parent: b }) =>
    (lastUserMessages[b.id] ?? b.createdAt) - (lastUserMessages[a.id] ?? a.createdAt) ||
    b.createdAt - a.createdAt || a.id.localeCompare(b.id),
  );

  const nodes = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const associated = [...scope].map(([id, workspace]) => {
    const node = nodes.get(id);
    const lookupKey = createHash('sha256').update(JSON.stringify([
      [...workspace.parents].sort(), [...workspace.sessions].sort(), [...workspace.turns.keys()].sort(),
    ])).digest('base64url');
    return { id, name: node?.name ?? null, online: !!node?.online, lookupKey };
  });
  return { base: { groups, workspaces: associated }, scope };
}

const interactionSnapshot = z.object({
  available: z.literal(true),
  approvals: z.object({
    requests: z.array(z.object({
      threadId: z.string(), turnId: z.string().optional(), title: z.string(), reason: z.string().optional(),
    })),
  }),
  questions: z.array(z.object({
    session: z.object({ id: z.string() }), turnId: z.string().optional(), title: z.string(),
  })).nullable(),
});

async function readBlockers(
  gateway: ExecutionGateway, authorize: Grant, workspaceId: string, scope: WorkspaceScope, signal: AbortSignal,
) {
  const blockers: MainNodeOverviewWorkspace['blockers'] = {};
  if (authorize()?.user.role !== 'admin') return blockers;
  const response = await gateway.requestJson(workspaceId, authorize, 'GET', '/api/sessions/attention', undefined, signal);
  if (response.status === 404) return blockers;
  if (response.status !== 200) throw new OperationError('暂时无法读取待处理会话。', 503);
  const snapshot = interactionSnapshot.safeParse(response.body);
  if (!snapshot.success || authorize()?.user.role !== 'admin') return blockers;
  function add(sessionId: string, turnId: string | undefined, item: MainNodeOverviewBlocker) {
    if (scope.parents.has(sessionId)) blockers[sessionId] = item;
    if (turnId) {
      const key = mainNodeOverviewTurnKey(sessionId, turnId);
      if (scope.turns.has(key)) blockers[key] = item;
    }
  }
  for (const { session, title, turnId } of snapshot.data.questions ?? []) {
    add(session.id, turnId, { kind: 'input', reason: title.slice(0, 300) });
  }
  for (const { threadId, title, reason, turnId } of snapshot.data.approvals.requests) {
    add(threadId, turnId, { kind: 'approval', reason: (reason || title).slice(0, 300) });
  }
  return blockers;
}

type ReadSummaries = (addresses: ExecutionAddress[], signal: AbortSignal) => Promise<{
  resolved: Map<string, TargetSummary>;
  missing: Set<string>;
  upgrades: Set<string>;
  unavailable: boolean;
}>;

function observedTurns(
  turns: Iterable<WorkspaceTurn>, observed: ReadonlyMap<string, MainNodeExecutionTurn>,
): MainNodeOverviewWorkspace['turns'] {
  const result: MainNodeOverviewWorkspace['turns'] = {};
  for (const turn of turns) {
    const activity = observed.get(turnKey(turn));
    if (activity) result[mainNodeOverviewTurnKey(turn.sessionId, turn.turnId)] = activity;
  }
  return result;
}

export async function readOverviewWorkspace(
  gateway: ExecutionGateway, authorize: Grant, workspaceId: string, scope: WorkspaceScope,
  signal: AbortSignal, summaries: ReadSummaries,
): Promise<MainNodeOverviewWorkspace> {
  const addresses: ExecutionAddress[] = [...scope.sessions].map((id) => [workspaceId, id]);
  const [{ resolved, missing, upgrades, unavailable }, blockers, turns] = await Promise.all([
    summaries(addresses, signal),
    readBlockers(gateway, authorize, workspaceId, scope, signal),
    readExecutionTurns(gateway, authorize, scope.turns.values(), signal, { strict: true }),
  ]);
  if (unavailable) throw new OperationError('暂时无法读取子会话摘要。', 503);
  const targets: MainNodeOverviewWorkspace['targets'] = {};
  for (const address of addresses) {
    const [, id] = address;
    const key = executionKey(address);
    const summary = resolved.get(key);
    if (upgrades.has(key) || (summary && summary.title === undefined)) targets[id] = { state: 'upgrade' };
    else if (summary?.title !== undefined) targets[id] = { state: 'available', session: {
      title: summary.title, project: summary.project ?? '', archived: summary.archived,
      status: summary.status, updatedAt: summary.updatedAt,
    } };
    else targets[id] = { state: missing.has(key) ? 'missing-session' : 'unavailable' };
  }
  return { targets, blockers, turns: observedTurns(scope.turns.values(), turns) };
}

export async function readOverviewProgress(
  gateway: ExecutionGateway, authorize: Grant, workspaceId: string, scope: WorkspaceScope,
  parents: string[], signal: AbortSignal, progress: ReadSummaries,
): Promise<MainNodeOverviewProgress> {
  const sourceParents = new Set<string>();
  const childSessions = new Set<string>();
  const exact = new Map<string, WorkspaceTurn>();
  for (const id of new Set(parents)) {
    const turns = scope.turnsByParent.get(id);
    const sessions = scope.sessionsByParent.get(id);
    if (scope.parents.has(id)) sourceParents.add(id);
    else if (!turns && !sessions) throw new OperationError('此会话不在该工作空间的全览范围内。', 403);
    for (const session of sessions ?? []) childSessions.add(session);
    for (const turn of turns ?? []) exact.set(turnKey(turn), turn);
  }
  const addresses: ExecutionAddress[] = [...new Set([...sourceParents, ...childSessions])].map((id) => [workspaceId, id]);
  const [{ resolved, unavailable }, turns] = await Promise.all([
    progress(addresses, signal),
    readExecutionTurns(gateway, authorize, exact.values(), signal, { progress: true, strict: true, includeProcessTime: true }),
  ]);
  if (unavailable) throw new OperationError('暂时无法读取主会话进展。', 503);
  const sessionProgress = (ids: Set<string>) => Object.fromEntries([...ids].flatMap((id) => {
    const session = resolved.get(executionKey([workspaceId, id]));
    return session ? [[id, { latestActivity: session.latestActivity, latestProcess: session.latestProcess }]] : [];
  }));
  return {
    parents: sessionProgress(sourceParents),
    sessions: sessionProgress(childSessions),
    turns: observedTurns(exact.values(), turns),
  };
}
