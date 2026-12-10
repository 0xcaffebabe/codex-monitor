import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { mainNodeSessionPresentation, type MainNodeSession, type MainNodeSettings } from '../../control-types';
import { sessionRows, type WorkspaceSession } from '../workspace/session-list-model';
import { useSessionList } from '../workspace/useSessionList';

type Workspace = MainNodeSettings['workspace'];
type SessionFilter = 'all' | 'running' | 'archived';
type Snapshot = { key: string; sessions: WorkspaceSession<MainNodeSession>[]; total: number };

function useProjectSessions(
  target: MainNodeSettings['target'] | undefined,
  workspace: Workspace,
  query: string,
  filter: SessionFilter,
  enabled: boolean,
) {
  const revision = target?.revision;
  const workspaces = useMemo(() => (workspace ? [workspace] : []), [workspace]);
  const readOrderedSessions = useCallback((query: string, limit: number, signal: AbortSignal) => {
    const params = new URLSearchParams(query);
    params.set('limit', String(limit));
    return api<{ sessions: MainNodeSession[]; total: number }>(
      `/api/main-node/${revision}/sessions?${params}`, { signal },
    );
  }, [revision]);
  return useSessionList<MainNodeSession>({
    query,
    project: target?.projectPath ?? '',
    tab: filter,
    archived: filter === 'all' ? 'all' : undefined,
    subagents: false,
    pendingApprovals: workspace?.approvalStatus,
    workspaces,
    enabled: enabled && !!target,
    readOrderedSessions,
  });
}

function useScopedSessions(
  target: NonNullable<MainNodeSettings['target']>,
  workspace: Workspace,
  query: string,
  filter: SessionFilter,
  enabled: boolean,
) {
  const { sessions, total, error, pendingWorkspaceNames, listBusy, loadList } =
    useProjectSessions(target, workspace, query, filter, enabled);
  const key = JSON.stringify([workspace?.id, target.revision, query, filter]);
  const fresh = enabled && !!workspace?.online && !error && !pendingWorkspaceNames.length;
  const lastRead = useRef<Snapshot | undefined>(undefined);
  useEffect(() => {
    if (fresh) lastRead.current = { key, sessions, total };
  }, [fresh, key, sessions, total]);
  // A disconnected node can only show results from a successful read for these exact filters.
  const cached = lastRead.current?.key === key ? lastRead.current : undefined;
  return {
    sessions: fresh ? sessions : (cached?.sessions ?? []),
    total: fresh ? total : cached?.total,
    cached: !fresh && !!cached,
    busy: enabled && listBusy,
    error: enabled ? error : '',
    loadList,
  };
}

export function useMainNodeSessionList(
  target: NonNullable<MainNodeSettings['target']>,
  workspace: Workspace,
  creating: boolean,
  enabled = true,
) {
  const [search, setSearch] = useState('');
  const [settledQuery, setSettledQuery] = useState('');
  const [filter, setFilter] = useState<SessionFilter>('all');
  const query = search.trim();
  const debouncing = !!query && query !== settledQuery;
  useEffect(() => {
    const timer = setTimeout(() => setSettledQuery(query), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const filtered = !!query || filter !== 'all';
  // The composer's Git branch warning uses the project list without the browser's filters.
  const history = useScopedSessions(target, workspace, '', 'all', enabled && (!filtered || creating));
  const matches = useScopedSessions(target, workspace, query, filter, enabled && filtered && !debouncing);
  const visible = filtered ? matches : history;
  return {
    ...visible,
    busy: visible.busy || (!!workspace?.online && debouncing),
    rows: sessionRows(
      visible.sessions.map((session) => mainNodeSessionPresentation(session, session.executionActivity)),
      'time', undefined, (session) => session.status === 'running',
    ),
    search,
    query,
    setSearch,
    filter,
    setFilter,
    activeSessions: history.sessions.filter(
      ({ status }) => status === 'running' || status === 'waiting',
    ),
    reloadAfterCreation: () => {
      setSearch('');
      setFilter('all');
      void history.loadList(false, true);
    },
  };
}

export function useMainNodeRunningSessions(
  target: MainNodeSettings['target'] | undefined,
  workspace: MainNodeSettings['workspace'],
  enabled: boolean,
) {
  const list = useProjectSessions(target, workspace, '', 'running', enabled);
  return {
    ...list,
    sessions: list.sessions.map((session) => mainNodeSessionPresentation(session, session.executionActivity)),
  };
}

export function useLinkedRunningMainNodeSession(
  target: NonNullable<MainNodeSettings['target']>,
  workspace: Workspace,
  sessionId: string | undefined,
) {
  const { sessions, listBusy, workspaceTotals } = useProjectSessions(
    target, workspace, sessionId ?? '', 'running', !!sessionId,
  );
  const session = sessions.find(({ id }) => id === sessionId);
  return {
    session: session && mainNodeSessionPresentation(session, session.executionActivity),
    busy: listBusy,
    loaded: !!workspace && workspaceTotals.has(workspace.id),
  };
}
