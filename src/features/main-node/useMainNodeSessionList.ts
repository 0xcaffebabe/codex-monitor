import { useEffect, useMemo, useRef, useState } from 'react';
import type { MainNodeSettings } from '../../control-types';
import { sessionRows, type WorkspaceSession } from '../workspace/session-list-model';
import { useSessionList } from '../workspace/useSessionList';

type Workspace = MainNodeSettings['workspace'];
type SessionFilter = 'all' | 'running' | 'archived';
type Snapshot = { key: string; sessions: WorkspaceSession[]; total: number };

function useScopedSessions(
  projectPath: string,
  workspace: Workspace,
  query: string,
  filter: SessionFilter,
  enabled: boolean,
) {
  const workspaces = useMemo(() => (workspace ? [workspace] : []), [workspace]);
  const { sessions, total, error, pendingWorkspaceNames, listBusy, loadList } = useSessionList({
    query,
    project: projectPath,
    tab: filter,
    archived: filter === 'all' ? 'all' : undefined,
    subagents: false,
    pendingApprovals: workspace?.approvalStatus,
    workspaces,
    enabled,
  });
  const key = JSON.stringify([workspace?.id, projectPath, query, filter]);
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
  projectPath: string,
  workspace: Workspace,
  creating: boolean,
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
  const history = useScopedSessions(projectPath, workspace, '', 'all', !filtered || creating);
  const matches = useScopedSessions(projectPath, workspace, query, filter, filtered && !debouncing);
  const visible = filtered ? matches : history;
  return {
    ...visible,
    busy: visible.busy || (!!workspace?.online && debouncing),
    rows: sessionRows(visible.sessions, 'time'),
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
