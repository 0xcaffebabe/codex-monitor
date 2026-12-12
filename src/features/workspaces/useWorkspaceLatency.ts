import { useEffect, useRef, useState } from 'react';
import { api, ApiError, stream } from '../../api';
import {
  WORKSPACE_PING_LIMIT_MS, WORKSPACE_PING_TIMEOUT_MS,
  type ManagedWorkspace, type WorkspaceProbe,
} from '../../workspaces';

type Reading = { value: number | string; busy?: boolean; sample?: WorkspaceProbe };
const browser = 'browser';
const measuring: Reading = { value: '测量中', busy: true };

function reading(sample: WorkspaceProbe): Reading {
  switch (sample.state) {
    case 'pong':
      if (sample.elapsedMs == null || !Number.isFinite(sample.elapsedMs) || sample.elapsedMs < 0) break;
      return { value: sample.elapsedMs, sample };
    case 'slow': return { value: `WS 等待超过 ${WORKSPACE_PING_TIMEOUT_MS / 1000} 秒`, busy: true, sample };
    case 'timeout': return { value: `WS 超时 ${WORKSPACE_PING_LIMIT_MS / 1000} 秒`, sample };
    case 'offline': return { value: '已断开' };
    case 'busy': return { value: '测量繁忙' };
    case 'failed': return { value: 'Ping 发送失败' };
  }
  return { value: '结果无效' };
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
    const removed = new Set<AbortController>();
    for (const [key, request] of active.current) {
      if (current.has(key)) continue;
      active.current.delete(key);
      removed.add(request);
    }
    for (const request of active.current.values()) removed.delete(request);
    for (const request of removed) request.abort();
    setReadings((previous) => {
      const next = new Map([...previous].filter(([key]) => current.has(key)));
      return next.size === previous.size ? previous : next;
    });
  }, [workspaces]);

  function display(key: string, value: Reading) {
    setReadings((previous) => new Map(previous).set(key, value));
  }

  async function measureBrowser() {
    if (active.current.has(browser)) return;
    const request = new AbortController();
    active.current.set(browser, request);
    display(browser, measuring);
    const timer = setTimeout(() => request.abort(), 5000);
    const started = performance.now();
    try {
      const health = await api<{ ok: boolean; app: string }>('/api/health', { signal: request.signal });
      const elapsed = performance.now() - started;
      if (active.current.has(browser))
        display(browser, { value: health.ok && health.app === 'codex-monitor' ? elapsed : 'HTTP 响应无效' });
    } catch (error) {
      if (active.current.has(browser)) display(browser, { value: request.signal.aborted
        ? 'HTTP 超时 5 秒' : error instanceof ApiError ? `HTTP ${error.status}` : 'HTTP 失败' });
    } finally {
      clearTimeout(timer);
      active.current.delete(browser);
    }
  }

  async function run(targets: ManagedWorkspace[]) {
    const request = new AbortController();
    const keys: string[] = [];
    for (const { online, connectionId } of targets) {
      if (!online || !connectionId || active.current.has(connectionId)) continue;
      keys.push(connectionId);
      active.current.set(connectionId, request);
      display(connectionId, measuring);
    }
    if (!keys.length) return;
    let ready = false;
    let failure = 'HTTP 结果流中断';
    let timer = setTimeout(() => request.abort(), 8000);
    try {
      await stream(`/api/workspaces/latency/stream?connections=${keys.join(',')}`, (event, data) => {
        if (event === 'ready' && !ready) {
          ready = true;
          clearTimeout(timer);
          timer = setTimeout(() => request.abort(), WORKSPACE_PING_LIMIT_MS + 3000);
        } else if (event === 'forbidden') {
          failure = '权限已失效';
        } else if (event === 'probe' && ready && data) {
          const sample: WorkspaceProbe = JSON.parse(data);
          const key = sample.connectionId;
          if (active.current.get(key) !== request) return;
          const result = reading(sample);
          display(key, result);
          if (!result.busy) active.current.delete(key);
          if (!keys.some((id) => active.current.get(id) === request)) request.abort();
        }
      }, request.signal);
    } catch (error) {
      if (request.signal.aborted) failure = ready ? 'HTTP 结果超时' : 'HTTP 接入超时 8 秒';
      else if (error instanceof ApiError) failure = error.status === 404 ? '需更新服务端' : `HTTP ${error.status}`;
      else if (!ready) failure = 'HTTP 连接失败';
    } finally {
      clearTimeout(timer);
      for (const key of keys) {
        if (active.current.get(key) !== request) continue;
        active.current.delete(key);
        display(key, { value: failure });
      }
    }
  }

  return {
    browser: readings.get(browser),
    measuring: [...readings.values()].some((result) => result.busy),
    reading: (workspace: ManagedWorkspace): Reading | undefined => workspace.connectionId
      ? readings.get(workspace.connectionId) : { value: '需更新服务端' },
    run: (workspace: ManagedWorkspace) => run([workspace]),
    runAll() {
      void measureBrowser();
      void run(workspaces);
    },
  };
}
