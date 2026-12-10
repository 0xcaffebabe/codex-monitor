import {
  mainNodeOverviewTurnKey,
  mainNodeSessionPresentation,
  usesMainNodeSessionActivity,
  type MainNodeExecutionBinding,
  type MainNodeOverviewBase,
  type MainNodeOverviewChild,
  type MainNodeOverviewFilter,
  type MainNodeOverviewGroup,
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

export function mainNodeChildActivity({ binding, target }: Pick<MainNodeOverviewChild, 'binding' | 'target'>) {
  if (binding.state === 'turn') return binding.activity;
  if (target.state === 'available' && usesMainNodeSessionActivity(binding)) return target.session;
}

export function mainNodeOverviewPage(
  base: MainNodeOverviewBase,
  workspaces: WorkspaceData<MainNodeOverviewWorkspace>,
  target: MainNodeTarget,
  query: string,
  filter: MainNodeOverviewFilter,
  limit: number,
): MainNodeOverviewPage {
  const nodes = new Map(base.workspaces.map((node) => [node.id, node]));
  const parentName = nodes.get(target.workspaceId)?.name ?? undefined;
  const source = workspaces.get(target.workspaceId)?.value;
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const matches = (values: (string | undefined)[]) =>
    words.every((word) => values.some((value) => value?.toLowerCase().includes(word)));
  const counts: MainNodeOverviewPage['counts'] = { all: 0, pending: 0, running: 0, archived: 0 };
  let searchIncomplete = false;
  const groups: MainNodeOverviewGroup[] = [];

  for (const { parent, links, blocker: reportedBlocker, ...associations } of base.groups) {
    let managedWaiting = false;
    let runningCount = 0;
    let pendingCount = 0;
    let updatedAt = 0;
    const children = links.map((link): MainNodeOverviewChild => {
      const { workspaceId, sessionId, binding: linkedBinding } = link;
      const node = nodes.get(workspaceId);
      const read = workspaces.get(workspaceId);
      const data = node?.online ? read?.value : undefined;
      const binding = withObservedTurn(linkedBinding, sessionId, data?.turns);
      let childTarget: MainNodeOverviewChild['target'];
      if (node?.name == null) childTarget = { state: 'missing-workspace' };
      else if (!node.online) childTarget = { state: 'offline' };
      else childTarget = data?.targets[sessionId] ?? { state: read?.error ? 'unavailable' : 'syncing' };
      const activity = mainNodeChildActivity({ binding, target: childTarget });
      const running = activity?.status === 'running' && (binding.state !== 'turn' || binding.managing);
      if (running) runningCount++;
      updatedAt = Math.max(updatedAt, activity?.updatedAt ?? 0);
      let blocker: MainNodeOverviewChild['blocker'];
      if (binding.state === 'turn' && running) {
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
    const active = !parent.archived && mainNodeSessionPresentation(parent, activity).status === 'running';
    const matchedChild = children.some(({ matchesSearch }) => !!matchesSearch);
    if (words.length && (!associations.associationsComplete || children.some(({ target }) => target.state !== 'available')))
      searchIncomplete = true;
    if (!matchedChild && !matches([parent.title, parent.project, target.projectName, parentName, target.workspaceId])) continue;

    counts.all++;
    if (pendingCount) counts.pending++;
    if (active) counts.running++;
    if (parent.archived) counts.archived++;
    if (groups.length >= limit || (filter === 'pending' && !pendingCount) || (filter === 'running' && !active) ||
        (filter === 'archived' && !parent.archived)) continue;
    children.sort((a, b) =>
      Number(!!b.blocker) - Number(!!a.blocker) ||
      (mainNodeChildActivity(b)?.updatedAt ?? 0) - (mainNodeChildActivity(a)?.updatedAt ?? 0),
    );
    groups.push({
      ...associations, parent: { ...parent, executionActivity: activity }, children, active, blocker, pendingCount,
      matchedChild, managedWaiting: managedWaiting && parent.status !== 'running' && parent.status !== 'waiting',
      runningCount,
    });
  }
  return { groups, counts, searchIncomplete };
}

export type MainNodeChildFilter = 'running' | 'ended' | 'all';

export function matchesMainNodeChildFilter(child: MainNodeOverviewChild, filter: MainNodeChildFilter) {
  if (filter === 'all' || child.matchesSearch) return true;
  const status = mainNodeChildActivity(child)?.status;
  return filter === 'running' ? status === 'running' :
    status === 'completed' || status === 'failed' || status === 'interrupted';
}

export function withMainNodeOverviewProgress(
  page: MainNodeOverviewPage,
  progress: WorkspaceData<MainNodeOverviewProgress>,
  source: string,
): MainNodeOverviewPage {
  return { ...page, groups: page.groups.map((group) => {
    const parent = progress.get(source)?.value?.parents[group.parent.id];
    return {
      ...group, progress: parent?.latestActivity?.text, latestProcess: parent?.latestProcess,
      children: group.children.map((child) => {
        const { workspaceId, sessionId, binding, target } = child;
        if (target.state === 'offline' || target.state === 'missing-workspace') return child;
        const workspace = progress.get(workspaceId)?.value;
        if (usesMainNodeSessionActivity(binding)) {
          const sessionProgress = workspace?.sessions?.[sessionId];
          return target.state === 'available' && sessionProgress
            ? { ...child, target: { ...target, session: { ...target.session, ...sessionProgress } } }
            : child;
        }
        const updated = withObservedTurn(binding, sessionId, workspace?.turns);
        return updated === binding ? child : { ...child, binding: updated };
      }),
    };
  }) };
}
