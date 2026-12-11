import {
  ArrowLeft,
  ArrowUpRight,
  Bell,
  BellRing,
  Ellipsis,
  FileDiff,
  GitBranch,
  Info,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Monitor,
  TerminalSquare,
  Trash2,
  X,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { cx, relative } from '../../shared/format';
import { Popover } from '../../shared/ui/Popover';
import { Status } from '../../shared/ui/Status';
import type { Session } from '../../types';
import { ContextUsageRing } from '../control/ContextUsageRing';
import { SessionInformation } from './SessionInformation';
import { SessionTurnTimer } from './SessionTurnTimer';
import type { DetailProps } from './useTimeline';

export type DetailSummary = { title: string; project?: string };

export function DetailHeader({
  page,
  onBack,
  backLabel = '返回会话列表',
  session,
  summary,
  displayActivity,
  pendingStatus,
  showSessionStatusWithPending,
  onComputerUse,
  onTerminal,
  onProcessCleanup,
  onGitDiff,
  onBranches,
  taskWatch,
  mobile,
  mobileOutline,
  workspaceName,
  showWorkspace,
  locations,
  workspaceId,
  overview,
  actions,
  menuActions,
  onOpenOverview,
  offline,
  desktopOwned,
  creationTitle,
}: Pick<DetailProps, 'page' | 'onBack'> & {
  session?: Session;
  summary?: DetailSummary;
  displayActivity?: Pick<Session, 'status' | 'updatedAt'>;
  pendingStatus?: 'pending-approval' | 'pending-input';
  showSessionStatusWithPending?: boolean;
  backLabel?: string;
  onComputerUse?: () => void;
  onTerminal?: () => void;
  onProcessCleanup?: () => void;
  onGitDiff?: () => void;
  onBranches?: () => void;
  taskWatch?: { watched: boolean; busy: boolean; toggle: () => void };
  mobile: boolean;
  mobileOutline?: (closeMenu?: () => void) => ReactNode;
  workspaceName?: string;
  showWorkspace?: boolean;
  locations?: ReadonlyMap<string, string>;
  workspaceId?: string;
  actions?: ReactNode;
  menuActions?: (close: () => void) => ReactNode;
  onOpenOverview?: () => void;
  overview?: {
    title: string;
    lastActiveAt: number;
    leading?: ReactNode;
    attention?: ReactNode;
    composer?: ReactNode;
    onOpen: () => void;
    onDismiss?: () => void;
    resize?: { expanded: boolean; toggle: () => void };
  };
  offline?: boolean;
  desktopOwned?: boolean;
  creationTitle?: string;
}) {
  const [showInfo, setShowInfo] = useState(false);
  const project = session?.project ?? summary?.project;
  const location = mobile && !overview && !showWorkspace
    ? project || workspaceName
    : [workspaceName, project].filter(Boolean).join(' · ');
  const desktopOwnerLabel = 'Codex 桌面端持有';
  const title = creationTitle || overview?.title ||
    (session ? session.title || '未命名会话' : summary?.title || '读取会话…');
  const resize = overview?.resize;
  const compactOwner = mobile || !!overview;
  const lastActiveAt = displayActivity?.updatedAt ?? overview?.lastActiveAt;
  const status = (!showSessionStatusWithPending && pendingStatus) || displayActivity?.status || session?.status;
  const updatedAt = displayActivity && lastActiveAt && Number.isFinite(lastActiveAt) &&
    lastActiveAt > 0 && lastActiveAt <= 8.64e15 ? new Date(lastActiveAt) : undefined;

  return (
    <header className={cx('detail-header', (session || summary) && !overview && 'session-detail-header')}>
      <div className="detail-heading-row">
        {overview?.leading}
        {onBack && <button type="button" className="icon-button back-button" title={backLabel} onClick={onBack}>
          <ArrowLeft size={19} aria-hidden="true" />
        </button>}
        <div className="detail-heading">
          <div className="detail-title-row">
            {overview ? <h3 title={title}>{title}</h3> : <h1 title={title}>{title}</h1>}
          </div>
          {!creationTitle && (session || summary || overview) && (
            <div className={cx('detail-heading-meta', !!locations?.size && 'with-locations')}>
              {offline ? <span>离线</span> : status && <Status status={status} />}
              {!offline && showSessionStatusWithPending && pendingStatus && <Status status={pendingStatus} />}
              {overview && displayActivity && session?.archived && <span className="detail-archived">已归档</span>}
              {locations?.size ? Array.from(locations, ([key, label]) => (
                <span className="detail-summary-project" title={label} key={key}>{label}</span>
              )) : location && (
                <span className="detail-summary-project" title={session?.cwd ?? location}>
                  {location}
                </span>
              )}
              {updatedAt && (
                <time dateTime={updatedAt.toISOString()} title={updatedAt.toLocaleString('zh-CN')}>
                  {relative(updatedAt.getTime())}
                </time>
              )}
              {desktopOwned && (
                <span
                  className="detail-desktop-owner"
                  role={compactOwner ? 'img' : undefined}
                  aria-label={compactOwner ? desktopOwnerLabel : undefined}
                  title={compactOwner ? desktopOwnerLabel : undefined}
                >
                  <Monitor size={13} aria-hidden="true" />
                  {!compactOwner && desktopOwnerLabel}
                </span>
              )}
              {page?.turnTiming?.finishedAt === null && (
                <SessionTurnTimer timing={page.turnTiming} />
              )}
              {overview && <ContextUsageRing context={page?.context} placement="below" showPercent />}
            </div>
          )}
        </div>
        {!creationTitle && (
          <div className="detail-actions" aria-label="会话操作" role="group">
            {!overview && mobileOutline?.()}
            {overview?.attention}
            {overview?.composer}
            {overview && actions}
            {(session || overview) && <Popover
              label="更多会话操作"
              className="session-actions-trigger"
              placement="below"
              icon={<Ellipsis size={20} />}
            >
              {(close) => {
                const run = (action: () => void) => () => {
                  close();
                  action();
                };
                return (
                  <div className="session-action-options">
                    {resize && (
                      <button onClick={run(resize.toggle)}>
                        {resize.expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                        {resize.expanded ? '恢复分屏' : '放大此会话'}
                      </button>
                    )}
                    <button aria-haspopup="dialog" disabled={!!overview && !page} onClick={run(() => setShowInfo(true))}>
                      <Info size={16} />
                      会话信息
                    </button>
                    {overview && (
                      <button onClick={run(overview.onOpen)}>
                        <ArrowUpRight size={16} />
                        打开会话详情
                      </button>
                    )}
                    {onOpenOverview && (
                      <button aria-haspopup="dialog" onClick={run(onOpenOverview)}>
                        <LayoutGrid size={16} aria-hidden="true" />
                        打开任务全览
                      </button>
                    )}
                    {menuActions?.(close)}
                    {overview && mobileOutline?.(close)}
                    {taskWatch && (
                      <button
                        aria-pressed={taskWatch.watched}
                        disabled={taskWatch.busy}
                        onClick={taskWatch.toggle}
                      >
                        {taskWatch.watched ? <BellRing size={16} /> : <Bell size={16} />}
                        关注通知（团队）
                      </button>
                    )}
                    {!offline && page?.hasComputerUse && onComputerUse && (
                      <button onClick={run(onComputerUse)}>
                        <Monitor size={16} />
                        操作回放
                      </button>
                    )}
                    {onProcessCleanup && (
                      <button aria-haspopup="dialog" onClick={run(onProcessCleanup)}>
                        <Trash2 size={16} />
                        清理残留进程
                      </button>
                    )}
                    {session?.cwd && (onGitDiff || onBranches || onTerminal) && (
                      <div className="session-project-actions" role="group" aria-label="项目工具">
                        {onGitDiff && (
                          <button onClick={run(onGitDiff)}>
                            <FileDiff size={16} />
                            查看工作区变更
                          </button>
                        )}
                        {onBranches && (
                          <button onClick={run(onBranches)}>
                            <GitBranch size={16} />
                            选择 Git 分支
                          </button>
                        )}
                        {onTerminal && (
                          <button onClick={run(onTerminal)}>
                            <TerminalSquare size={16} />
                            打开项目终端
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              }}
            </Popover>}
            {overview?.onDismiss && (
              <button
                type="button"
                className="icon-button overview-pane-close"
                title="移出全览"
                aria-label="移出全览"
                onClick={overview.onDismiss}
              >
                <X size={16} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </div>
      {!overview && actions && <div className="detail-header-extra">{actions}</div>}
      {showInfo && page && (
        <SessionInformation
          page={page}
          workspaceId={workspaceId}
          workspaceName={workspaceName}
          displayStatus={status}
          lastActiveAt={displayActivity ? updatedAt?.getTime() : lastActiveAt}
          onClose={() => setShowInfo(false)}
        />
      )}
    </header>
  );
}
