import { LoaderCircle, Monitor, Settings2 } from 'lucide-react';
import { Workspace } from '../workspace/Workspace';
import type { WorkspaceProps } from '../workspace/useWorkspace';
import { useWorkspaces } from './useWorkspaces';
import { ClientManager } from './ClientManager';
import { Brand } from '../../shared/ui/Brand';
import { useState, useSyncExternalStore } from 'react';
import { Settings } from '../settings/Settings';
import { MainNodeShortcut } from '../main-node/MainNodeShortcut';
import { useAttention } from '../attention/useAttention';
import { useTaskWatches } from '../attention/useTaskWatches';
import { CompletionNotifications } from '../notifications/CompletionNotifications';
import { RunningOverviewDialog } from '../workspace/RunningOverview';
import { useWorkspaceRunningSessions } from '../workspace/useSessionList';
import { closeOverview, isOverviewRoute, openWorkspaceSession, subscribeNavigation } from '../../workspace-scope';

export function WorkspaceHost(props: WorkspaceProps) {
  const model = useWorkspaces(props.user.id);
  const runningList = useWorkspaceRunningSessions(model.workspaces);
  const attention = useAttention(model.workspaces, props.user.id);
  const overview = useSyncExternalStore(subscribeNavigation, isOverviewRoute);
  const taskWatches = useTaskWatches(props.user.role === 'admin');
  const [accessOpen, setAccessOpen] = useState(false);
  const controls = (
    <div className="workspace-selector">
      <div className="workspace-selector-actions">
        <select
          aria-label="切换工作空间"
          value={model.activeId}
          onChange={(event) => {
            const id = event.target.value;
            const params = new URLSearchParams(location.search);
            if (params.has('project')) {
              params.delete('project');
              params.set('scope', id);
            }
            model.select(id, undefined, params);
          }}
        >
          {!model.active && <option value={model.activeId}>选择工作空间</option>}
          {model.workspaces.map((workspace) => (
            <option key={workspace.id} value={workspace.id}>
              {workspace.online ? '●' : '○'} {workspace.name}
              {!workspace.online ? '（离线）' : ''}
            </option>
          ))}
        </select>
        {props.user.role === 'admin' && (
          <button
            className="icon-button"
            title="管理工作空间"
            aria-label="管理工作空间"
            onClick={() => model.setManaging(true)}
          >
            <Settings2 size={17} />
          </button>
        )}
      </div>
    </div>
  );
  return (
    <>
      {model.loading ? (
        <div className="full-loader">
          <Brand />
          <LoaderCircle className="spin" />
          <span>连接工作空间…</span>
        </div>
      ) : model.active ? (
        <Workspace
          {...props}
          workspaceId={model.active.id}
          workspaces={model.workspaces}
          runningList={runningList}
          attention={attention}
          taskWatches={taskWatches}
          workspaceName={model.active.name}
          workspaceControls={controls}
          workspaceNotice={
            model.error ||
            (!model.active.online
              ? '此工作空间已离线，正在等待 client 重新连接。已提交操作请在恢复连接后查询原回执。'
              : '')
          }
        />
      ) : (
        <div className="app-shell">
          <main className="main">
            <header className="topbar workspace-empty-topbar">
              <Brand />
              <MainNodeShortcut />
            </header>
            <div className="workspace-empty">
              <Monitor size={38} />
              <h1>{model.activeId ? '工作空间不可用' : '连接你的工作空间'}</h1>
              <p>
                {model.error ||
                  (model.activeId
                    ? '此工作空间已移除，请切换到其他工作空间。'
                    : '添加 client 后，即可在这里集中查看和管理各台机器的 Codex 会话。')}
              </p>
              {controls}
              <button onClick={() => setAccessOpen(true)}>设置与访问管理</button>
            </div>
          </main>
        </div>
      )}
      {overview && (
        <RunningOverviewDialog
          user={props.user}
          groups={attention.groups}
          workspaceId={model.activeId}
          onRefresh={attention.refresh}
          taskWatches={taskWatches}
          onClose={closeOverview}
          onOpenSession={(workspaceId, sessionId) => {
            const params = new URLSearchParams(location.search);
            if (model.activeId === workspaceId && params.get('session') === sessionId)
              closeOverview();
            else openWorkspaceSession(workspaceId, sessionId);
          }}
          onManageWorkspaces={props.user.role === 'admin' ? () => model.setManaging(true) : undefined}
        />
      )}
      <CompletionNotifications key={props.user.id} />
      {model.managing && <ClientManager model={model} runningCounts={runningList.workspaceTotals} />}
      {accessOpen && (
        <Settings
          user={props.user}
          workspaceAvailable={false}
          onLogout={props.onLogout}
          onClose={() => setAccessOpen(false)}
          notify={() => {}}
        />
      )}
    </>
  );
}
