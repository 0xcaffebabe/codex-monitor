import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import type { MainNodeOverviewFilter, MainNodeOverviewPage } from '../../control-types';
import type { TimelineAnchor } from '../../types';
import type { ExecutionSelection } from './useMainNodeExecutions';

const pageSize = 20;

export function useMainNodeOverview(revision: string, online: boolean, enabled: boolean) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<MainNodeOverviewFilter>('all');
  const [limit, setLimit] = useState(pageSize);
  const [read, setRead] = useState<{ key: string; page?: MainNodeOverviewPage; error?: string }>();
  const refreshRef = useRef<() => void>(() => {});
  const refresh = useCallback(() => refreshRef.current(), []);
  const term = search.trim();
  const key = JSON.stringify([revision, query, filter]);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(term), 250);
    return () => clearTimeout(timer);
  }, [term]);

  useEffect(() => {
    if (!online || !enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let busy = false;
    const readPage = async () => {
      if (busy) return;
      busy = true;
      clearTimeout(timer);
      try {
        const params = new URLSearchParams({ q: query, filter, limit: String(limit) });
        const page = await api<MainNodeOverviewPage>(`/api/main-node/${revision}/overview?${params}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18000)]),
        });
        if (!controller.signal.aborted) setRead({ key, page });
      } catch (failure) {
        if (!controller.signal.aborted)
          setRead((previous) => ({ key, page: previous?.key === key ? previous.page : undefined, error: (failure as Error).message }));
      } finally {
        busy = false;
        if (!controller.signal.aborted) timer = setTimeout(whenVisible, 5000);
      }
    };
    function whenVisible() {
      if (!document.hidden) void readPage();
    }
    refreshRef.current = () => void readPage();
    void readPage();
    document.addEventListener('visibilitychange', whenVisible);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', whenVisible);
      refreshRef.current = () => {};
    };
  }, [enabled, online, revision, query, filter, limit, key]);
  const current = term === query && read?.key === key ? read : undefined;
  const page = current?.page;
  const error = online ? current?.error : '主节点离线，暂无法更新会话。';
  return {
    search, filter, page, error, refresh,
    busy: online && !current,
    loadingMore: online && !error && !!page && page.groups.length < Math.min(limit, page.counts[filter]),
    setSearch: (value: string) => {
      setSearch(value.slice(0, 200));
      setLimit(pageSize);
    },
    setFilter: (value: MainNodeOverviewFilter) => {
      setFilter(value);
      setLimit(pageSize);
    },
    loadMore: () => setLimit((value) => Math.min(100100, value + pageSize)),
  };
}

export type OverviewSelection = ExecutionSelection & {
  parentId: string;
  focus?: TimelineAnchor;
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
