import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  compareOverviewSessions,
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
  type MainNodeOrdinarySession,
  type MainNodeTarget,
} from '../../src/control-types.js';
import type { Session } from '../../src/types.js';
import type { MainNodeOwnership } from '../main-node-merge.js';
import type { WorkspaceTurn } from '../turn-waits/protocol.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import {
  confirmed, confirmedExecutionTurn, executionBinding, executionKey, groupExecutionDispatches, readExecutionTurns,
  turnKey, type ExecutionAddress, type ExecutionGateway, type Grant, type OverviewDispatch,
} from './main-node-execution-turns.js';
import { OperationError } from './operation.js';

export type TargetSummary = Pick<MainNodeExecutionTarget, 'status'> & Partial<MainNodeExecutionTarget>;
type ParentTurn = { turnId: string; startedAt: number };
export type ExecutionBindings = {
  state: MainNodeExecutionCounts['state'];
  counts: Record<string, MainNodeExecutionCount>;
  targets: Record<string, ExecutionAddress[]>;
  unresolved: Record<string, ExecutionAddress[]>;
  latestTurns?: Record<string, ParentTurn>;
};
export type MainNodeOverviewServices = {
  dispatches: (workspaceId: string, sessionIds: string[]) => OverviewDispatch[];
  waiting: (target: MainNodeTarget, sessionIds: string[]) => Map<string, Set<string>>;
  ownership?: (target: MainNodeTarget) => MainNodeOwnership;
};

type WorkspaceScope = {
  standalone?: Map<string, MainNodeOrdinarySession>;
  parents: Set<string>;
  sessions: Set<string>;
  sessionsByParent: Map<string, string[]>;
  turns: Map<string, WorkspaceTurn>;
};

const dispatchKey = ({ workspaceId, requestId }: OverviewDispatch['result']) => executionKey([workspaceId, requestId]);

function currentDeliveries(parentId: string, dispatches: OverviewDispatch[], unresolved: ExecutionAddress[], parentTurn?: ParentTurn) {
  // Registration order comes from the center's dispatch ledger, before any delivery receipt.
  const latest = dispatches.at(-1);
  const latestOrigin = latest?.originSessionId ?? parentId;
  const batch = latest ? dispatches.filter(({ originSessionId, originTurnId }) =>
    (originSessionId ?? parentId) === latestOrigin && originTurnId === latest.originTurnId) : [];
  const newerParentTurn = parentTurn && latest?.dispatchTimeUpperBound !== undefined &&
    (latestOrigin !== parentId || latest.originTurnId !== parentTurn.turnId) &&
    latest.dispatchTimeUpperBound < parentTurn.startedAt;
  const current = newerParentTurn ? [] : batch;

  const byRequest = new Map(current.map((dispatch) => [dispatchKey(dispatch.result), dispatch]));
  const recovered = new Set<string>();
  for (const { result, retryOf } of current) {
    if (!confirmed(result)) continue;
    let requestId = retryOf;
    while (requestId) {
      const key = executionKey([result.workspaceId, requestId]);
      const prior = byRequest.get(key);
      if (prior?.result.status !== 'delivery_failed' || recovered.has(key)) break;
      recovered.add(key);
      requestId = prior.retryOf;
    }
  }
  const knownRequests = new Set(dispatches.map(({ result }) => dispatchKey(result)));
  let failed = false;
  let cancelled = false;
  let queuedDeliveries = 0;
  let unconfirmedDelivery = unresolved.some((request) => !knownRequests.has(executionKey(request)));
  for (const { result } of current) {
    if (result.status === 'delivery_failed') failed ||= !recovered.has(dispatchKey(result));
    else if (result.status === 'cancelled') cancelled = true;
    else if (result.deliveryState === 'queued') queuedDeliveries++;
    else if (!confirmed(result)) unconfirmedDelivery = true;
  }
  const deliveryFailure = failed ? 'failed' as const : cancelled ? 'cancelled' as const : undefined;
  return { deliveryFailure, unconfirmedDelivery, queuedDeliveries };
}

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
        turns: new Map(),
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
    const parentDispatches = byParent.get(parent.id) ?? [];
    for (const { result } of parentDispatches) {
      if (!confirmed(result)) continue;
      const address: ExecutionAddress = [result.workspaceId, result.sessionId!];
      addresses.set(executionKey(address), address);
    }
    addresses.delete(executionKey([target.workspaceId, parent.id]));

    const links = [...addresses].map(([key, [workspaceId, sessionId]]): MainNodeOverviewLink => {
      const workspace = scopeFor(workspaceId);
      workspace.sessions.add(sessionId);
      const sessions = workspace.sessionsByParent.get(parent.id) ?? [];
      sessions.push(sessionId);
      workspace.sessionsByParent.set(parent.id, sessions);
      const dispatch = results?.get(key);
      const binding = executionBinding(dispatch, noTurns);
      const exact = usesMainNodeSessionActivity(binding) ? undefined : confirmedExecutionTurn(dispatch);
      if (exact) workspace.turns.set(mainNodeOverviewTurnKey(sessionId, exact.turnId), exact);
      return {
        workspaceId, sessionId, binding,
        managedWaiting: exact && waiting.get(parent.id)?.has(turnKey(exact)) ? true : undefined,
        reportedBlocker: admin && dispatch?.latest.result.blocker ? { kind: dispatch.latest.result.blocker.kind } : undefined,
      };
    });
    const count = bindings.counts[parent.id];
    const unresolved = bindings.unresolved[parent.id];
    const { deliveryFailure, unconfirmedDelivery, queuedDeliveries } = currentDeliveries(
      parent.id, parentDispatches, unresolved ?? [], bindings.latestTurns?.[parent.id],
    );
    const associationsComplete = bindings.state === 'available' && !!count && !count.limited &&
      count.count === sourceAddresses.length && !!unresolved && !unconfirmedDelivery && !queuedDeliveries;
    return {
      parent: {
        ...parent,
        lastUserMessageAt: lastUserMessages[parent.id],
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
  groups.sort((left, right) => compareOverviewSessions(left.parent, right.parent));

  const nodes = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  if (bindings.state === 'available') {
    for (const { id } of workspaces) {
      scopeFor(id).standalone = new Map();
    }
  }
  const associated = [...scope].map(([id, workspace]) => {
    const node = nodes.get(id);
    const lookupKey = createHash('sha256').update(JSON.stringify([
      [...workspace.parents].sort(), [...workspace.sessions].sort(), [...workspace.turns.keys()].sort(), !!workspace.standalone,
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
    if (scope.parents.has(sessionId) || scope.standalone) blockers[sessionId] = item;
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
  list: () => Promise<(MainNodeOrdinarySession & { hasPendingApproval?: true })[]>,
): Promise<MainNodeOverviewWorkspace> {
  const addresses: ExecutionAddress[] = [...scope.sessions].map((id) => [workspaceId, id]);
  const [{ resolved, missing, upgrades, unavailable }, blockers, turns, candidates] = await Promise.all([
    summaries(addresses, signal),
    readBlockers(gateway, authorize, workspaceId, scope, signal),
    readExecutionTurns(gateway, authorize, scope.turns.values(), signal, { strict: true }),
    scope.standalone ? list() : undefined,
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
  const standalone = candidates?.filter(({ id }) => !scope.sessions.has(id) && !scope.parents.has(id)).map(({ hasPendingApproval, ...session }) => {
    if (hasPendingApproval && authorize()?.user.role === 'admin') blockers[session.id] ??= { kind: 'approval' };
    return session;
  });
  if (standalone) {
    const visible = new Set(standalone.map(({ id }) => id));
    for (const key of Object.keys(blockers)) {
      if (!visible.has(key) && !scope.parents.has(key) && !scope.turns.has(key)) delete blockers[key];
    }
  }
  return { targets, blockers, standalone, turns: observedTurns(scope.turns.values(), turns) };
}

export async function readOverviewProgress(
  workspaceId: string, scope: WorkspaceScope,
  parents: string[], standalone: string[], signal: AbortSignal, progress: ReadSummaries,
  cache: ReturnType<WorkspaceGateway['overviewProgress']['begin']>, confirm: () => void,
): Promise<MainNodeOverviewProgress> {
  const sourceParents = new Set<string>();
  const childSessions = new Set<string>();
  for (const id of standalone) {
    if (!scope.standalone?.has(id)) throw new OperationError('普通会话不在该工作空间的全览范围内。', 403);
    childSessions.add(id);
  }
  for (const id of new Set(parents)) {
    const sessions = scope.sessionsByParent.get(id);
    if (scope.parents.has(id)) sourceParents.add(id);
    else if (!sessions) throw new OperationError('此会话不在该工作空间的全览范围内。', 403);
    for (const session of sessions ?? []) childSessions.add(session);
  }
  const addresses: ExecutionAddress[] = [...new Set([...sourceParents, ...childSessions])].map((id) => [workspaceId, id]);
  const { resolved, missing, unavailable } = await progress(addresses, signal);
  confirm();
  let recovered = false;
  const sessionProgress = (ids: Set<string>) => Object.fromEntries([...ids].flatMap((id) => {
    const key = executionKey([workspaceId, id]);
    const session = resolved.get(key);
    if (missing.has(key)) {
      cache.forget(id);
      return [];
    }
    const latestActivity = cache.update(id, session?.latestActivity, scope.standalone?.get(id));
    if (!session && !latestActivity) return [];
    recovered ||= !!latestActivity;
    const { latestToolCall, latestProcess } = session ?? {};
    return [[id, { latestActivity, latestToolCall, latestProcess }]];
  }));
  const result = {
    parents: sessionProgress(sourceParents),
    sessions: sessionProgress(childSessions),
  };
  if ((unavailable || signal.aborted) && !recovered) throw new OperationError('暂时无法读取会话进展。', 503);
  return result;
}
