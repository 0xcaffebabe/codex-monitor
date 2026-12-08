import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api, ApiError } from '../../api';
import type { MainNodeSettings, MainNodeTarget, Project } from '../../control-types';
import {
  mainNodePath,
  navigateMainNode,
  subscribeNavigation,
  workspaceUrl,
} from '../../workspace-scope';
import { useSessionList } from '../workspace/useSessionList';

export function useMainNode() {
  const [settings, setSettings] = useState<MainNodeSettings>();
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const revision = useRef<string | undefined>(undefined);

  const applySettings = useCallback((next: MainNodeSettings) => {
    pending.current?.abort();
    const current = next.target?.revision ?? '';
    if (revision.current !== undefined && current !== revision.current)
      navigateMainNode(mainNodePath, true);
    revision.current = current;
    setSettings(next);
    setError('');
  }, []);

  const refresh = useCallback(async () => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    try {
      const next = await api<MainNodeSettings>('/api/main-node', {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      if (!controller.signal.aborted) applySettings(next);
    } catch (failure) {
      if (!controller.signal.aborted) setError((failure as Error).message);
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }, [applySettings]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => {
      clearInterval(timer);
      pending.current?.abort();
      pending.current = null;
    };
  }, [refresh]);
  return { settings, applySettings, error, refresh };
}

const readSearch = () => location.search;
const sessionIdPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export function useMainNodeSelection(target: MainNodeTarget) {
  const search = useSyncExternalStore(subscribeNavigation, readSearch);
  const params = new URLSearchParams(search);
  const session = params.get('session') || undefined;
  const matches =
    (!params.has('workspace') || params.get('workspace') === target.workspaceId) &&
    (!params.has('project') || params.get('project') === target.projectId);
  const invalid = !matches || (!!session && !sessionIdPattern.test(session));
  const selected = invalid ? undefined : session;
  const creating = !invalid && !selected && params.get('view') === 'new';
  function link(id?: string, newSession = false) {
    if (!id && !newSession) return mainNodePath;
    const next = new URLSearchParams({ workspace: target.workspaceId, project: target.projectId });
    if (id) next.set('session', id);
    else next.set('view', 'new');
    return mainNodePath + '?' + next;
  }
  return { search, selected, creating, invalid, link };
}

export function useMainNodeProject(target: MainNodeTarget, online: boolean, admin: boolean) {
  const [validation, setValidation] = useState<{ available: boolean; error?: string }>();
  const { workspaceId, projectId, projectPath } = target;
  useEffect(() => {
    setValidation(undefined);
    if (!online) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ path: projectPath });
    const statusUrl = workspaceUrl(
      `/api/sessions/projects/${projectId}/status?${query}`,
      workspaceId,
    );
    let busy = false;
    const read = async (signal: AbortSignal) => {
      try {
        return await api<{ available: boolean; reason?: string }>(statusUrl, { signal });
      } catch (failure) {
        if (!(failure instanceof ApiError) || failure.status !== 404) throw failure;
        if (!admin) return undefined;
        // Older clients still expose the administrator's creation catalog.
        const result = await api<{ available: boolean; projects: Project[]; reason?: string }>(
          workspaceUrl('/api/control', workspaceId),
          { signal },
        );
        return {
          available:
            result.available &&
            result.projects.some(({ id, path }) => id === projectId && path === projectPath),
          reason: result.reason,
        };
      }
    };
    const check = async () => {
      if (busy) return;
      busy = true;
      try {
        const result = await read(AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]));
        if (controller.signal.aborted) return;
        if (!result) return;
        const { available } = result;
        setValidation({
          available,
          error: available
            ? undefined
            : result.reason || '已配置的项目已失效或目录已变更，请在设置中重新选择。',
        });
      } catch (failure) {
        if (!controller.signal.aborted)
          setValidation({ available: false, error: (failure as Error).message });
      } finally {
        busy = false;
      }
    };
    void check();
    const timer = setInterval(() => void check(), 10000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [online, admin, workspaceId, projectId, projectPath]);
  return validation;
}

export function useMainNodeSessions(projectPath: string, workspace: MainNodeSettings['workspace']) {
  const workspaces = useMemo(() => (workspace ? [workspace] : []), [workspace]);
  const list = useSessionList({
    query: '',
    project: projectPath,
    tab: 'all',
    archived: 'all',
    subagents: false,
    workspaces,
    sort: 'recent',
  });
  const fresh =
    !!workspace?.online && !list.listBusy && !list.error && !list.pendingWorkspaceNames.length;
  const lastRead = useRef({ sessions: list.sessions, total: 0 });
  useEffect(() => {
    if (fresh) lastRead.current = { sessions: list.sessions, total: list.total };
  }, [fresh, list.sessions, list.total]);
  return {
    ...list,
    ...(!fresh && lastRead.current.sessions.length ? lastRead.current : {}),
  };
}
