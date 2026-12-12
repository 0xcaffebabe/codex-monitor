import {
  compareOverviewSessions,
  mainNodeOverviewTurnKey,
  mainNodeSessionPresentation,
  usesMainNodeSessionActivity,
  type MainNodeExecutionBinding,
  type MainNodeOverviewBase,
  type MainNodeOverviewChild,
  type MainNodeOverviewFilter,
  type MainNodeOverviewPage,
  type MainNodeOverviewProgress,
  type MainNodeOverviewWorkspace,
  type MainNodeTarget,
} from '../../control-types';

type WorkspaceData<T> = ReadonlyMap<string, { value?: T; error?: string }>;

function withObservedTurn(binding: MainNodeExecutionBinding, sessionId: string, turns?: MainNodeOverviewWorkspace['turns']): MainNodeExecutionBinding {
  const turn = binding.state === 'turn' ? binding : binding.previousTurn;
  const observed = turn && turns?.[mainNodeOverviewTurnKey(sessionId, turn.turnId)];
  if (!turn || !observed) return binding;
  const activity = { ...observed, ...turn.activity };
  return binding.state === 'turn' ? { ...binding, activity } : { ...binding, previousTurn: { ...turn, activity } };
}

export function mainNodeChildSession({ target }: Pick<MainNodeOverviewChild, 'target'>) {
  return target.state === 'available' ? target.session : undefined;
}

export function mainNodeOverviewPage(
  base: MainNodeOverviewBase,
  workspaces: WorkspaceData<MainNodeOverviewWorkspace>,
  target: MainNodeTarget,
  query: string,
  filter: MainNodeOverviewFilter,
  limit: number,
  includeStandalone = true,
): MainNodeOverviewPage {
  const nodes = new Map(base.workspaces.map((node) => [node.id, node]));
  const parentName = nodes.get(target.workspaceId)?.name ?? undefined;
  const source = workspaces.get(target.workspaceId)?.value;
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const matches = (values: (string | undefined)[]) =>
    words.every((word) => values.some((value) => value?.toLowerCase().includes(word)));
  const counts: MainNodeOverviewPage['counts'] = { all: 0, pending: 0, running: 0, archived: 0 };
  let searchIncomplete = false;
  const groups: MainNodeOverviewPage['groups'] = [];
  const linked = new Set<string>();
  function include(archived: boolean, active: boolean, pending: boolean) {
    counts.all++;
    if (pending) counts.pending++;
    if (active) counts.running++;
    if (archived) counts.archived++;
    return filter === 'all' || (filter === 'pending' && pending) || (filter === 'running' && active) ||
      (filter === 'archived' && archived);
  }

  for (const { parent, links, blocker: reportedBlocker, ...associations } of base.groups) {
    linked.add(`${target.workspaceId}:${parent.id}`);
    let managedWaiting = false;
    let runningCount = 0;
    let pendingCount = 0;
    let updatedAt = 0;
    const children = links.map((link): MainNodeOverviewChild => {
      const { workspaceId, sessionId, binding: linkedBinding } = link;
      linked.add(`${workspaceId}:${sessionId}`);
      const node = nodes.get(workspaceId);
      const read = workspaces.get(workspaceId);
      const data = node?.online ? read?.value : undefined;
      const binding = withObservedTurn(linkedBinding, sessionId, data?.turns);
      let childTarget: MainNodeOverviewChild['target'];
      if (node?.name == null) childTarget = { state: 'missing-workspace' };
      else if (!node.online) childTarget = { state: 'offline' };
      else childTarget = data?.targets[sessionId] ?? { state: read?.error ? 'unavailable' : 'syncing' };
      const session = mainNodeChildSession({ target: childTarget });
      if (session?.status === 'running' && (binding.state !== 'turn' || binding.managing)) runningCount++;
      const activity = binding.state === 'turn' ? binding.activity : usesMainNodeSessionActivity(binding) ? session : undefined;
      updatedAt = Math.max(updatedAt, activity?.updatedAt ?? 0);
      let blocker: MainNodeOverviewChild['blocker'];
      if (binding.state === 'turn' && binding.managing && binding.activity?.status === 'running') {
        managedWaiting ||= !!link.managedWaiting;
        blocker = data?.blockers[mainNodeOverviewTurnKey(sessionId, binding.turnId)] ?? link.reportedBlocker;
        if (blocker) pendingCount++;
      }
      const workspaceName = node?.name ?? null;
      const matchesSearch = !!words.length && matches([
        workspaceName ?? undefined, workspaceId, childTarget.state === 'available' ? childTarget.session.title : undefined,
        childTarget.state === 'available' ? childTarget.session.project : undefined,
      ]);
      return { workspaceId, sessionId, workspaceName, target: childTarget, binding, blocker, matchesSearch };
    });
    const blocker = source?.blockers[parent.id] ?? reportedBlocker;
    if (blocker) pendingCount++;
    const activity = { running: runningCount > 0, updatedAt: updatedAt || undefined };
    const active = parent.executionState !== 'source-offline' && !parent.archived && mainNodeSessionPresentation(parent, activity).status === 'running';
    const matchedChild = children.some(({ matchesSearch }) => !!matchesSearch);
    if (words.length && (!associations.associationsComplete || children.some(({ target }) => target.state !== 'available')))
      searchIncomplete = true;
    if (!matchedChild && !matches([parent.title, parent.project, target.projectName, parentName, target.workspaceId])) continue;

    if (!include(parent.archived, active, pendingCount > 0) || groups.length >= limit) continue;
    children.sort((a, b) =>
      Number(!!b.blocker) - Number(!!a.blocker) ||
      (mainNodeChildSession(b)?.updatedAt ?? 0) - (mainNodeChildSession(a)?.updatedAt ?? 0),
    );
    groups.push({
      ...associations, parent: { ...parent, executionActivity: activity }, children, active, blocker, pendingCount,
      matchedChild, managedWaiting: managedWaiting && parent.status !== 'running' && parent.status !== 'waiting',
      runningCount,
    });
  }
  if (includeStandalone) {
    for (const { id, online, name } of nodes.values()) {
      if (!name) continue;
      const data = workspaces.get(id)?.value;
      if (!data?.standalone) continue;
      for (const session of data.standalone) {
        const key = `${id}:${session.id}`;
        if (linked.has(key) || !matches([session.title, session.project, id, name])) continue;
        linked.add(key);
        const blocker = session.archived || !online ? undefined : data.blockers[session.id];
        if (include(session.archived, online && !session.archived && session.status === 'running', !!blocker))
          groups.push({ session, workspaceName: name, workspaceId: id, blocker, offline: !online });
      }
    }
    groups.sort((left, right) => compareOverviewSessions(
      'parent' in left ? left.parent : left.session, 'parent' in right ? right.parent : right.session,
    ) || ('workspaceId' in left ? left.workspaceId : target.workspaceId).localeCompare(
      'workspaceId' in right ? right.workspaceId : target.workspaceId));
  }
  return { groups: groups.slice(0, limit), counts, searchIncomplete };
}

export type MainNodeChildFilter = 'running' | 'ended' | 'all';

export function matchesMainNodeChildFilter(child: MainNodeOverviewChild, filter: MainNodeChildFilter) {
  if (filter === 'all' || child.matchesSearch) return true;
  const status = mainNodeChildSession(child)?.status;
  return filter === 'running' ? status === 'running' || (child.target.state === 'offline' && !!child.cachedProgress) :
    status === 'completed' || status === 'failed' || status === 'interrupted';
}

function overviewToolCall(summary?: MainNodeOverviewProgress['parents'][string]) {
  const legacy = summary?.latestProcess;
  return summary?.latestToolCall ?? (legacy?.tools ? { eventId: legacy.eventId } : undefined);
}

export function withMainNodeOverviewProgress(
  page: MainNodeOverviewPage,
  progress: WorkspaceData<MainNodeOverviewProgress>,
  source: string,
): MainNodeOverviewPage {
  return { ...page, groups: page.groups.map((group) => {
    if ('session' in group) {
      const summary = progress.get(group.workspaceId)?.value?.sessions?.[group.session.id];
      return { ...group, progress: summary?.latestActivity, latestToolCall: overviewToolCall(summary) };
    }
    const parent = progress.get(source)?.value?.parents[group.parent.id];
    return {
      ...group, progress: parent?.latestActivity, latestToolCall: overviewToolCall(parent),
      children: group.children.map((child) => {
        const { workspaceId, sessionId, target } = child;
        const sessionProgress = progress.get(workspaceId)?.value?.sessions?.[sessionId];
        if (target.state === 'offline' || target.state === 'syncing' || target.state === 'unavailable')
          return { ...child, cachedProgress: sessionProgress?.latestActivity };
        return target.state === 'available' && sessionProgress
          ? { ...child, target: { ...target, session: {
            ...target.session, ...sessionProgress, latestToolCall: overviewToolCall(sessionProgress),
          } } }
          : child;
      }),
    };
  }) };
}
