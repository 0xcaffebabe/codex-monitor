import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { legacySub2ApiEndpointId } from '../../sub2api-types';
import type {
  Sub2ApiAccountPage,
  Sub2ApiAccountType,
  Sub2ApiCallRecord,
  Sub2ApiKeyUsage,
  Sub2ApiPage,
  Sub2ApiSettings,
  Sub2ApiSnapshotStatus,
  Sub2ApiSummary,
  Sub2ApiSummaryAccount,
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
const awaitingSnapshot = (status: Sub2ApiSnapshotStatus) =>
  !status.collectedAt && !status.collectionError;
const snapshotPollDelay = (data?: Sub2ApiSnapshotStatus) =>
  data && awaitingSnapshot(data) ? 1000 : cachePollMs;
const summaryPollDelay = (data?: Sub2ApiSummary) =>
  data?.endpoints.some(awaitingSnapshot) ? 1000 : cachePollMs;

function useQuery<T>(
  url: string | undefined,
  {
    revision = 0,
    scope = 0,
    pollAfter,
  }: {
    revision?: number;
    scope?: string | number;
    pollAfter?: (data?: T) => number;
  } = {},
) {
  const [result, setResult] = useState<{
    url: string;
    revision: number;
    scope: string | number;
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
    if (!data?.accounts.length) return;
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

function summaryAccountKey(account: Sub2ApiSummaryAccount) {
  return `${account.endpointId}:${account.id}`;
}

export function useSub2ApiSummary(configurationRevision: number, userId: string) {
  const storageKey = `codex-monitor.sub2api.summary-account.${userId}`;
  const [preference, setPreference] = useState(() => {
    try {
      return localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  const [saveFailed, setSaveFailed] = useState(false);
  const selectAccount = (account: Sub2ApiSummaryAccount | null) => {
    const value = account && summaryAccountKey(account);
    setPreference(value);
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
  // A numeric preference from the single-endpoint UI belongs only to the migrated endpoint.
  const accountKey =
    preference &&
    (/^\d+$/.test(preference) ? `${legacySub2ApiEndpointId}:${preference}` : preference);
  const selected = data?.accounts.find((account) => summaryAccountKey(account) === accountKey);
  useEffect(() => {
    if (!accountKey || selected || !data) return;
    const endpoint = data.endpoints.find(({ id }) => id === accountKey.split(':')[0]);
    if (endpoint && (!endpoint.collectedAt || endpoint.collectionError)) return;
    setPreference(null);
    try {
      if (localStorage.getItem(storageKey) === preference) localStorage.removeItem(storageKey);
      setSaveFailed(false);
    } catch {
      setSaveFailed(true);
    }
  }, [accountKey, preference, selected, data, storageKey]);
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
  const [selectedId, setSelectedId] = useState('');
  const [selectionRevision, setSelectionRevision] = useState(0);
  const [refreshState, setRefreshState] = useState<{ scope: string; error?: string }>();
  const refreshRequest = useRef<AbortController | null>(null);
  const scope = revision + settingsChanges;
  const settings = useQuery<Sub2ApiSettings>('/api/sub2api/settings', {
    revision: refreshCount,
    scope,
    pollAfter: settingsPollDelay,
  });
  const endpoints = settings.data?.endpoints ?? [];
  const endpoint = endpoints.find(({ id }) => id === selectedId) ?? endpoints[0];
  const queryScope = `${scope}:${selectionRevision}:${endpoint?.version ?? ''}`;
  const queryOptions = { revision: refreshCount, scope: queryScope };
  const currentRefresh = refreshState?.scope === queryScope ? refreshState : undefined;
  useEffect(
    () => () => {
      refreshRequest.current?.abort();
      refreshRequest.current = null;
    },
    [queryScope],
  );
  const params = new URLSearchParams({ page: String(page) });
  if (endpoint) params.set('endpointId', endpoint.id);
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
  const query = endpoint ? `/api/sub2api/${view}?${params}` : undefined;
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
  const busy = settings.busy || result.busy || (!!currentRefresh && !currentRefresh.error);
  const error = settings.error || result.error || currentRefresh?.error;
  const nextPage = !!result.data && page * result.data.pageSize < result.data.total;
  const reread = () => setRefreshCount((value) => value + 1);

  async function refresh() {
    if (view !== 'accounts' || !endpoint) {
      setRefreshState(undefined);
      reread();
      return;
    }
    if (refreshRequest.current) return;
    const request = new AbortController();
    refreshRequest.current = request;
    setRefreshState({ scope: queryScope });
    try {
      await api(`/api/sub2api/refresh?endpointId=${endpoint.id}`, {
        method: 'POST',
        signal: request.signal,
      });
      if (!request.signal.aborted) {
        setRefreshState(undefined);
        reread();
      }
    } catch (error) {
      if (!request.signal.aborted)
        setRefreshState({ scope: queryScope, error: (error as Error).message });
    } finally {
      if (refreshRequest.current === request) refreshRequest.current = null;
    }
  }

  function show(next: Sub2ApiView) {
    if (next === view) return;
    setRefreshState(undefined);
    setView(next);
    setPage(1);
    setDraftSearch('');
    setSearch('');
  }

  function selectEndpoint(id: string) {
    if (id === endpoint?.id) return;
    setSelectedId(id);
    setSelectionRevision((value) => value + 1);
    setPage(1);
    setDraftSearch('');
    setSearch('');
    setCallFilters(({ startDate, endDate }) => ({
      ...defaultCallRecordFilters(),
      startDate,
      endDate,
    }));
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
    endpoints,
    endpoint,
    selectEndpoint,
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
