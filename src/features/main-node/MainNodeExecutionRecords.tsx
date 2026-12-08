import { ChevronRight, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { date, relative, time } from '../../shared/format';
import { Status } from '../../shared/ui/Status';
import type { User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import { Detail } from '../session/SessionDetail';
import { useSessionDetail } from '../session/useSessionDetail';
import { ExecutionCount, type ExecutionCountProps } from './ExecutionCount';
import { useMainNodeExecutions } from './useMainNodeExecutions';

const unavailable = {
  offline: '目标节点离线',
  'missing-workspace': '目标工作空间不可用',
  'missing-session': '目标会话暂不可见',
  upgrade: '更新目标 Client 后可读取会话状态',
  unavailable: '目标会话状态暂不可读',
};

type SelectedExecution = { workspaceId: string; sessionId: string; workspaceName: string };

export function MainNodeExecutionRecords({
  revision,
  sessionId,
  online,
  user,
  workspaces,
  sheet,
  executionCount,
}: {
  revision: string;
  sessionId: string;
  online: boolean;
  user: User;
  workspaces: ManagedWorkspace[];
  sheet?: { open: boolean; onClose: () => void };
  executionCount: ExecutionCountProps;
}) {
  const [selected, setSelected] = useState<SelectedExecution>();
  const countId = useId();
  const { snapshot, state, offset, previousPage, nextPage } = useMainNodeExecutions(
    revision,
    sessionId,
    online,
  );
  const records = snapshot?.records ?? [];
  const messages = {
    loading: '正在读取执行记录…',
    available: records.length ? '' : '此主会话暂无已确认的执行记录。',
    'source-offline': records.length
      ? '主节点离线，显示上次读取的执行记录。'
      : '主节点离线，暂无法读取执行记录。',
    'source-upgrade': '更新主节点 Client 后可读取执行记录。',
    'source-unavailable': '主会话的执行日志暂不可读。',
    'server-upgrade': '更新 Monitor Server 后可读取执行记录。',
    error: snapshot?.error || '暂时无法读取执行记录。',
  };
  const list = (
    <div className="main-node-records-body">
      {messages[state] && <p role="status">{messages[state]}</p>}
      {records.length > 0 && (
        <ul>
          {records.map(
            ({
              workspaceId,
              workspaceName,
              sessionId,
              target,
              lastKnown,
              dispatchedAt,
              dispatchCount,
            }) => {
              const session = target.state === 'available' ? target.session : lastKnown;
              const title = session?.title || `目标会话 ${sessionId.slice(0, 8)}`;
              const updatedAt = session?.updatedAt ?? 0;
              const lastActive = new Date(updatedAt);
              return (
                <li className="main-node-record" key={`${workspaceId}:${sessionId}`}>
                  {workspaceName ? (
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      onClick={(event) => {
                        event.currentTarget.focus({ preventScroll: true });
                        setSelected({ workspaceId, sessionId, workspaceName });
                      }}
                    >
                      {title}
                      <ChevronRight size={16} aria-hidden="true" />
                    </button>
                  ) : (
                    <strong>{title}</strong>
                  )}
                  <p>
                    {[workspaceName ?? workspaceId, session?.project].filter(Boolean).join(' / ')}
                  </p>
                  <div className="main-node-record-status">
                    {target.state !== 'available' && <span>{unavailable[target.state]}</span>}
                    {session && (
                      <div className="main-node-record-session">
                        <span>
                          {state === 'source-offline' || target.state !== 'available'
                            ? '上次会话状态'
                            : '会话状态'}
                          <Status status={session.status} />
                        </span>
                        {lastActive.getTime() > 0 && (
                          <time
                            dateTime={lastActive.toISOString()}
                            title={`最后活跃于 ${lastActive.toLocaleString('zh-CN')}`}
                          >
                            {relative(updatedAt)}
                          </time>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="main-node-record-delivery">
                    <span>投递 {dispatchCount} 次</span>
                    {dispatchedAt > 0 && (
                      <time dateTime={new Date(dispatchedAt).toISOString()}>
                        {date(dispatchedAt)} {time(dispatchedAt)}
                      </time>
                    )}
                  </div>
                </li>
              );
            },
          )}
        </ul>
      )}
      {snapshot?.limited && <p>部分日志记录尚未纳入。</p>}
      {(offset > 0 || snapshot?.hasMore) && (
        <nav className="main-node-record-pages" aria-label="执行记录分页">
          <button
            className="secondary"
            type="button"
            onClick={previousPage}
            disabled={!online || !offset}
          >
            上一页
          </button>
          <button
            className="secondary"
            type="button"
            onClick={nextPage}
            disabled={!online || state !== 'available' || !snapshot?.hasMore}
          >
            下一页
          </button>
        </nav>
      )}
    </div>
  );
  return (
    <>
      {sheet ? (
        sheet.open && (
          <ExecutionDialog
            className="main-node-records-sheet"
            title="执行记录"
            executionCount={executionCount}
            onClose={sheet.onClose}
          >
            {list}
          </ExecutionDialog>
        )
      ) : (
        <aside className="main-node-records" aria-label="执行记录">
          <h2 aria-describedby={countId}>
            执行记录 <ExecutionCount {...executionCount} descriptionId={countId} />
          </h2>
          {list}
        </aside>
      )}
      {selected && (
        <ExecutionDetail
          key={`${selected.workspaceId}:${selected.sessionId}`}
          execution={selected}
          workspace={workspaces.find(({ id }) => id === selected.workspaceId)}
          user={user}
          onClose={() => setSelected(undefined)}
        />
      )}
    </>
  );
}

function ExecutionDetail({
  execution: { workspaceId, sessionId, workspaceName },
  workspace,
  user,
  onClose,
}: {
  execution: SelectedExecution;
  workspace?: ManagedWorkspace;
  user: User;
  onClose: () => void;
}) {
  const [notice, setNotice] = useState('');
  const mounted = useRef(false);
  const name = workspace?.name ?? workspaceName;
  const online = !!workspace?.online;
  const detail = useSessionDetail(sessionId, workspaceId, { poll: true, enabled: online });
  const { page } = detail;
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const refresh = () => {
    if (mounted.current && online) void detail.loadDetail(sessionId);
  };
  return (
    <ExecutionDialog
      className="main-node-execution-detail"
      title="执行会话详情"
      workspaceName={name}
      onClose={onClose}
    >
      <Detail
        user={user}
        page={page}
        workspaceId={workspaceId}
        workspaceName={name}
        connected={online}
        offline={!online}
        reconnect={online ? page?.reconnect : undefined}
        loading={online && detail.detailBusy}
        syncing={detail.detailSyncing}
        error={detail.detailError}
        outlineData={detail.outlineData}
        outlineError={detail.outlineError}
        onOutlineEntry={detail.loadOutlineEntry}
        onRetry={refresh}
        onOlder={() => detail.loadDetail(sessionId, true, page?.before ?? undefined)}
        onMessageSent={refresh}
        draftKey={`codex-monitor.execution-draft.${user.id}.${sessionId}`}
        notify={setNotice}
      />
      {notice && (
        <div className="toast" role="status" onClick={() => setNotice('')}>
          {notice}
        </div>
      )}
    </ExecutionDialog>
  );
}

function ExecutionDialog({
  className,
  title,
  workspaceName,
  executionCount,
  children,
  onClose,
}: {
  className: string;
  title: string;
  workspaceName?: string;
  executionCount?: ExecutionCountProps;
  children: ReactNode;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const countId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className={`main-node-execution-dialog ${className}`}
      aria-labelledby={heading}
      aria-describedby={executionCount ? countId : undefined}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
    >
      <header className="main-node-execution-dialog-header">
        <h2 id={heading}>{title}</h2>
        {executionCount && <ExecutionCount {...executionCount} descriptionId={countId} />}
        {workspaceName && <span title={workspaceName}>{workspaceName}</span>}
        <button type="button" className="icon-button" aria-label={`关闭${title}`} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      {children}
    </dialog>
  );
}
