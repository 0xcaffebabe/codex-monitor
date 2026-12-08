import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from '../../api';
import { clientUpdateInProgress, type ManagedWorkspace, type UpdateStatus } from '../../workspaces';
import { initializeWorkspace, navigateWorkspace, subscribeNavigation } from '../../workspace-scope';
import { copyText } from '../../shared/clipboard';
import { preferredNewSessionWorkspace } from '../control/new-session-preferences';

type ConnectionCopy =
  | { id: string; status: 'copying' | 'copied' }
  | { id: string; status: 'error'; message: string };

type WorkspaceList = {
  workspaces: ManagedWorkspace[];
  serverBuildCommitAt?: number | null;
  serverUpdateSupported?: boolean;
  serverUpdate?: UpdateStatus;
};
type ClientUpdateBatchResult = {
  accepted: number;
  failures: { id: string; name: string; message: string }[];
};

function readWorkspaceList(signal?: AbortSignal) {
  return api<WorkspaceList>('/api/workspaces', { signal });
}

function canRequestClientUpdate(workspace: ManagedWorkspace) {
  return (
    workspace.id !== 'local' &&
    workspace.online &&
    workspace.clientUpdateSupported === true &&
    !clientUpdateInProgress(workspace.clientUpdate)
  );
}

function requestClientUpdate(id: string) {
  return post<unknown>(`/api/workspaces/${encodeURIComponent(id)}/update`);
}

function clientCommand(id: string, key: string) {
  const serverUrl = location.origin.replace(/^http/, 'ws');
  return `npm run client -- --server-url "${serverUrl}" --workspace-id "${id}" --client-key "${key}"`;
}

export function useWorkspaces(userId: string, { syncSelection = true } = {}) {
  const [
    { workspaces, serverBuildCommitAt, serverUpdateSupported, serverUpdate },
    setWorkspaceList,
  ] = useState<WorkspaceList>({
    workspaces: [],
  });
  const [loading, setLoading] = useState(true),
    [error, setError] = useState('');
  const selected = useRef(
    syncSelection ? new URLSearchParams(location.search).get('workspace') || '' : '',
  );
  const [activeId, setActiveId] = useState(selected.current);
  const [managing, setManaging] = useState(false),
    [name, setName] = useState(''),
    [pending, setPending] = useState('');
  const actionInProgress = useRef(false);
  const [clientUpdateBatch, setClientUpdateBatch] = useState<ClientUpdateBatchResult | null>(null);
  const updatableClientIds = new Set(
    workspaces.filter(canRequestClientUpdate).map((workspace) => workspace.id),
  );
  const [connectionCommand, setConnectionCommand] = useState(''),
    [copied, setCopied] = useState(false);
  const [connectionCopy, setConnectionCopy] = useState<ConnectionCopy | null>(null);
  const copyRequest = useRef<AbortController | null>(null);
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await readWorkspaceList(signal);
      if (signal?.aborted) return;
      if (syncSelection && !selected.current && result.workspaces.length) {
        const params = new URLSearchParams(location.search);
        const defaultWorkspace =
          params.get('view') === 'new' && !params.get('session') && !params.get('project')
            ? preferredNewSessionWorkspace(userId, result.workspaces)
            : result.workspaces.find((item) => item.online);
        selected.current = (defaultWorkspace ?? result.workspaces[0]).id;
        params.set('workspace', selected.current);
        history.replaceState(history.state, '', location.pathname + '?' + params.toString());
        setActiveId(selected.current);
      }
      if (syncSelection && selected.current) initializeWorkspace(selected.current);
      setWorkspaceList(result);
      setError('');
    } catch (error) {
      if (!signal?.aborted) setError((error as Error).message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [syncSelection, userId]);
  useEffect(() => {
    const abort = new AbortController();
    let busy = false;
    const refresh = async () => {
      if (busy) return;
      busy = true;
      try {
        await load(abort.signal);
      } finally {
        busy = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    const unsubscribe = syncSelection
      ? subscribeNavigation(() => {
          const id = new URLSearchParams(location.search).get('workspace') || '';
          selected.current = id;
          initializeWorkspace(id);
          setActiveId(id);
          if (!id) void refresh();
        })
      : undefined;
    return () => {
      abort.abort();
      copyRequest.current?.abort();
      clearInterval(timer);
      unsubscribe?.();
    };
  }, [load, syncSelection]);
  const showCommand = (id: string, key: string) => {
    setConnectionCommand(clientCommand(id, key));
    setCopied(false);
  };
  const beginAction = (id: string) => {
    if (actionInProgress.current) return false;
    actionInProgress.current = true;
    setPending(id);
    return true;
  };
  const finishAction = () => {
    actionInProgress.current = false;
    setPending('');
  };
  const action = async (id: string, operation: () => Promise<void>) => {
    if (!beginAction(id)) return;
    setError('');
    setConnectionCopy(null);
    try {
      await operation();
      await load();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      finishAction();
    }
  };
  const create = () =>
    action('create', async () => {
      const result = await post<{ workspace: ManagedWorkspace; key: string }>('/api/workspaces', {
        name,
      });
      showCommand(result.workspace.id, result.key);
      setName('');
    });
  const rotate = (id: string) =>
    action(id, async () => {
      const result = await post<{ key: string }>(`/api/workspaces/${id}/rotate-key`);
      showCommand(id, result.key);
    });
  const remove = (id: string) =>
    action(id, async () => {
      await api(`/api/workspaces/${id}`, { method: 'DELETE' });
    });
  const rename = (id: string, name: string) =>
    action(id, async () => {
      await api(`/api/workspaces/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
    });
  const updateClient = async (id: string) => {
    if (!updatableClientIds.has(id)) return;
    await action(id, async () => {
      await requestClientUpdate(id);
    });
  };
  const updateClients = () =>
    action('client-updates', async () => {
      setClientUpdateBatch(null);
      const confirmed = await readWorkspaceList();
      const targets = confirmed.workspaces.filter(canRequestClientUpdate);
      const results = await Promise.allSettled(targets.map(({ id }) => requestClientUpdate(id)));
      const failures: ClientUpdateBatchResult['failures'] = [];
      for (const [index, result] of results.entries()) {
        if (result.status === 'rejected') {
          const { id, name } = targets[index];
          failures.push({ id, name, message: (result.reason as Error).message });
        }
      }
      setClientUpdateBatch({ accepted: targets.length - failures.length, failures });
    });
  const updateServer = () =>
    action('server-update', async () => {
      await post('/api/server/update');
    });
  const copy = async () => {
    setConnectionCopy(null);
    try {
      await copyText(connectionCommand);
      setCopied(true);
    } catch (error) {
      setError((error as Error).message);
    }
  };
  const copyWorkspaceCommand = async (id: string) => {
    if (!beginAction(id)) return;
    const request = new AbortController();
    copyRequest.current = request;
    setCopied(false);
    setConnectionCopy({ id, status: 'copying' });
    try {
      const command = api<{ key: string }>(
        `/api/workspaces/${encodeURIComponent(id)}/connection-key`,
        { signal: request.signal },
      ).then(({ key }) => clientCommand(id, key));
      await copyText(command);
      if (!request.signal.aborted) setConnectionCopy({ id, status: 'copied' });
    } catch (error) {
      if (!request.signal.aborted) {
        setConnectionCopy({
          id,
          status: 'error',
          message: (error as Error).message || '无法复制连接命令，请重试',
        });
      }
    } finally {
      copyRequest.current = null;
      finishAction();
    }
  };
  return {
    workspaces,
    serverBuildCommitAt,
    serverUpdateSupported,
    serverUpdate,
    active: workspaces.find((item) => item.id === activeId),
    activeId,
    loading,
    error,
    managing,
    setManaging,
    name,
    setName,
    pending,
    connectionCommand,
    copied,
    connectionCopy,
    create,
    rotate,
    remove,
    rename,
    updatableClientIds,
    clientUpdateBatch,
    dispatchingClientUpdates: pending === 'client-updates',
    updateClient,
    updateClients,
    updateServer,
    copy,
    copyWorkspaceCommand,
    close: () => {
      copyRequest.current?.abort();
      setManaging(false);
      setConnectionCommand('');
      setConnectionCopy(null);
    },
    select: navigateWorkspace,
  };
}
export type WorkspacesModel = ReturnType<typeof useWorkspaces>;
