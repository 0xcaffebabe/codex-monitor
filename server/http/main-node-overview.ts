import { z } from 'zod';
import {
  mainNodeSessionPresentation,
  type MainNodeExecutionCount,
  type MainNodeExecutionCounts,
  type MainNodeExecutionTarget,
  type MainNodeOverviewBlocker,
  type MainNodeOverviewChild,
  type MainNodeOverviewFilter,
  type MainNodeOverviewGroup,
  type MainNodeOverviewPage,
  type MainNodeTarget,
} from '../../src/control-types.js';
import type { Session } from '../../src/types.js';
import type { MainNodeOwnership } from '../main-node-merge.js';
import {
  confirmed, confirmedExecutionTurn, executionBinding, executionKey, groupExecutionDispatches, readExecutionTurns,
  rejected, turnKey, type ExecutionAddress, type ExecutionGateway, type Grant, type OverviewDispatch,
} from './main-node-execution-turns.js';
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

const deliveryKey = ({ workspaceId, requestId }: OverviewDispatch['result']) => executionKey([workspaceId, requestId]);

async function readBlockers(gateway: ExecutionGateway, authorize: Grant, nodes: string[], signal: AbortSignal) {
  const blockers = new Map<string, MainNodeOverviewBlocker>();
  if (authorize()?.user.role !== 'admin') return blockers;
  for (let offset = 0; offset < nodes.length && !signal.aborted; offset += 8) {
    await Promise.all(nodes.slice(offset, offset + 8).map(async (workspaceId) => {
      try {
        const response = await gateway.requestJson(
          workspaceId, authorize, 'GET', '/api/sessions/attention', undefined, signal,
        );
        if (response.status !== 200 || authorize()?.user.role !== 'admin') return;
        const snapshot = interactionSnapshot.safeParse(response.body);
        if (!snapshot.success) return;
        for (const { session, title, turnId } of snapshot.data.questions ?? []) {
          const item = { kind: 'input', reason: title.slice(0, 300) } as const;
          blockers.set(executionKey([workspaceId, session.id]), item);
          if (turnId) blockers.set(turnKey({ workspaceId, sessionId: session.id, turnId }), item);
        }
        for (const { threadId, title, reason, turnId } of snapshot.data.approvals.requests) {
          const item = { kind: 'approval', reason: (reason || title).slice(0, 300) } as const;
          blockers.set(executionKey([workspaceId, threadId]), item);
          if (turnId) blockers.set(turnKey({ workspaceId, sessionId: threadId, turnId }), item);
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }));
  }
  return blockers;
}

type ReadSummaries = (addresses: ExecutionAddress[], signal: AbortSignal) => Promise<{
  resolved: Map<string, TargetSummary>;
  missing: Set<string>;
  upgrades: Set<string>;
}>;

export async function readMainNodeOverview({
  gateway, authorize, target, parents, bindings, lastUserMessages, dispatches, waiting, query, signal, summaries, progress, ownership,
}: {
  gateway: ExecutionGateway;
  authorize: Grant;
  target: MainNodeTarget;
  parents: Session[];
  bindings: ExecutionBindings;
  lastUserMessages: Record<string, number>;
  dispatches: OverviewDispatch[];
  waiting: Map<string, Set<string>>;
  ownership?: MainNodeOwnership;
  query: { q: string; filter: MainNodeOverviewFilter; limit: number };
  signal: AbortSignal;
  summaries: ReadSummaries;
  progress: ReadSummaries;
}): Promise<MainNodeOverviewPage> {
  const byParent = new Map<string, OverviewDispatch[]>();
  const grouped = groupExecutionDispatches(dispatches);
  for (const dispatch of dispatches) {
    if (!byParent.has(dispatch.parentId)) byParent.set(dispatch.parentId, []);
    byParent.get(dispatch.parentId)!.push(dispatch);
  }
  const links = parents.map((parent) => {
    const groupDispatches = byParent.get(parent.id) ?? [];
    const addresses = new Map((bindings.targets[parent.id] ?? []).map((address) => [executionKey(address), address]));
    const results = grouped.get(parent.id);
    const outcomes = new Map<string, OverviewDispatch['result']>();
    for (const { result } of groupDispatches) {
      outcomes.set(deliveryKey(result), result);
      if (!confirmed(result)) continue;
      const address: ExecutionAddress = [result.workspaceId, result.sessionId!];
      addresses.set(executionKey(address), address);
    }
    addresses.delete(executionKey([target.workspaceId, parent.id]));
    return { parent, addresses: [...addresses.values()], results, outcomes };
  });
  const addresses = links.flatMap(({ addresses }) => addresses);
  const nodes = new Set([target.workspaceId, ...addresses.map(([workspaceId]) => workspaceId)]);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5500)]);
  const exactTurns = links.flatMap(({ addresses, results }) => addresses.flatMap((address) => {
    const exact = confirmedExecutionTurn(results?.get(executionKey(address)));
    return exact ? [exact] : [];
  }));
  const [{ resolved, upgrades, missing }, observedBlockers, observedTurns] = await Promise.all([
    summaries(addresses, deadline),
    readBlockers(gateway, authorize, gateway.list(false).filter(({ id, online }) => online && nodes.has(id)).map(({ id }) => id), deadline),
    readExecutionTurns(gateway, authorize, exactTurns, deadline),
  ]);
  const admin = authorize()?.user.role === 'admin';
  const workspaces = new Map(gateway.list(false).map((item) => [item.id, item]));
  const matches = (values: (string | undefined)[]) =>
    words.every((word) => values.some((value) => value?.toLowerCase().includes(word)));
  const words = query.q.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const counts: MainNodeOverviewPage['counts'] = { all: 0, pending: 0, running: 0, archived: 0 };
  let searchIncomplete = false;
  const groups: MainNodeOverviewGroup[] = [];
  for (const { parent, addresses, results, outcomes } of links) {
    const children = addresses.map(([workspaceId, sessionId]): MainNodeOverviewChild => {
      const key = executionKey([workspaceId, sessionId]);
      const workspace = workspaces.get(workspaceId);
      const summary = resolved.get(key);
      const dispatch = results?.get(key);
      const binding = executionBinding(dispatch, observedTurns);
      let childTarget: MainNodeOverviewChild['target'];
      if (!workspace) childTarget = { state: 'missing-workspace' };
      else if (!workspace.online) childTarget = { state: 'offline' };
      else if (upgrades.has(key) || (summary && summary.title === undefined)) childTarget = { state: 'upgrade' };
      else if (summary?.title !== undefined) {
        const activity = binding.state === 'turn' ? binding.activity : undefined;
        childTarget = { state: 'available', session: {
          title: summary.title, project: summary.project ?? '', archived: summary.archived,
          status: activity?.status ?? 'stale', updatedAt: activity?.updatedAt,
        } };
      } else if (missing.has(key)) childTarget = { state: 'missing-session' };
      else childTarget = { state: 'unavailable' };
      const blocker = admin && workspace?.online && binding.state === 'turn' && binding.managing &&
        binding.activity?.status === 'running' && (
          observedBlockers.get(turnKey({ workspaceId, sessionId, turnId: binding.turnId })) ??
          (dispatch?.latest.result.blocker && { kind: dispatch.latest.result.blocker.kind })
        );
      return { workspaceId, sessionId, workspaceName: workspace?.name ?? null, target: childTarget, binding, blocker: blocker || undefined };
    });
    const blocker = admin
      ? observedBlockers.get(executionKey([target.workspaceId, parent.id])) ??
        (parent.hasPendingApproval ? { kind: 'approval' as const } : undefined)
      : undefined;
    const pendingCount = children.filter((child) => !!child.blocker).length + Number(!!blocker);
    const runningChildren = children.filter(({ binding }) =>
      binding?.state === 'turn' && binding.managing && binding.activity?.status === 'running',
    );
    const running = runningChildren.length > 0;
    const managedChildren = waiting.get(parent.id);
    const managedWaiting = parent.status !== 'running' && parent.status !== 'waiting' &&
      !!managedChildren && runningChildren.some(({ workspaceId, sessionId, binding }) =>
        binding?.state === 'turn' && managedChildren.has(turnKey({ workspaceId, sessionId, turnId: binding.turnId })),
      );
    const newest = children.reduce((time, { binding }) =>
      Math.max(time, binding?.state === 'turn' ? binding.activity?.updatedAt ?? 0 : 0), 0);
    const activity = { running, updatedAt: newest || undefined };
    const display = mainNodeSessionPresentation(parent, activity);
    const active = !parent.archived && display.status === 'running';
    const count = bindings.counts[parent.id];
    const sourceAddresses = bindings.targets[parent.id] ?? [];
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
    const matchedChild = !!words.length && children.some(({ workspaceName, workspaceId, target }) =>
      matches([
        workspaceName ?? undefined, workspaceId, target.state === 'available' ? target.session.title : undefined,
        target.state === 'available' ? target.session.project : undefined,
      ]),
    );
    if (words.length && (!associationsComplete || children.some(({ target }) => target.state !== 'available')))
      searchIncomplete = true;
    if (!matchedChild && !matches([parent.title, parent.project, target.projectName, workspaces.get(target.workspaceId)?.name, target.workspaceId]))
      continue;
    counts.all++;
    if (pendingCount) counts.pending++;
    if (active) counts.running++;
    if (parent.archived) counts.archived++;
    if ((query.filter === 'pending' && !pendingCount) || (query.filter === 'running' && !active) ||
        (query.filter === 'archived' && !parent.archived)) continue;
    children.sort((a, b) =>
      Number(!!b.blocker) - Number(!!a.blocker) ||
      (b.binding?.state === 'turn' ? b.binding.activity?.updatedAt ?? 0 : 0) -
      (a.binding?.state === 'turn' ? a.binding.activity?.updatedAt ?? 0 : 0),
    );
    groups.push({
      parent: {
        ...parent,
        executionState: bindings.state,
        executionCount: (associationsComplete && !deliveryFailure) || children.length
          ? { count: children.length, limited: !associationsComplete }
          : undefined,
        executionActivity: activity,
        managingSessionId: ownership?.origins(parent.id).length === 0 ? ownership.managerOf(parent.id) : undefined,
      },
      children, active, blocker, pendingCount, matchedChild, associationsComplete, deliveryFailure, unconfirmedDelivery, queuedDeliveries,
      managedWaiting, runningCount: runningChildren.length,
    });
  }
  const userMessageTime = (session: Session) => lastUserMessages[session.id] ?? session.createdAt;
  groups.sort(({ parent: a }, { parent: b }) =>
    userMessageTime(b) - userMessageTime(a) || b.createdAt - a.createdAt || a.id.localeCompare(b.id),
  );

  const page = groups.slice(0, query.limit);
  const visibleAddresses: ExecutionAddress[] = page.map(({ parent }) => [target.workspaceId, parent.id]);
  const visibleTurns = page.flatMap(({ children }) => children.flatMap(({ workspaceId, sessionId, binding }) => {
    const turn = binding?.state === 'turn' ? binding : binding?.previousTurn;
    return turn ? [{ workspaceId, sessionId, turnId: turn.turnId }] : [];
  }));
  const progressDeadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
  const [activity, turnProgress] = await Promise.all([
    progress(visibleAddresses, progressDeadline),
    readExecutionTurns(gateway, authorize, visibleTurns, progressDeadline, true),
  ]);
  for (const group of page) {
    const parent = activity.resolved.get(executionKey([target.workspaceId, group.parent.id]));
    group.progress = parent?.latestActivity?.text;
    group.latestProcess = parent?.latestProcess;
    for (const { workspaceId, sessionId, binding } of group.children) {
      const turn = binding?.state === 'turn' ? binding : binding?.previousTurn;
      if (!turn) continue;
      const observed = turnProgress.get(turnKey({ workspaceId, sessionId, turnId: turn.turnId }));
      if (observed)
        turn.activity = { ...observed, status: turn.activity?.status ?? observed.status, updatedAt: turn.activity?.updatedAt ?? observed.updatedAt };
    }
  }
  return { groups: page, counts, searchIncomplete };
}
