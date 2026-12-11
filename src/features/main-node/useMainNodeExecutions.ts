import { useEffect, useState } from 'react';
import { api, ApiError } from '../../api';
import type { PendingSessionInteraction } from '../../attention-types';
import type { SessionPage } from '../../types';
import {
  MAIN_NODE_EXECUTION_PAGE_SIZE,
  usesMainNodeSessionActivity,
  type MainNodeExecution,
  type MainNodeExecutionBinding,
  type MainNodeExecutions,
  type MainNodeExecutionTarget,
} from '../../control-types';
import { workspaceUrl } from '../../workspace-scope';
import { executionDeliveryLabel } from './execution-delivery';

type RecordWithHistory = MainNodeExecution & { lastKnown?: MainNodeExecutionTarget };
export const transferredExecutionReason = '子会话已交接，此处的记录为只读。';
export type ExecutionSelection = {
  workspaceId: string;
  sessionId: string;
  workspaceName: string;
  binding?: MainNodeExecutionBinding;
};

export function executionDetailScope(
  binding: MainNodeExecutionBinding | undefined, page: SessionPage | undefined, transferred = false,
) {
  const bound = binding?.state === 'turn' ? binding : undefined;
  const selected = page?.selectedTurn;
  const observed = bound && selected?.turnId === bound.turnId ? selected : undefined;
  const recorded = bound?.activity;
  const activity = recorded && recorded.status !== 'running' ? recorded : observed ?? recorded;
  const terminal = activity && activity.status !== 'running';
  const session = page?.session;
  const current = bound && session?.latestTurn === bound.turnId ? session : undefined;
  let readOnlyReason: string | undefined;
  if (transferred) readOnlyReason = transferredExecutionReason;
  else if (binding?.state === 'syncing')
    readOnlyReason = `${executionDeliveryLabel(binding) ?? '执行关联待确认'}，此处的记录为只读。`;
  else if (bound && !session?.latestTurn) readOnlyReason = '当前执行轮次待确认，此处的记录为只读。';
  else if (bound && !current) readOnlyReason = '这是历史执行，详情为只读。';
  else if (bound && !bound.managing) readOnlyReason = '此轮次由其他主会话负责，详情为只读。';
  return {
    readOnlyReason,
    canHandle: !transferred && (!binding || (!!bound?.managing && !terminal &&
      (current?.status === 'running' || current?.status === 'waiting'))),
    display: session && binding && !usesMainNodeSessionActivity(binding) ? {
      status: session.status,
      updatedAt: (terminal ? activity.updatedAt : current?.updatedAt ?? observed?.updatedAt) ?? 0,
    } : undefined,
  };
}

type Snapshot = {
  offset: number;
  state: MainNodeExecutions['state'] | 'server-upgrade' | 'error';
  records?: RecordWithHistory[];
  hasMore?: boolean;
  limited?: boolean;
  deliveryIssues?: Extract<MainNodeExecutions, { state: 'available' }>['deliveryIssues'];
  error?: string;
};
const refreshMs = 4500;

export function useMainNodeExecutions(
  revision: string,
  sessionId: string,
  online: boolean,
  enabled: boolean,
  refreshVersion = 0,
) {
  const [offset, setOffset] = useState(0);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  useEffect(() => {
    if (!online || !enabled) return;
    const controller = new AbortController();
    const url = `/api/main-node/${revision}/sessions/${sessionId}/executions?offset=${offset}`;
    let includeDispatches = true;
    let busy = false;
    const read = async () => {
      if (busy) return;
      busy = true;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(17000)]);
        const result = await api<MainNodeExecutions>(includeDispatches ? `${url}&includeDispatches=1` : url, { signal })
          .catch((error: unknown) => {
            if (!includeDispatches || !(error instanceof ApiError) || error.status !== 400) throw error;
            includeDispatches = false;
            return api<MainNodeExecutions>(url, { signal });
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
    const timer = setInterval(() => void read(), refreshMs);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [enabled, offset, online, refreshVersion, revision, sessionId]);

  const current = snapshot?.offset === offset ? snapshot : undefined;
  return {
    offset,
    snapshot: current,
    state: online ? (current?.state ?? 'loading') : 'source-offline',
    previousPage: () => setOffset(Math.max(0, offset - MAIN_NODE_EXECUTION_PAGE_SIZE)),
    nextPage: () => setOffset(offset + MAIN_NODE_EXECUTION_PAGE_SIZE),
  } as const;
}

export function useExecutionInteraction(workspaceId: string, sessionId: string, enabled: boolean) {
  const [interaction, setInteraction] = useState<PendingSessionInteraction>();
  useEffect(() => {
    setInteraction(undefined);
    if (!enabled) return;
    const controller = new AbortController();
    const url = workspaceUrl(`/api/sessions/${encodeURIComponent(sessionId)}/attention`, workspaceId);
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const result = await api<{ interaction?: PendingSessionInteraction }>(url, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        });
        if (!controller.signal.aborted) setInteraction(result.interaction);
      } catch (error) {
        if (controller.signal.aborted) return;
        setInteraction(undefined);
        if (error instanceof ApiError && error.status === 404) return;
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void read(), refreshMs);
    };
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [enabled, sessionId, workspaceId]);
  return enabled ? interaction : undefined;
}
