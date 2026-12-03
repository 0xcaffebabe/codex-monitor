import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import type {
  SessionProcessPreview,
  SessionProcessResult,
  WorkspaceProcessPreview,
} from '../../types';
import { workspaceUrl } from '../../workspace-scope';

export function useProcessCleanup(sessionId?: string, workspaceId?: string) {
  const route = sessionId
    ? `/api/sessions/${sessionId}/processes`
    : '/api/sessions/process-cleanup';
  const url = workspaceUrl(route, workspaceId);
  const request = useRef<AbortController>(null);
  const [preview, setPreview] = useState<SessionProcessPreview | WorkspaceProcessPreview>();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [results, setResults] = useState<SessionProcessResult[]>();
  const [busy, setBusy] = useState<'scan' | 'cleanup'>();
  const [error, setError] = useState('');

  const run = useCallback(
    async (action: 'scan' | 'cleanup', operation: (signal: AbortSignal) => Promise<void>) => {
      if (request.current) return;
      const current = new AbortController();
      request.current = current;
      setBusy(action);
      setError('');
      try {
        await operation(current.signal);
      } catch (error) {
        if (!current.signal.aborted) setError((error as Error).message);
      } finally {
        if (request.current === current) {
          request.current = null;
          setBusy(undefined);
        }
      }
    },
    [],
  );

  const scan = useCallback(
    () =>
      run('scan', async (signal) => {
        setPreview(undefined);
        setResults(undefined);
        const data = await api<SessionProcessPreview | WorkspaceProcessPreview>(url, { signal });
        setSelected(new Set('processes' in data ? data.processes.map(({ pid }) => pid) : []));
        setPreview(data);
      }),
    [run, url],
  );

  useEffect(() => {
    void scan();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [scan]);

  const cleanup = () =>
    run('cleanup', async (signal) => {
      if (!preview || !selected.size) return;
      const selectedProcesses = ({ processes }: SessionProcessPreview) =>
        processes.filter(({ pid }) => selected.has(pid)).map(({ pid, token }) => ({ pid, token }));
      const body =
        'groups' in preview
          ? {
              groups: preview.groups
                .map((group) => ({
                  sessionId: group.session.id,
                  revision: group.revision,
                  processes: selectedProcesses(group),
                }))
                .filter(({ processes }) => processes.length),
            }
          : { revision: preview.revision, processes: selectedProcesses(preview) };
      setPreview(undefined);
      const data = await api<{ results: SessionProcessResult[] }>(url, {
        method: 'POST',
        body: JSON.stringify(body),
        signal,
      });
      setResults(data.results);
    });

  const toggle = (pids: number[], checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      for (const pid of pids) {
        if (checked) next.add(pid);
        else next.delete(pid);
      }
      return next;
    });

  const sessionProcesses = preview && 'processes' in preview ? preview.processes : undefined;
  const workspacePreview = preview && 'groups' in preview ? preview : undefined;
  return {
    sessionProcesses,
    workspacePreview,
    selected,
    results,
    busy,
    error,
    scan,
    cleanup,
    toggle,
  };
}
