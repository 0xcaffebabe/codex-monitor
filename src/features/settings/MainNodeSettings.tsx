import { ExternalLink, Monitor } from 'lucide-react';
import { mainNodePath } from '../../workspace-scope';
import { useMainNodeSettings, type MainNodeSettingsProps } from './useMainNodeSettings';

export function MainNodeSettings(props: MainNodeSettingsProps) {
  const {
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
  } = useMainNodeSettings(props);
  return (
    <section aria-label="Main Node 配置">
      <h3>
        <Monitor size={16} /> Main Node
      </h3>
      <form
        className="settings-form main-node-settings-form"
        onSubmit={(event) => {
          event.preventDefault();
          void update();
        }}
      >
        <label>
          Main Node 工作空间
          <select
            value={workspaceId}
            disabled={!workspaces || pending}
            onChange={(event) => selectWorkspace(event.target.value)}
          >
            <option value="">选择工作空间</option>
            {workspaceId && !workspace && (
              <option value={workspaceId}>{workspaceId}（已移除）</option>
            )}
            {workspaces?.map(({ id, name, online }) => (
              <option value={id} key={id} disabled={!online}>
                {name}
                {online ? '' : '（离线）'}
              </option>
            ))}
          </select>
        </label>
        <label>
          Main Node 项目
          <select
            value={projectId}
            disabled={!projects.length || pending}
            onChange={(event) => setProjectId(event.target.value)}
          >
            <option value="">选择项目</option>
            {projectId && !project && (
              <option value={projectId}>{target?.projectName ?? projectId}</option>
            )}
            {projects.map(({ id, name, path }) => (
              <option value={id} key={id}>
                {name} · {path}
              </option>
            ))}
          </select>
        </label>
        <div className="main-node-settings-actions">
          <button className="primary" type="submit" disabled={pending || !project}>
            保存 Main Node
          </button>
          {target && (
            <button
              className="secondary"
              type="button"
              disabled={pending}
              onClick={() => void update(true)}
            >
              清除配置
            </button>
          )}
          <a href={mainNodePath}>
            <ExternalLink size={14} aria-hidden="true" /> 打开 Main Node 任务台
          </a>
        </div>
        {error ? (
          <p className="help error" role="alert">
            {error}
          </p>
        ) : (
          <p className="help" role="status">
            {status || (target ? '已配置 Main Node' : '尚未配置 Main Node')}
          </p>
        )}
      </form>
    </section>
  );
}
