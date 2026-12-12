import { ChevronLeft, Plus, X } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import type { MainNodeTarget } from '../../control-types';
import type { ManagedWorkspace } from '../../workspaces';

export function MainNodeConnection({ workspace }: { workspace: ManagedWorkspace | null }) {
  return (
    <span className="main-node-connection" data-online={!!workspace?.online}>
      <span>{workspace ? (workspace.online ? '在线' : '离线') : '工作空间已移除'}</span>
    </span>
  );
}

export function MainNodeOverviewHeader({
  target, workspace, headingId, headingRef, hidden, runningCount, layoutActions, tools, onCreate, onReturn, onClose,
}: {
  target: MainNodeTarget;
  workspace: ManagedWorkspace | null;
  headingId?: string;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  hidden?: boolean;
  runningCount?: number;
  layoutActions?: ReactNode;
  tools: ReactNode;
  onCreate?: () => void;
  onReturn?: () => void;
  onClose: () => void;
}) {
  const workspaceName = workspace?.name ?? target.workspaceId;
  return (
    <header className="main-node-overview-header" hidden={hidden}>
      {onReturn && (
        <button type="button" className="secondary main-node-overview-back" aria-label="返回全览列表"
          title="返回全览列表" onClick={onReturn}>
          <ChevronLeft size={18} aria-hidden="true" />
        </button>
      )}
      <div className="main-node-overview-title">
        <h2 id={headingId} ref={headingRef} tabIndex={-1}>任务全览</h2>
        {runningCount !== undefined && <span className="running-overview-scope">{runningCount} 个运行中</span>}
      </div>
      <div className="main-node-overview-target" role="group" aria-label="Main Node 工作空间和项目" data-removed={!workspace || undefined}>
        <div className="main-node-overview-location">
          <span className="main-node-overview-workspace" title={workspaceName}>{workspaceName}</span>
          <span className="main-node-overview-separator" aria-hidden="true"> / </span>
          <strong className="main-node-overview-project" title={`${target.projectName}\n${target.projectPath}`}>
            {target.projectName}
          </strong>
        </div>
        <MainNodeConnection workspace={workspace} />
      </div>
      {onCreate && (
        <button type="button" className="primary main-node-overview-create" aria-label="新建会话" title="新建会话" aria-haspopup="dialog" onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          onCreate();
        }}>
          <Plus size={16} aria-hidden="true" /><span>新建会话</span>
        </button>
      )}
      <div className="main-node-overview-tools" role="group" aria-label="全览操作">
        {layoutActions && <div className="main-node-overview-layout-actions">{layoutActions}</div>}
        {tools}
        <button type="button" className="secondary main-node-overview-close" aria-label="退出全览"
          title="退出全览" onClick={onClose}>
          <X size={17} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
