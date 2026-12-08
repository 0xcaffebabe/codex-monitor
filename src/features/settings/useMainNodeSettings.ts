import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { MainNodeSettings, Project } from '../../control-types';
import type { ManagedWorkspace } from '../../workspaces';
import { workspaceUrl } from '../../workspace-scope';

export type MainNodeSettingsProps = {
  notify: (message: string) => void;
  onChange?: (settings: MainNodeSettings) => void;
};

export function useMainNodeSettings({ notify, onChange }: MainNodeSettingsProps) {
  const [workspaces, setWorkspaces] = useState<ManagedWorkspace[]>();
  const [target, setTarget] = useState<MainNodeSettings['target']>(null);
  const [workspaceId, setWorkspaceId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [catalog, setCatalog] = useState<{
    workspaceId: string;
    projects: Project[];
    error?: string;
  }>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const workspace = workspaces?.find(({ id }) => id === workspaceId);
  const online = workspace?.online;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      api<MainNodeSettings>('/api/main-node', { signal }),
      api<{ workspaces: ManagedWorkspace[] }>('/api/workspaces', { signal }),
    ])
      .then(([settings, available]) => {
        if (signal.aborted) return;
        setTarget(settings.target);
        setWorkspaceId(settings.target?.workspaceId ?? '');
        setProjectId(settings.target?.projectId ?? '');
        setWorkspaces(available.workspaces);
      })
      .catch((failure: Error) => {
        if (!signal.aborted) setError(failure.message);
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api<{ available: boolean; projects: Project[]; reason?: string }>(
      workspaceUrl('/api/control', workspaceId),
      { signal },
    )
      .then((result) => {
        if (signal.aborted) return;
        setCatalog({
          workspaceId,
          projects: result.projects,
          error: result.available ? undefined : result.reason || '暂时无法读取项目。',
        });
      })
      .catch((failure: Error) => {
        if (!signal.aborted) setCatalog({ workspaceId, projects: [], error: failure.message });
      });
    return () => controller.abort();
  }, [workspaceId, online]);

  const currentCatalog = online && catalog?.workspaceId === workspaceId ? catalog : undefined;
  const projects = currentCatalog?.projects ?? [];
  const project = projects.find(({ id }) => id === projectId);
  const status = !workspaceId
    ? ''
    : !workspace
      ? '此工作空间已移除。'
      : !online
        ? '此工作空间离线。'
        : !currentCatalog
          ? '正在读取项目…'
          : (currentCatalog.error ??
            (!projects.length
              ? '此工作空间没有可用项目。'
              : projectId && !project
                ? '原项目已失效，请重新选择。'
                : ''));

  function selectWorkspace(id: string) {
    setCatalog(undefined);
    setWorkspaceId(id);
    setProjectId('');
    setError('');
  }

  async function update(remove = false) {
    if (pending || (!remove && !project)) return;
    setError('');
    setPending(true);
    try {
      const result = await api<MainNodeSettings>(
        '/api/main-node',
        remove
          ? { method: 'DELETE' }
          : { method: 'PUT', body: JSON.stringify({ workspaceId, projectId }) },
      );
      setTarget(result.target);
      setWorkspaceId(result.target?.workspaceId ?? '');
      setProjectId(result.target?.projectId ?? '');
      onChange?.(result);
      notify(remove ? '已清除 Main Node 配置' : '已保存 Main Node 配置');
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setPending(false);
    }
  }

  return {
    workspaces,
    target,
    workspace,
    projects,
    project,
    workspaceId,
    projectId,
    pending,
    error,
    status,
    selectWorkspace,
    setProjectId,
    update,
  };
}
