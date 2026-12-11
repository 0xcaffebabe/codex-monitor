import type { MainNodeDispatchReference, MainNodeExecutionLink } from '../src/control-types.js';
import type { ExecutionBindings } from './http/main-node-overview.js';
import type { ExecutionAddress, OverviewDispatch } from './http/main-node-execution-turns.js';
import type { MainNodeOwnership } from './main-node-merge.js';

const addressKey = ([workspaceId, id]: ExecutionAddress) => workspaceId + ':' + id;

export function managedDispatches(ownership: MainNodeOwnership, dispatches: OverviewDispatch[]) {
  return dispatches.flatMap((dispatch) => {
    const { parentId, result, owner } = dispatch;
    if (result.sessionId && ownership.hidesExecution(parentId, result.workspaceId, result.sessionId)) return [];
    const manager = ownership.managerOf(parentId);
    const managing = !owner || (owner.workspaceId === ownership.workspaceId && ownership.managerOf(owner.sessionId) === manager);
    return [{
      ...dispatch, parentId: manager, managing,
      originSessionId: manager === parentId ? dispatch.originSessionId : parentId,
    }];
  });
}

export function managedBindings(ownership: MainNodeOwnership, ids: string[],
  bindings: ExecutionBindings, dispatches: OverviewDispatch[],
): ExecutionBindings {
  const result: ExecutionBindings = { state: bindings.state, counts: {}, targets: {}, unresolved: {}, latestTurns: bindings.latestTurns };
  const delivered = new Map<string, ExecutionAddress[]>();
  for (const { parentId, result } of dispatches) {
    if (result.deliveryState !== 'succeeded' || !result.sessionId) continue;
    const addresses = delivered.get(parentId) ?? [];
    addresses.push([result.workspaceId, result.sessionId]);
    delivered.set(parentId, addresses);
  }
  for (const id of ids) {
    const origins = ownership.origins(id);
    const addresses = new Map<string, ExecutionAddress>();
    const unresolved = new Map<string, ExecutionAddress>();
    let complete = true;
    let limited = false;
    let hasCount = !origins.length;
    for (const origin of origins) {
      const links = bindings.targets[origin] ?? [];
      const count = bindings.counts[origin];
      if (count || links.length) hasCount = true;
      limited ||= !count || count.limited || count.count !== links.length;
      for (const address of links) {
        if (!ownership.hidesExecution(origin, ...address)) addresses.set(addressKey(address), address);
      }
      complete &&= !!bindings.unresolved[origin];
      for (const request of bindings.unresolved[origin] ?? []) unresolved.set(addressKey(request), request);
    }
    for (const address of delivered.get(id) ?? []) addresses.set(addressKey(address), address);
    result.targets[id] = [...addresses.values()];
    if (hasCount || addresses.size) result.counts[id] = { count: addresses.size, limited };
    if (complete) result.unresolved[id] = [...unresolved.values()];
  }
  return result;
}

/** Uses original workspace plus session for records and the original request ID for delivery deduplication. */
export function managedExecutionLinks(ownership: MainNodeOwnership, managerId: string,
  byOrigin: Map<string, MainNodeExecutionLink[]>, dispatches: OverviewDispatch[],
) {
  type Group = { link: MainNodeExecutionLink; requests: Map<string, MainNodeDispatchReference> };
  const groups = new Map<string, Group>();
  const add = (link: MainNodeExecutionLink, verified = false) => {
    const key = addressKey([link.workspaceId, link.sessionId]);
    const existing = groups.get(key);
    const requests = existing?.requests ?? new Map();
    const leading = existing && existing.link.dispatchedAt >= link.dispatchedAt ? existing.link : link;
    for (const request of link.dispatches ?? []) {
      const previous = requests.get(request.requestId);
      requests.set(request.requestId, previous && verified
        ? { ...request, dispatchedAt: previous.dispatchedAt }
        : previous ?? request);
    }
    groups.set(key, {
      requests,
      link: { ...leading, dispatchCount: Math.max(existing?.link.dispatchCount ?? 0, link.dispatchCount, requests.size) },
    });
  };
  for (const origin of ownership.origins(managerId)) {
    for (const link of byOrigin.get(origin) ?? []) {
      if (ownership.hidesExecution(origin, link.workspaceId, link.sessionId)) continue;
      add(origin === managerId ? link : {
        ...link, originSessionId: origin,
        dispatches: link.dispatches?.map((dispatch) => ({ ...dispatch, originSessionId: origin })),
      });
    }
  }
  for (const { result, originTurnId, originSessionId } of dispatches) {
    const { workspaceId, requestId, sessionId, turnId, deliveryState } = result;
    if (!sessionId || deliveryState !== 'succeeded') continue;
    add({
      workspaceId, sessionId, originTurnId, originSessionId, dispatchedAt: 0, dispatchCount: 1,
      dispatches: [{ requestId, originTurnId, originSessionId, turnId, dispatchedAt: 0 }],
    }, true);
  }
  return [...groups.values()].map(({ link, requests }) => ({
    ...link, dispatches: requests.size ? [...requests.values()] : undefined,
  })).sort((a, b) => b.dispatchedAt - a.dispatchedAt);
}
