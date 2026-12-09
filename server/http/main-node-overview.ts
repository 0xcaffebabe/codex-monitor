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
import type { TurnWaitResult } from '../turn-waits/protocol.js';
import type { MainNodeOwnership } from '../main-node-merge.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';

export type ExecutionGateway = Pick<WorkspaceGateway, 'list' | 'requestJson'>;
export type Grant = Parameters<ExecutionGateway['requestJson']>[1];
export type ExecutionAddress = [workspaceId: string, sessionId: string];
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
export type OverviewDispatch = {
  parentId: string;
  originSessionId?: string;
  originTurnId: string;
  result: TurnWaitResult;
};

const interactionSnapshot = z.object({
  available: z.literal(true),
  approvals: z.object({
    requests: z.array(z.object({ threadId: z.string(), title: z.string(), reason: z.string().optional() })),
  }),
  questions: z.array(z.object({ session: z.object({ id: z.string() }), title: z.string() })).nullable(),
});

const addressKey = ([workspaceId, id]: ExecutionAddress) => `${workspaceId}:${id}`;
const deliveryKey = ({ workspaceId, requestId }: OverviewDispatch['result']) => addressKey([workspaceId, requestId]);
const confirmed = (result: OverviewDispatch['result']) => result.deliveryState === 'succeeded' && !!result.sessionId;
const rejected = (result: OverviewDispatch['result']) => result.status === 'delivery_failed' || result.status === 'cancelled';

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
        for (const { session, title } of snapshot.data.questions ?? [])
          blockers.set(addressKey([workspaceId, session.id]), { kind: 'input', reason: title.slice(0, 300) });
        for (const { threadId, title, reason } of snapshot.data.approvals.requests)
          blockers.set(addressKey([workspaceId, threadId]), { kind: 'approval', reason: (reason || title).slice(0, 300) });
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
  gateway, authorize, target, parents, bindings, dispatches, waiting, query, signal, summaries, progress, ownership,
}: {
  gateway: ExecutionGateway;
  authorize: Grant;
  target: MainNodeTarget;
  parents: Session[];
  bindings: ExecutionBindings;
  dispatches: OverviewDispatch[];
  waiting: Map<string, Set<string>>;
  ownership?: MainNodeOwnership;
  query: { q: string; filter: MainNodeOverviewFilter; limit: number };
  signal: AbortSignal;
  summaries: ReadSummaries;
  progress: ReadSummaries;
}): Promise<MainNodeOverviewPage> {
  const byParent = new Map<string, OverviewDispatch[]>();
  for (const dispatch of dispatches) {
    if (!byParent.has(dispatch.parentId)) byParent.set(dispatch.parentId, []);
    byParent.get(dispatch.parentId)!.push(dispatch);
  }
  const links = parents.map((parent) => {
    const groupDispatches = byParent.get(parent.id) ?? [];
    const addresses = new Map((bindings.targets[parent.id] ?? []).map((address) => [addressKey(address), address]));
    const results = new Map<string, OverviewDispatch['result']>();
    const outcomes = new Map<string, OverviewDispatch['result']>();
    for (const { result } of groupDispatches) {
      outcomes.set(deliveryKey(result), result);
      if (!confirmed(result)) continue;
      const address: ExecutionAddress = [result.workspaceId, result.sessionId!];
      addresses.set(addressKey(address), address);
      results.set(addressKey(address), result);
    }
    addresses.delete(addressKey([target.workspaceId, parent.id]));
    return { parent, addresses: [...addresses.values()], results, outcomes };
  });
  const addresses = links.flatMap(({ addresses }) => addresses);
  const nodes = new Set([target.workspaceId, ...addresses.map(([workspaceId]) => workspaceId)]);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5500)]);
  const [{ resolved, upgrades, missing }, observedBlockers] = await Promise.all([
    summaries(addresses, deadline),
    readBlockers(gateway, authorize, gateway.list(false).filter(({ id, online }) => online && nodes.has(id)).map(({ id }) => id), deadline),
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
      const key = addressKey([workspaceId, sessionId]);
      const workspace = workspaces.get(workspaceId);
      const summary = resolved.get(key);
      const result = results.get(key);
      let childTarget: MainNodeOverviewChild['target'];
      if (!workspace) childTarget = { state: 'missing-workspace' };
      else if (!workspace.online) childTarget = { state: 'offline' };
      else if (upgrades.has(key) || (summary && summary.title === undefined)) childTarget = { state: 'upgrade' };
      else if (summary?.title !== undefined) {
        childTarget = { state: 'available', session: { ...summary, title: summary.title, project: summary.project ?? '' } };
      } else if (missing.has(key)) childTarget = { state: 'missing-session' };
      else childTarget = { state: 'unavailable' };
      const blocker = admin && workspace?.online && (observedBlockers.get(key) ||
        (result?.blocker && { kind: result.blocker.kind }));
      return { workspaceId, sessionId, workspaceName: workspace?.name ?? null, target: childTarget, blocker: blocker || undefined };
    });
    const blocker = admin
      ? observedBlockers.get(addressKey([target.workspaceId, parent.id])) ??
        (parent.hasPendingApproval ? { kind: 'approval' as const } : undefined)
      : undefined;
    const pendingCount = children.filter((child) => !!child.blocker).length + Number(!!blocker);
    const runningChildren = children.filter(({ target, workspaceId, sessionId }) => {
      if (target.state === 'offline' || target.state === 'missing-workspace') return false;
      const key = addressKey([workspaceId, sessionId]);
      const observed = resolved.get(key);
      return observed ? observed.status === 'running' : results.get(key)?.status === 'running';
    });
    const running = runningChildren.length > 0;
    const managedChildren = waiting.get(parent.id);
    const managedWaiting = parent.status !== 'running' && parent.status !== 'waiting' &&
      !!managedChildren && runningChildren.some(({ workspaceId, sessionId }) => managedChildren.has(addressKey([workspaceId, sessionId])));
    const newest = children.reduce((time, { workspaceId, sessionId, target }) => {
      const key = addressKey([workspaceId, sessionId]);
      const observed = target.state !== 'offline' ? resolved.get(key)?.updatedAt : undefined;
      return Math.max(time, observed ?? results.get(key)?.finishedAt ?? 0);
    }, 0);
    const activity = { running, updatedAt: newest || undefined };
    const display = mainNodeSessionPresentation(parent, activity);
    const active = !parent.archived && display.status === 'running';
    const count = bindings.counts[parent.id];
    const sourceAddresses = bindings.targets[parent.id] ?? [];
    const unresolved = bindings.unresolved[parent.id];
    const unconfirmedDelivery = [...outcomes.values()].some((result) => !confirmed(result) && !rejected(result)) ||
      !!unresolved?.some((address) => {
        const result = outcomes.get(addressKey(address));
        return !result || (!confirmed(result) && !rejected(result));
      });
    const associationsComplete = bindings.state === 'available' && !!count && !count.limited &&
      count.count === sourceAddresses.length && !!unresolved && !unconfirmedDelivery;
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
      (b.target.state === 'available' ? b.target.session.updatedAt ?? 0 : 0) -
      (a.target.state === 'available' ? a.target.session.updatedAt ?? 0 : 0),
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
      children, active, blocker, pendingCount, matchedChild, associationsComplete, deliveryFailure, unconfirmedDelivery,
      managedWaiting,
    });
  }
  groups.sort((a, b) => Number(!!b.pendingCount) - Number(!!a.pendingCount) || Number(b.active) - Number(a.active) ||
    mainNodeSessionPresentation(b.parent, b.parent.executionActivity).updatedAt -
    mainNodeSessionPresentation(a.parent, a.parent.executionActivity).updatedAt);

  const page = groups.slice(0, query.limit);
  const visibleAddresses: ExecutionAddress[] = page.flatMap(({ parent, children }) => [
    [target.workspaceId, parent.id],
    ...children.filter(({ target }) => target.state === 'available').map(
      ({ workspaceId, sessionId }): ExecutionAddress => [workspaceId, sessionId],
    ),
  ]);
  const activity = await progress(visibleAddresses, AbortSignal.any([signal, AbortSignal.timeout(3000)]));
  for (const group of page) {
    group.progress = activity.resolved.get(addressKey([target.workspaceId, group.parent.id]))?.latestActivity?.text;
    for (const { workspaceId, sessionId, target } of group.children) {
      if (target.state === 'available')
        target.session.latestActivity = activity.resolved.get(addressKey([workspaceId, sessionId]))?.latestActivity;
    }
  }
  return { groups: page, counts, searchIncomplete };
}
