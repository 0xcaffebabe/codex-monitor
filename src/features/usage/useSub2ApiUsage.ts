import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import type {
  Sub2ApiAccountPage,
  Sub2ApiAccountType,
  Sub2ApiCallRecord,
  Sub2ApiKeyUsage,
  Sub2ApiPage,
  Sub2ApiSettings,
  Sub2ApiSnapshotStatus,
  Sub2ApiSummary,
} from '../../sub2api-types';
import { dateKey } from './format';

export type Sub2ApiView = 'accounts' | 'keys' | 'calls';

export function defaultCallRecordFilters() {
  const today = dateKey(new Date());
  return {
    startDate: today,
    endDate: today,
    apiKey: '',
    model: '',
    requestType: '',
    billingMode: '',
    billingType: '',
    userId: '',
    accountId: '',
    groupId: '',
  };
}

export type CallRecordFilters = ReturnType<typeof defaultCallRecordFilters>;

const cachePollMs = 15_000;
const settingsPollDelay = () => cachePollMs;
const snapshotPollDelay = (data?: Sub2ApiSnapshotStatus) =>
  data && !data.collectedAt && !data.collectionError ? 1000 : cachePollMs;
const summaryPollDelay = (data?: Sub2ApiSummary) =>
  data?.configured ? snapshotPollDelay(data) : cachePollMs;

function useQuery<T>(
  url: string | undefined,
  {
    revision = 0,
    scope = 0,
    pollAfter,
  }: {
    revision?: number;
    scope?: number;
    pollAfter?: (data?: T) => number;
  } = {},
) {
  const [result, setResult] = useState<{
    url: string;
    revision: number;
    scope: number;
    data?: T;
    error?: string;
  }>();
  useEffect(() => {
    if (!url) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      let data: T | undefined;
      try {
        data = await api<T>(url, { signal: abort.signal });
        if (!abort.signal.aborted) setResult({ url, revision, scope, data });
      } catch (error) {
        if (!abort.signal.aborted)
          setResult({ url, revision, scope, error: (error as Error).message });
      } finally {
        if (pollAfter && !abort.signal.aborted) timer = setTimeout(load, pollAfter(data));
      }
    };
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [url, revision, scope, pollAfter]);
  const current = result?.url === url && result?.scope === scope ? result : undefined;
  const busy = !!url && current?.revision !== revision;
  return { data: current?.data, error: busy ? undefined : current?.error, busy };
}

function useResetClock(data?: Sub2ApiSummary) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!data?.collectedAt) return;
    const resets = data.accounts.flatMap(({ resetAtMs }) => [
      resetAtMs?.fiveHour,
      resetAtMs?.sevenDay,
    ]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const current = Date.now();
      setNow(current);
      let next = Infinity;
      for (const reset of resets) {
        if (reset != null && reset > current) {
          next = Math.min(next, (reset - current) % 60_000 || 60_000);
        }
      }
      if (Number.isFinite(next)) timer = setTimeout(tick, next);
    };
    tick();
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [data]);
  return now;
}

export function useSub2ApiSummary(configurationRevision: number, userId: string) {
  const storageKey = `codex-monitor.sub2api.summary-account.${userId}`;
  const [accountId, setAccountId] = useState(() => {
    try {
      return localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  const [saveFailed, setSaveFailed] = useState(false);
  const selectAccount = (id: number | null) => {
    const value = id === null ? null : String(id);
    setAccountId(value);
    try {
      if (value === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, value);
      setSaveFailed(false);
    } catch {
      setSaveFailed(true);
    }
  };
  const [revision, setRevision] = useState(0);
  const summary = useQuery<Sub2ApiSummary>('/api/sub2api/summary', {
    revision,
    scope: configurationRevision,
    pollAfter: summaryPollDelay,
  });
  const { data } = summary;
  const now = useResetClock(data);
  const selected = data?.accounts.find((account) => String(account.id) === accountId);
  useEffect(() => {
    if (accountId === null || selected || !data?.collectedAt || data.collectionError) return;
    setAccountId(null);
    try {
      if (localStorage.getItem(storageKey) === accountId) localStorage.removeItem(storageKey);
      setSaveFailed(false);
    } catch {
      setSaveFailed(true);
    }
  }, [accountId, selected, data, storageKey]);
  return {
    ...summary,
    now,
    selected,
    selectAccount,
    saveFailed,
    reread: () => setRevision((value) => value + 1),
  };
}

export function useSub2ApiUsage(revision = 0) {
  const [view, setView] = useState<Sub2ApiView>('accounts');
  const [page, setPage] = useState(1);
  const [draftSearch, setDraftSearch] = useState('');
  const [search, setSearch] = useState('');
  const [accountType, setAccountType] = useState<Sub2ApiAccountType>('oauth');
  const [days, setDays] = useState('7');
  const [callFilters, setCallFilters] = useState(defaultCallRecordFilters);
  const [refreshCount, setRefreshCount] = useState(0);
  const [settingsChanges, setSettingsChanges] = useState(0);
  const [collecting, setCollecting] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const refreshRequest = useRef<AbortController | null>(null);
  useEffect(() => () => refreshRequest.current?.abort(), []);
  const scope = revision + settingsChanges;
  const queryOptions = { revision: refreshCount, scope };
  const settings = useQuery<Sub2ApiSettings>('/api/sub2api/settings', {
    ...queryOptions,
    pollAfter: settingsPollDelay,
  });
  const configured = settings.data?.configured;
  const params = new URLSearchParams({ page: String(page) });
  if (view === 'calls') {
    for (const [key, value] of Object.entries(callFilters)) {
      if (value) params.set(key, value);
    }
  } else params.set('search', search);

  if (view === 'accounts') params.set('type', accountType);
  if (view === 'keys') {
    const end = new Date();
    const start = new Date(end);
    start.setDate(end.getDate() - Number(days) + 1);
    params.set('startDate', dateKey(start));
    params.set('endDate', dateKey(end));
  }
  if (view !== 'accounts') params.set('timezone', Intl.DateTimeFormat().resolvedOptions().timeZone);
  const query = configured ? `/api/sub2api/${view}?${params}` : undefined;
  const accounts = useQuery<Sub2ApiAccountPage>(view === 'accounts' ? query : undefined, {
    ...queryOptions,
    pollAfter: snapshotPollDelay,
  });
  const keys = useQuery<Sub2ApiPage<Sub2ApiKeyUsage>>(
    view === 'keys' ? query : undefined,
    queryOptions,
  );
  const calls = useQuery<Sub2ApiPage<Sub2ApiCallRecord>>(
    view === 'calls' ? query : undefined,
    queryOptions,
  );
  const result = { accounts, keys, calls }[view];
  const busy = settings.busy || result.busy || collecting;
  const error = settings.error || result.error || refreshError;
  const nextPage = !!result.data && page * result.data.pageSize < result.data.total;
  const reread = () => setRefreshCount((value) => value + 1);

  async function refresh() {
    setRefreshError('');
    if (view !== 'accounts' || !configured) {
      reread();
      return;
    }
    if (refreshRequest.current) return;
    const request = new AbortController();
    refreshRequest.current = request;
    setCollecting(true);
    try {
      await api('/api/sub2api/refresh', { method: 'POST', signal: request.signal });
    } catch (error) {
      if (!request.signal.aborted) setRefreshError((error as Error).message);
    } finally {
      refreshRequest.current = null;
      if (!request.signal.aborted) {
        setCollecting(false);
        reread();
      }
    }
  }

  function show(next: Sub2ApiView) {
    if (next === view) return;
    setRefreshError('');
    setView(next);
    setPage(1);
    setDraftSearch('');
    setSearch('');
  }

  function submitSearch() {
    const nextSearch = draftSearch.trim();
    if (page === 1 && search === nextSearch && result.error) {
      reread();
      return;
    }
    setPage(1);
    setSearch(nextSearch);
  }

  function selectAccountType(value: Sub2ApiAccountType) {
    setPage(1);
    setAccountType(value);
  }

  function selectDays(value: string) {
    setPage(1);
    setDays(value);
  }

  function applyCallFilters(filters: CallRecordFilters) {
    setCallFilters(filters);
    setPage(1);
    reread();
  }

  return {
    view,
    page,
    draftSearch,
    setDraftSearch,
    accountType,
    days,
    callFilters,
    settings,
    configured,
    accounts,
    keys,
    calls,
    result,
    busy,
    error,
    nextPage,
    show,
    refresh,
    configurationChanged: () => setSettingsChanges((value) => value + 1),
    submitSearch,
    selectAccountType,
    selectDays,
    applyCallFilters,
    previous: () => setPage(page - 1),
    next: () => setPage(page + 1),
  };
}
