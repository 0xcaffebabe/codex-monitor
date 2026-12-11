import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { SessionPermissionMode } from '../../approval-types';
import type { SessionStatus } from '../../types';
import { workspaceUrl } from '../../workspace-scope';

type SessionControlState = {
  available: boolean;
  owner?: 'monitor' | 'desktop';
  desktopChannel?: boolean;
  messagePermissions?: boolean;
  permissionMode?: Exclude<SessionPermissionMode, 'inherit'>;
  running?: boolean;
  compacting?: boolean;
  turnId?: string;
  reason?: string;
};

export function useSessionControl(
  threadId: string | undefined,
  sessionStatus?: SessionStatus,
  workspaceId?: string,
) {
  const [snapshot, setSnapshot] = useState<{
    threadId: string;
    workspaceId?: string;
    state: SessionControlState;
  }>();
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (!threadId) {
      setSnapshot(undefined);
      return;
    }
    const controller = new AbortController();
    const route = `/api/sessions/${encodeURIComponent(threadId)}/control`;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      let compacting = false;
      try {
        const state = await api<SessionControlState>(
          workspaceId ? workspaceUrl(route, workspaceId) : route,
          {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(35000)]),
          },
        );
        compacting = state.compacting === true;
        if (!controller.signal.aborted) setSnapshot({ threadId, workspaceId, state });
      } catch (error) {
        if (!controller.signal.aborted)
          setSnapshot({
            threadId,
            workspaceId,
            state: {
              available: false,
              reason: (error as Error).name === 'TimeoutError' ? '读取发送状态超时，请重试。' : (error as Error).message,
            },
          });
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(() => void load(), compacting ? 1000 : 10000);
      }
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [threadId, refresh, sessionStatus, workspaceId]);

  return {
    enabled: !!threadId,
    state:
      snapshot && snapshot.threadId === threadId && snapshot.workspaceId === workspaceId
        ? snapshot.state
        : undefined,
    refresh,
    setRefresh,
    markStopped: () =>
      setSnapshot((previous) =>
        previous && previous.threadId === threadId && previous.workspaceId === workspaceId
          ? { ...previous, state: { ...previous.state, running: false, compacting: false } }
          : previous,
      ),
  };
}
