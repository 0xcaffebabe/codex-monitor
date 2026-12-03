import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import type { SessionProcessPreview, SessionProcessResult } from '../../types';
import { workspaceUrl } from '../../workspace-scope';

export function useSessionProcesses(sessionId: string, workspaceId?: string) {
  const url = workspaceUrl(`/api/sessions/${sessionId}/processes`, workspaceId);
  const request = useRef<AbortController>(null);
  const [preview, setPreview] = useState<SessionProcessPreview>();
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
        const data = await api<SessionProcessPreview>(url, { signal });
        setSelected(new Set(data.processes.map(({ pid }) => pid)));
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
      const processes = preview.processes
        .filter(({ pid }) => selected.has(pid))
        .map(({ pid, token }) => ({ pid, token }));
      setPreview(undefined);
      const data = await api<{ results: SessionProcessResult[] }>(url, {
        method: 'POST',
        body: JSON.stringify({ revision: preview.revision, processes }),
        signal,
      });
      setResults(data.results);
    });

  const toggle = (pid: number, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(pid);
      else next.delete(pid);
      return next;
    });

  return { preview, selected, results, busy, error, scan, cleanup, toggle };
}
