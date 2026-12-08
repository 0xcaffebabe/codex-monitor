import { useEffect, useState } from 'react';
import { api, ApiError } from '../../api';
import {
  MAIN_NODE_EXECUTION_COUNT_BATCH_SIZE,
  type MainNodeExecutionActivity,
  type MainNodeExecutionCount,
  type MainNodeExecutionCounts,
} from '../../control-types';

export type ExecutionCountState = MainNodeExecutionCounts['state'] | 'loading' | 'server-upgrade';
type Snapshot = {
  state: ExecutionCountState;
  counts: Record<string, MainNodeExecutionCount>;
  activities: Record<string, MainNodeExecutionActivity>;
};

export function useMainNodeExecutionCounts(
  revision: string,
  online: boolean,
  sessionIds: string[],
) {
  const [snapshot, setSnapshot] = useState<Snapshot>({ state: 'loading', counts: {}, activities: {} });
  const idsKey = [...new Set(sessionIds)].join(',');
  useEffect(() => {
    if (!online || !idsKey) return;
    const ids = idsKey.split(',');
    const controller = new AbortController();
    let busy = false;
    const read = async () => {
      if (busy || document.hidden) return;
      busy = true;
      const counts: Snapshot['counts'] = {};
      const activities: Snapshot['activities'] = {};
      try {
        for (let offset = 0; offset < ids.length; offset += MAIN_NODE_EXECUTION_COUNT_BATCH_SIZE) {
          const query = new URLSearchParams({
            ids: ids.slice(offset, offset + MAIN_NODE_EXECUTION_COUNT_BATCH_SIZE).join(','),
            includeActivity: '1',
          });
          const result = await api<MainNodeExecutionCounts>(
            `/api/main-node/${revision}/execution-counts?${query}`,
            { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(24000)]) },
          );
          if (controller.signal.aborted) return;
          if (result.state !== 'available') {
            setSnapshot((previous) => ({ ...previous, state: result.state }));
            return;
          }
          Object.assign(counts, result.counts);
          Object.assign(activities, result.activities);
        }
        setSnapshot({ state: 'available', counts, activities });
      } catch (error) {
        if (controller.signal.aborted) return;
        const state =
          error instanceof ApiError && error.status === 404
            ? 'server-upgrade'
            : 'source-unavailable';
        setSnapshot((previous) => ({ ...previous, state }));
      } finally {
        busy = false;
      }
    };
    void read();
    const timer = setInterval(() => void read(), 6000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [idsKey, online, revision]);

  return {
    ...snapshot,
    state: online ? snapshot.state : 'source-offline',
    activities: online && snapshot.state === 'available' ? snapshot.activities : {},
  } as const;
}
