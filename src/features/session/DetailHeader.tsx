import {
  ArrowLeft,
  Bell,
  BellRing,
  Ellipsis,
  FileDiff,
  GitBranch,
  Info,
  Maximize2,
  Minimize2,
  Monitor,
  TerminalSquare,
  Trash2,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { relative } from '../../shared/format';
import { Popover } from '../../shared/ui/Popover';
import { Status } from '../../shared/ui/Status';
import type { Session } from '../../types';
import { SessionInformation } from './SessionInformation';
import { SessionTurnTimer } from './SessionTurnTimer';
import type { DetailProps } from './useTimeline';

export function DetailHeader({
  page,
  onBack,
  session,
  onComputerUse,
  onTerminal,
  onProcessCleanup,
  onGitDiff,
  onBranches,
  taskWatch,
  mobile,
  mobileOutline,
  workspaceName,
  workspaceId,
  overview,
  offline,
  desktopOwned,
  creating = false,
}: Pick<DetailProps, 'page' | 'onBack'> & {
  session?: Session;
  onComputerUse: () => void;
  onTerminal?: () => void;
  onProcessCleanup?: () => void;
  onGitDiff?: () => void;
  onBranches?: () => void;
  taskWatch?: { watched: boolean; busy: boolean; toggle: () => void };
  mobile: boolean;
  mobileOutline?: ReactNode;
  workspaceName?: string;
  workspaceId?: string;
  overview?: {
    title: string;
    updatedAt: number;
    leading?: ReactNode;
    trailing: ReactNode;
    resize?: { expanded: boolean; toggle: () => void };
  };
  offline?: boolean;
  desktopOwned?: boolean;
  creating?: boolean;
}) {
  const [showInfo, setShowInfo] = useState(false);
  const location = mobile && !overview
    ? session?.project || workspaceName
    : [workspaceName, session?.project].filter(Boolean).join(' · ');
  const desktopOwnerLabel = 'Codex 桌面端持有';
  const title = creating ? '新建会话' : overview?.title || session?.title || '读取会话…';
  const lastActive = overview && new Date(overview.updatedAt);
  const resize = overview?.resize;

  return (
    <header className="detail-header">
      <div className="detail-heading-row">
        {overview?.leading}
        {onBack && <button className="icon-button back-button" title="返回会话列表" onClick={onBack}>
          <ArrowLeft size={19} />
        </button>}
        <div className="detail-heading">
          <div className="detail-title-row">
            {overview ? <h3 title={title}>{title}</h3> : <h1 title={title}>{title}</h1>}
            {lastActive && <time
              dateTime={lastActive.toISOString()}
              title={`最后活跃时间：${lastActive.toLocaleString('zh-CN')}`}
            >
              {relative(lastActive.getTime())}
            </time>}
          </div>
          {!creating && (session || overview) && (
            <div className="detail-heading-meta">
              {offline ? <span>离线</span> : session && <Status status={session.status} />}
              {location && (
                <span className="detail-summary-project" title={session?.cwd ?? location}>
                  {location}
                </span>
              )}
              {desktopOwned && (
                <span
                  className="detail-desktop-owner"
                  role={mobile ? 'img' : undefined}
                  aria-label={mobile ? desktopOwnerLabel : undefined}
                  title={mobile ? desktopOwnerLabel : undefined}
                >
                  <Monitor size={13} aria-hidden="true" />
                  {!mobile && desktopOwnerLabel}
                </span>
              )}
              {page?.turnTiming?.finishedAt === null && (
                <SessionTurnTimer timing={page.turnTiming} />
              )}
            </div>
          )}
        </div>
        {!creating && (
          <div className="detail-actions" aria-label="会话操作" role="group">
            {mobileOutline}
            {overview && (
              <button
                type="button"
                className="icon-button"
                title="会话信息"
                aria-label="会话信息"
                aria-haspopup="dialog"
                disabled={!page}
                onClick={() => setShowInfo(true)}
              >
                <Info size={16} />
              </button>
            )}
            {(session || resize) && <Popover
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
                    {!overview && (
                      <button aria-haspopup="dialog" onClick={run(() => setShowInfo(true))}>
                        <Info size={16} />
                        会话信息
                      </button>
                    )}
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
                    {!offline && page?.hasComputerUse && (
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
            {overview?.trailing}
          </div>
        )}
      </div>
      {showInfo && page && (
        <SessionInformation
          page={page}
          workspaceId={workspaceId}
          workspaceName={workspaceName}
          onClose={() => setShowInfo(false)}
        />
      )}
    </header>
  );
}
