import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import {
  MAIN_NODE_OVERVIEW_PROGRESS_BATCH_SIZE,
  type MainNodeOverviewBase,
  type MainNodeOverviewFilter,
  type MainNodeOverviewPage,
  type MainNodeOverviewProgress,
  type MainNodeOverviewWorkspace,
  type MainNodeTarget,
} from '../../control-types';
import type { User } from '../../types';
import { mainNodeOverviewPage, withMainNodeOverviewProgress } from './main-node-overview-model';
import type { ExecutionSelection } from './useMainNodeExecutions';

const pageSize = 20;
const refreshInterval = 5000;

type WorkspaceRequest = { key: string; parents?: string[]; standalone?: string[]; snapshot?: string };
type WorkspaceRead<T> = { value?: T; valueKey?: string; snapshot?: string; error?: string; busy?: boolean };
type WorkspaceSlot<T> = { request: WorkspaceRequest; read: WorkspaceRead<T>; pending?: AbortController };

function discardCachedData(failure: unknown) {
  return failure instanceof ApiError && [401, 403, 409].includes(failure.status);
}

function readWorkspace(url: string, snapshot: string, _request: WorkspaceRequest, signal: AbortSignal) {
  return api<MainNodeOverviewWorkspace>(url + '?snapshot=' + snapshot, { signal });
}

async function readProgress(url: string, snapshot: string, request: WorkspaceRequest, signal: AbortSignal) {
  const result = { parents: {}, sessions: {} };
  const { parents = [], standalone = [] } = request;
  const size = MAIN_NODE_OVERVIEW_PROGRESS_BATCH_SIZE;
  for (let offset = 0; offset < parents.length + standalone.length; offset += size) {
    const batch = standalone.slice(Math.max(0, offset - parents.length), Math.max(0, offset + size - parents.length));
    const part = await api<MainNodeOverviewProgress>(url + '/progress', {
      method: 'POST', signal,
      body: JSON.stringify({ snapshot: request.snapshot ?? snapshot, parents: parents.slice(offset, offset + size),
        standalone: batch.length ? batch : undefined }),
    });
    Object.assign(result.parents, part.parents);
    Object.assign(result.sessions, part.sessions);
  }
  return result;
}

function useOverviewWorkspaceReads<T>(
  scope: string, url: string, snapshotId: string | undefined, requests: ReadonlyMap<string, WorkspaceRequest>,
  fetchWorkspace: (url: string, snapshot: string, request: WorkspaceRequest, signal: AbortSignal) => Promise<T>,
) {
  const [state, setState] = useState<{ scope: string; reads: Map<string, WorkspaceRead<T>> }>();
  const reader = useRef<{
    sync: (snapshot: string | undefined, requests: ReadonlyMap<string, WorkspaceRequest>) => void;
    refresh: (workspaceId?: string) => void;
  }>(null);

  useEffect(() => {
    const slots = new Map<string, WorkspaceSlot<T>>();
    let snapshot: string | undefined;
    function publish() {
      setState({ scope, reads: new Map([...slots].map(([id, slot]) => [id, slot.read])) });
    }
    async function request(id: string, slot: WorkspaceSlot<T>) {
      if (!snapshot || slot.pending) return;
      const current = new AbortController();
      slot.pending = current;
      slot.read = { ...slot.read, busy: true };
      publish();
      try {
        const signal = AbortSignal.any([current.signal, AbortSignal.timeout(10000)]);
        const requestedSnapshot = snapshot;
        const result = await fetchWorkspace(url + '/workspaces/' + encodeURIComponent(id), requestedSnapshot, slot.request, signal);
        if (!current.signal.aborted) slot.read = { value: result, valueKey: slot.request.key, snapshot: requestedSnapshot };
      } catch (failure) {
        if (!current.signal.aborted) {
          const error = failure as Error;
          slot.read = {
            ...(discardCachedData(failure) ? {} : slot.read), busy: false,
            error: error.name === 'TimeoutError' ? '工作空间读取超时。' : error.message,
          };
        }
      } finally {
        if (!current.signal.aborted) {
          slot.pending = undefined;
          publish();
        }
      }
    }
    function refresh(workspaceId?: string) {
      for (const [id, slot] of slots) {
        if (!workspaceId || id === workspaceId) void request(id, slot);
      }
    }
    function sync(next: string | undefined, desired: ReadonlyMap<string, WorkspaceRequest>) {
      const resumed = !snapshot && !!next;
      snapshot = next;
      if (!next) {
        let changed = false;
        for (const slot of slots.values()) {
          if (!slot.pending) continue;
          slot.pending.abort();
          slot.pending = undefined;
          slot.read = { ...slot.read, busy: false };
          changed = true;
        }
        if (changed) publish();
        return;
      }
      let removed = false;
      for (const [id, slot] of slots) {
        if (desired.has(id)) continue;
        slot.pending?.abort();
        slots.delete(id);
        removed = true;
      }
      if (removed) publish();
      for (const [id, wanted] of desired) {
        const previous = slots.get(id);
        if (previous?.request.key === wanted.key) {
          previous.request = wanted;
          continue;
        }
        previous?.pending?.abort();
        const slot = { request: wanted, read: { ...previous?.read, error: undefined } };
        slots.set(id, slot);
        void request(id, slot);
      }
      if (resumed) refresh();
    }
    function whenVisible() {
      if (!document.hidden) refresh();
    }
    reader.current = { sync, refresh };
    const timer = setInterval(whenVisible, refreshInterval);
    document.addEventListener('visibilitychange', whenVisible);
    return () => {
      for (const slot of slots.values()) slot.pending?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', whenVisible);
      reader.current = null;
    };
  }, [scope, url, fetchWorkspace]);

  useEffect(() => {
    reader.current?.sync(snapshotId, requests);
  }, [scope, url, snapshotId, requests]);

  const empty = useMemo(() => new Map<string, WorkspaceRead<T>>(), []);
  return { reads: state?.scope === scope ? state.reads : empty, refresh: (id?: string) => reader.current?.refresh(id) };
}

function visibleProgressRequests(
  page: MainNodeOverviewPage | undefined, source: string, workspaces: ReadonlyMap<string, WorkspaceRequest>,
  reads: ReadonlyMap<string, WorkspaceRead<MainNodeOverviewWorkspace>>,
) {
  const byWorkspace = new Map<string, { parents: Set<string>; sessions: Set<string>; standalone: string[] }>();
  function add(workspaceId: string, parentId: string | undefined, session?: string) {
    if (!workspaces.has(workspaceId)) return;
    const entry = byWorkspace.get(workspaceId) ?? { parents: new Set<string>(), sessions: new Set<string>(), standalone: [] as string[] };
    if (parentId) entry.parents.add(parentId);
    if (session && parentId) entry.sessions.add(session);
    else if (session) entry.standalone.push(session);
    byWorkspace.set(workspaceId, entry);
  }
  for (const row of page?.groups ?? []) {
    if ('session' in row) {
      if (reads.get(row.workspaceId)?.valueKey === workspaces.get(row.workspaceId)?.key)
        add(row.workspaceId, undefined, row.session.id);
      continue;
    }
    const { parent, children } = row;
    add(source, parent.id);
    for (const { workspaceId, sessionId } of children) add(workspaceId, parent.id, sessionId);
  }
  return new Map([...byWorkspace].map(([id, entry]) => {
    const parents = [...entry.parents].sort();
    const standalone = entry.standalone.sort();
    const snapshot = standalone.length ? reads.get(id)?.snapshot : undefined;
    return [id, { key: JSON.stringify([workspaces.get(id)?.key, parents, [...entry.sessions].sort(), standalone]), parents, standalone, snapshot }];
  }));
}

export function useMainNodeOverview(target: MainNodeTarget, user: User, online: boolean, enabled: boolean) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<MainNodeOverviewFilter>('all');
  const [limit, setLimit] = useState(pageSize);
  const [read, setRead] = useState<{ scope: string; base?: MainNodeOverviewBase; error?: string }>();
  const refreshRef = useRef<() => void>(() => {});
  const term = search.trim();
  const scope = JSON.stringify([target.revision, user.id, user.role, term, filter]);
  const url = `/api/main-node/${target.revision}/overview`;
  const active = enabled && term === query;

  useEffect(() => {
    const timer = setTimeout(() => setQuery(term), 250);
    return () => clearTimeout(timer);
  }, [term]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let busy = false;
    const readBase = async () => {
      if (busy) return;
      busy = true;
      try {
        const base = await api<MainNodeOverviewBase>(url, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18000)]),
        });
        if (!controller.signal.aborted) setRead({ scope, base });
      } catch (failure) {
        if (!controller.signal.aborted) setRead((previous) => ({
          scope, base: previous?.scope === scope && !discardCachedData(failure) ? previous.base : undefined,
          error: (failure as Error).message,
        }));
      } finally {
        busy = false;
      }
    };
    function whenVisible() {
      if (!document.hidden) void readBase();
    }
    refreshRef.current = () => void readBase();
    void readBase();
    const timer = setInterval(whenVisible, refreshInterval);
    document.addEventListener('visibilitychange', whenVisible);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', whenVisible);
      refreshRef.current = () => {};
    };
  }, [active, online, url, scope]);

  const current = read?.scope === scope ? read : undefined;
  const base = current?.base;
  const snapshot = active ? base?.snapshot : undefined;
  const workspaceRequests = useMemo(() => new Map(base?.workspaces
    .filter((node) => node.name != null).map(({ id, lookupKey, online }) => [id, { key: `${online}:${lookupKey}` }])), [base]);
  const data = useOverviewWorkspaceReads(scope, url, snapshot, workspaceRequests, readWorkspace);
  const rows = useMemo(() => base && mainNodeOverviewPage(base, data.reads, target, query, filter, limit),
    [base, data.reads, target, query, filter, limit]);
  const progressRequests = useMemo(() => visibleProgressRequests(rows, target.workspaceId, workspaceRequests, data.reads),
    [rows, target.workspaceId, workspaceRequests, data.reads]);
  const progress = useOverviewWorkspaceReads(scope, url, snapshot, progressRequests, readProgress);
  const page = useMemo(() => rows && withMainNodeOverviewProgress(rows, progress.reads, target.workspaceId),
    [rows, progress.reads, target.workspaceId]);

  let syncing = false;
  let countsIncomplete = false;
  const workspaceIssues = base?.workspaces.flatMap(({ id, name, online }) => {
    const summary = data.reads.get(id);
    const details = progress.reads.get(id);
    const failure = summary?.error ?? details?.error;
    const summaryPending = online && !summary?.error && summary?.valueKey !== workspaceRequests.get(id)?.key;
    const progressKey = progressRequests.get(id)?.key;
    countsIncomplete ||= !online || summaryPending || !!summary?.error;
    syncing ||= summaryPending;
    const loading = active && ((summaryPending && !summary?.value) ||
      (online && progressKey !== undefined && !details?.error && !details?.value));
    if (!online || failure || loading) return [{
      id, name: name ?? id, online, failure: online ? failure : name ? '目标节点离线' : '目标工作空间不可用',
      retrying: (!summary?.error || !!summary.busy) && (!details?.error || !!details.busy),
    }];
    return [];
  }) ?? [];

  return {
    search, filter, limit, page, workspaceIssues, countsIncomplete, syncing,
    findParent: (id: string) => base?.groups.find(({ parent }) => parent.id === id)?.parent,
    findParentChildren: (id: string) => {
      const entry = base?.groups.find(({ parent }) => parent.id === id);
      if (!base || !entry) return;
      const { groups } = mainNodeOverviewPage({ ...base, groups: [entry] }, data.reads, target, '', 'all', 1, false);
      return groups[0] && 'parent' in groups[0] ? groups[0].children : undefined;
    },
    error: online ? current?.error : '主节点离线，暂无法更新会话。',
    busy: enabled && online && !current,
    refresh: () => {
      refreshRef.current();
      data.refresh();
      progress.refresh();
    },
    retryWorkspace: (id: string) => {
      if (data.reads.get(id)?.error) data.refresh(id);
      if (progress.reads.get(id)?.error) progress.refresh(id);
    },
    setSearch: (value: string) => {
      setSearch(value.slice(0, 200));
      setLimit(pageSize);
    },
    setFilter: (value: MainNodeOverviewFilter) => {
      setFilter(value);
      setLimit(pageSize);
    },
    loadMore: () => setLimit((value) => value + pageSize),
  };
}

export type OverviewSelection = Omit<ExecutionSelection, 'binding'> & {
  parentId?: string;
  execution?: Pick<ExecutionSelection, 'binding'>;
  focus?: { eventId: string };
};

export function useOverviewSelection(revision: string, mobile: boolean, linked?: OverviewSelection) {
  function readHistory(): OverviewSelection | undefined {
    const entry = history.state?.mainNodeOverviewDetail;
    return entry?.revision === revision ? entry.selection : undefined;
  }
  const [fromHistory, setFromHistory] = useState(readHistory);
  const [desktopSelection, setDesktopSelection] = useState<OverviewSelection | undefined>(
    () => history.state?.openedFromMainNode ? undefined : linked,
  );
  useEffect(() => {
    function restore() {
      const entry = history.state?.mainNodeOverviewDetail;
      setFromHistory(entry?.revision === revision ? entry.selection : undefined);
    }
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [revision]);
  return {
    selection: fromHistory ?? desktopSelection,
    select: (selection: OverviewSelection) => {
      if (mobile || fromHistory) {
        const state = { ...history.state, mainNodeOverviewDetail: { revision, selection } };
        if (fromHistory) history.replaceState(state, '');
        else history.pushState(state, '');
        setDesktopSelection(undefined);
        setFromHistory(selection);
      } else {
        setDesktopSelection(selection);
      }
    },
    clear: () => {
      if (fromHistory) history.back();
      else setDesktopSelection(undefined);
    },
  };
}
