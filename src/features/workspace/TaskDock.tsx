import { ChevronRight, LayoutGrid, Layers3, ListTodo, Radio, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { cx, relative } from '../../shared/format';
import { workspaceSessionKey, type WorkspaceSession } from './session-list-model';
import type { useSessionList } from './useSessionList';

export function TaskDock({
  mobile,
  runningList,
  workspaceId,
  selected,
  onHome,
  home,
  onSessions,
  sessions,
  onSelectSession,
  onOpenOverview,
  scopeLabel = '全部工作空间',
  trailingAction,
}: {
  mobile: boolean;
  runningList: Pick<
    ReturnType<typeof useSessionList>,
    'sessions' | 'total' | 'listWarningLabels' | 'pendingWorkspaceNames' | 'listBusy' | 'loadList'
  >;
  workspaceId: string;
  selected?: string;
  onHome?: () => void;
  home?: boolean;
  onSessions: () => void;
  sessions: boolean;
  onSelectSession: (session: WorkspaceSession) => void;
  onOpenOverview?: () => void;
  scopeLabel?: string;
  trailingAction?: ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  const dialogId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const { sessions: running, total, listWarningLabels, pendingWorkspaceNames, listBusy, loadList } =
    runningList;
  const close = () => {
    dialog.current?.close();
    trigger.current?.focus({ preventScroll: true });
    setOpened(false);
  };
  useLayoutEffect(() => {
    if (!opened || !dialog.current) return;
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, [opened]);

  const closeButton = (
    <button
      autoFocus
      className="icon-button running-sessions-close"
      type="button"
      title="关闭运行中列表"
      onClick={close}
    >
      <X size={20} />
    </button>
  );

  return (
    <>
      <nav
        className={mobile ? 'mobile-task-dock' : 'desktop-task-dock'}
        aria-label={mobile ? '任务导航' : '会话快捷入口'}
      >
        {mobile && (
          <>
            {onHome && (
              <button
                type="button"
                aria-label="返回任务动态"
                aria-current={home ? 'page' : undefined}
                onClick={onHome}
              >
                <ListTodo size={18} aria-hidden="true" />
                任务动态
              </button>
            )}
            <button type="button" aria-current={sessions ? 'page' : undefined} onClick={onSessions}>
              <Layers3 size={18} aria-hidden="true" />
              会话
            </button>
          </>
        )}
        <button
          ref={trigger}
          type="button"
          className="running-sessions-trigger"
          aria-label="查看运行中的会话"
          aria-description={`${total} 个运行中的会话`}
          aria-haspopup="dialog"
          aria-expanded={opened}
          aria-controls={opened ? dialogId : undefined}
          title={mobile ? undefined : '运行中的会话'}
          onClick={() => {
            setOpened(true);
            void loadList(false, true);
          }}
        >
          <Radio size={18} aria-hidden="true" />
          {mobile && '运行中'}
          {(!mobile || total > 0) && <span>{total}</span>}
        </button>
        {mobile && trailingAction}
      </nav>
      {opened && (
        <dialog
          ref={dialog}
          className="running-sessions-dialog"
          id={dialogId}
          aria-labelledby={`${dialogId}-heading`}
          onCancel={(event) => {
            if (event.target !== event.currentTarget) return;
            event.preventDefault();
            close();
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <div className="running-sessions-inner">
            <header>
              <h2 id={`${dialogId}-heading`}>运行中的会话</h2>
              <span title={scopeLabel}>{scopeLabel}</span>
              {!mobile && onOpenOverview && (
                <button
                  type="button"
                  className="running-overview-trigger"
                  onClick={() => {
                    close();
                    onOpenOverview();
                  }}
                >
                  <LayoutGrid size={15} aria-hidden="true" />
                  全览
                </button>
              )}
              {!mobile && closeButton}
            </header>
            <div className="running-sessions-list">
              {listWarningLabels.length > 0 && <p role="status">未同步：{listWarningLabels.join('、')}</p>}
              {pendingWorkspaceNames.length > 0 && (
                <p role="status">等待同步：{pendingWorkspaceNames.join('、')}</p>
              )}
              {!listBusy && !running.length && <p>已同步的工作空间中暂无运行中的会话。</p>}
              {running.map((session) => {
                const current = session.workspaceId === workspaceId && session.id === selected;
                return (
                  <button
                    type="button"
                    key={workspaceSessionKey(session)}
                    className={cx(current && 'active')}
                    aria-current={current ? 'page' : undefined}
                    onClick={() => {
                      close();
                      if (!current) onSelectSession(session);
                    }}
                  >
                    <div>
                      <strong>{session.title || '未命名会话'}</strong>
                      <small>
                        {session.workspaceName} · {session.project} · {relative(session.updatedAt)}
                      </small>
                    </div>
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                );
              })}
              {running.length < total && (
                <button type="button" disabled={listBusy} onClick={() => void loadList(true)}>
                  {listBusy ? '正在加载…' : '加载更多'}
                </button>
              )}
            </div>
            {mobile && <footer>{closeButton}</footer>}
          </div>
        </dialog>
      )}
    </>
  );
}
