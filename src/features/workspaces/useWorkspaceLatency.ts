import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { WORKSPACE_PING_TIMEOUT_MS, type ManagedWorkspace, type WorkspaceLatency } from '../../workspaces';

type Reading = number | '测量中' | '超时' | '已断开' | '失败' | '需更新服务端';
const browser = 'browser';

async function measure(signal: AbortSignal, workspace?: ManagedWorkspace): Promise<Reading> {
  if (!workspace) {
    const started = performance.now();
    const health = await api<{ ok: boolean; app: string }>('/api/health', { signal });
    const elapsed = performance.now() - started;
    return health.ok && health.app === 'codex-monitor' ? elapsed : '失败';
  }
  const result = await api<WorkspaceLatency>(
    `/api/workspaces/${encodeURIComponent(workspace.id)}/latency`, { signal },
  );
  if (result.connectionId !== workspace.connectionId) return '已断开';
  return Number.isFinite(result.rttMs) && result.rttMs >= 0 ? result.rttMs : '失败';
}

export function useWorkspaceLatency(workspaces: ManagedWorkspace[]) {
  const [readings, setReadings] = useState(new Map<string, Reading>());
  const active = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const requests = active.current;
    return () => {
      for (const request of requests.values()) request.abort();
      requests.clear();
    };
  }, []);
  useEffect(() => {
    const current = new Set(workspaces.filter((item) => item.online).map((item) => item.connectionId));
    current.add(browser);
    for (const [key, request] of active.current) {
      if (current.has(key)) continue;
      active.current.delete(key);
      request.abort();
    }
    setReadings((previous) => {
      const next = new Map([...previous].filter(([key]) => current.has(key)));
      return next.size === previous.size ? previous : next;
    });
  }, [workspaces]);

  async function run(workspace?: ManagedWorkspace) {
    const key = workspace ? workspace.connectionId : browser;
    if (!key || (workspace && !workspace.online) || active.current.has(key)) return;
    const request = new AbortController();
    active.current.set(key, request);
    const display = (value: Reading) => setReadings((previous) => new Map(previous).set(key, value));
    display('测量中');
    const timer = setTimeout(() => request.abort(), workspace ? WORKSPACE_PING_TIMEOUT_MS + 3000 : 5000);
    try {
      const value = await measure(request.signal, workspace);
      if (active.current.get(key) === request) display(value);
    } catch (error) {
      if (active.current.get(key) !== request) return;
      const status = error instanceof ApiError ? error.status : undefined;
      if (request.signal.aborted || status === 504) display('超时');
      else if (workspace && status === 503) display('已断开');
      else display('失败');
    } finally {
      clearTimeout(timer);
      if (active.current.get(key) === request) active.current.delete(key);
    }
  }

  return {
    browser: readings.get(browser),
    measuring: [...readings.values()].includes('测量中'),
    reading: (workspace: ManagedWorkspace) => workspace.connectionId
      ? readings.get(workspace.connectionId) : '需更新服务端' as const,
    run,
    runAll() {
      void run();
      for (const workspace of workspaces) void run(workspace);
    },
  };
}
