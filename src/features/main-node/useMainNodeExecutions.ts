import { useEffect, useState } from 'react';
import { api, ApiError } from '../../api';
import {
  MAIN_NODE_EXECUTION_PAGE_SIZE,
  type MainNodeExecution,
  type MainNodeExecutions,
  type MainNodeExecutionTarget,
} from '../../control-types';

type RecordWithHistory = MainNodeExecution & { lastKnown?: MainNodeExecutionTarget };
export type ExecutionSelection = {
  workspaceId: string;
  sessionId: string;
  workspaceName: string;
  offset: number;
};

type Snapshot = {
  offset: number;
  state: MainNodeExecutions['state'] | 'server-upgrade' | 'error';
  records?: RecordWithHistory[];
  hasMore?: boolean;
  limited?: boolean;
  error?: string;
};

export function useMainNodeExecutions(
  revision: string,
  sessionId: string,
  online: boolean,
  initialOffset = 0,
) {
  const [offset, setOffset] = useState(initialOffset);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    const url = `/api/main-node/${revision}/sessions/${sessionId}/executions?offset=${offset}`;
    let busy = false;
    const read = async () => {
      if (busy) return;
      busy = true;
      try {
        const result = await api<MainNodeExecutions>(url, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(17000)]),
        });
        if (controller.signal.aborted) return;
        setSnapshot((previous) => {
          const current = previous?.offset === offset ? previous : undefined;
          if (result.state === 'source-offline') return { ...current, offset, state: result.state };
          if (result.state !== 'available') return { offset, state: result.state };
          const lastKnown = new Map(
            current?.records?.map((entry) => [
              `${entry.workspaceId}:${entry.sessionId}`,
              entry.target.state === 'available' ? entry.target.session : entry.lastKnown,
            ]),
          );
          const records = result.records.map((entry): RecordWithHistory =>
            entry.target.state === 'offline' || entry.target.state === 'unavailable'
              ? { ...entry, lastKnown: lastKnown.get(`${entry.workspaceId}:${entry.sessionId}`) }
              : entry,
          );
          return { ...result, offset, records };
        });
      } catch (failure) {
        if (controller.signal.aborted) return;
        const state =
          failure instanceof ApiError && failure.status === 404 ? 'server-upgrade' : 'error';
        setSnapshot({ offset, state, error: (failure as Error).message });
      } finally {
        busy = false;
      }
    };
    void read();
    const timer = setInterval(() => void read(), 4500);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [offset, online, revision, sessionId]);

  const current = snapshot?.offset === offset ? snapshot : undefined;
  return {
    offset,
    snapshot: current,
    state: online ? (current?.state ?? 'loading') : 'source-offline',
    previousPage: () => setOffset(Math.max(0, offset - MAIN_NODE_EXECUTION_PAGE_SIZE)),
    nextPage: () => setOffset(offset + MAIN_NODE_EXECUTION_PAGE_SIZE),
  } as const;
}
