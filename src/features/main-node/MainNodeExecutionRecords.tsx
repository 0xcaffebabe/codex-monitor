import { ChevronRight, X } from 'lucide-react';
import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { mainNodeExecutionPreview, usesMainNodeSessionActivity } from '../../control-types';
import { date, relative, time } from '../../shared/format';
import { pendingStatus, Status } from '../../shared/ui/Status';
import { useMediaQuery } from '../../shared/useMediaQuery';
import { openWorkspaceSession } from '../../workspace-scope';
import type { User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import type { useTaskWatches } from '../attention/useTaskWatches';
import { ContextUsageRing } from '../control/ContextUsageRing';
import { Detail } from '../session/SessionDetail';
import { useSessionDetail } from '../session/useSessionDetail';
import { ExecutionCount, type ExecutionCountProps } from './ExecutionCount';
import { executionDeliveryLabel } from './execution-delivery';
import { executionDetailScope, useExecutionInteraction, useMainNodeExecutions, type ExecutionSelection } from './useMainNodeExecutions';

const unavailable = {
  offline: '目标节点离线',
  'missing-workspace': '目标工作空间不可用',
  'missing-session': '目标会话暂不可见',
  upgrade: '更新目标 Client 后可读取会话状态',
  unavailable: '目标会话状态暂不可读',
};
const deliveryStatus = {
  failed: '投递失败',
  cancelled: '投递已取消',
  offline: '目标节点离线，投递待确认',
  queued: '消息排队中',
  unconfirmed: '投递待确认',
};

export function MainNodeExecutionTrigger({
  executionCount,
  open,
  onOpen,
}: {
  executionCount: ExecutionCountProps;
  open: boolean;
  onOpen: () => void;
}) {
  const countId = useId();
  return (
    <button
      type="button"
      className="main-node-children-trigger"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-describedby={countId}
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        onOpen();
      }}
    >
      子会话
      <ExecutionCount {...executionCount} descriptionId={countId} />
    </button>
  );
}

export function MainNodeExecutionRecords({
  revision,
  sessionId,
  sessionTitle,
  online,
  enabled = true,
  refreshVersion,
  sheet,
  executionCount,
  onOpen,
}: {
  revision: string;
  sessionId: string;
  sessionTitle?: string;
  online: boolean;
  enabled?: boolean;
  refreshVersion?: number;
  sheet?: { open: boolean; onClose: () => void };
  executionCount: ExecutionCountProps;
  onOpen: (execution: ExecutionSelection) => void;
}) {
  const countId = useId();
  const { snapshot, state, offset, previousPage, nextPage } = useMainNodeExecutions(
    revision,
    sessionId,
    online,
    enabled && (!sheet || sheet.open),
    refreshVersion,
  );
  const records = snapshot?.records ?? [];
  const issues = snapshot?.deliveryIssues ?? [];
  const messages = {
    loading: '正在读取执行记录…',
    available: records.length || issues.length ? '' : snapshot?.limited
      ? '执行关联同步中。'
      : '此主会话暂无已确认的执行记录。',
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
      {!!issues.length && (
        <ul aria-label="投递状态">
          {issues.map(({ requestId, workspaceName, originTurnId, originSessionId, state }) => (
            <li key={workspaceName + ':' + requestId} className="main-node-record main-node-record-issue">
              <strong>{deliveryStatus[state]} · {workspaceName}</strong>
              <span>请求 {requestId}</span>
              {originSessionId && <span>来源主会话 {originSessionId}</span>}
              <span>{originSessionId ? '来源轮次' : '主轮次'} {originTurnId}</span>
            </li>
          ))}
        </ul>
      )}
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
              dispatches,
              binding,
            }) => {
              const session = target.state === 'available' ? target.session : lastKnown;
              const preview =
                state === 'available' && target.state === 'available' && target.session.latestActivity
                  ? mainNodeExecutionPreview(target.session.latestActivity.text)
                  : '';
              const context = state === 'available' && target.state === 'available'
                ? target.session.context
                : undefined;
              const pending = state === 'available' && target.state === 'available'
                ? pendingStatus(target.session.interaction) : undefined;
              const title = session?.title || `目标会话 ${sessionId.slice(0, 8)}`;
              const showSessionActivity = !!(session && binding && usesMainNodeSessionActivity(binding));
              const delivery = executionDeliveryLabel(binding);
              const previous = !showSessionActivity && binding?.state !== 'turn' ? binding?.previousTurn?.activity : undefined;
              const updatedAt = session?.updatedAt ?? 0;
              const lastActive = new Date(updatedAt);
              const rounds = new Set(dispatches?.flatMap(({ turnId }) => turnId ? [turnId] : [])).size;
              return (
                <li className="main-node-record" key={`${workspaceId}:${sessionId}`}>
                  {workspaceName ? (
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      onClick={(event) => {
                        event.currentTarget.focus({ preventScroll: true });
                        onOpen({ workspaceId, sessionId, workspaceName, binding });
                      }}
                    >
                      <span title={title}>{title}</span>
                      <ChevronRight size={16} aria-hidden="true" />
                    </button>
                  ) : (
                    <strong>{title}</strong>
                  )}
                  <p>
                    {[workspaceName ?? workspaceId, session?.project].filter(Boolean).join(' / ')}
                  </p>
                  {preview && (
                    <p className="main-node-record-preview" title={preview}>
                      {preview}
                    </p>
                  )}
                  <div className="main-node-record-status">
                    {target.state !== 'available' && <span>{unavailable[target.state]}</span>}
                    {session && (
                      <div className="main-node-record-session">
                        <span>
                          {state === 'source-offline' || target.state !== 'available'
                            ? '上次会话状态'
                            : '会话状态'}
                          <Status status={session.status} />
                          {pending && <Status status={pending} />}
                          {delivery && <span>{delivery}</span>}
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
                    {previous && <div className="main-node-record-session"><span>上次确认轮次 <Status status={previous.status} /></span></div>}
                    <div className="main-node-record-context">
                      {context?.percent != null
                        ? <ContextUsageRing context={context} showPercent />
                        : <span>上下文 —</span>}
                    </div>
                  </div>
                  <div className="main-node-record-delivery">
                    <span>投递 {dispatchCount} 次</span>
                    {rounds > 0 && <span>执行 {rounds} 轮</span>}
                    {dispatchedAt > 0 && (
                      <time dateTime={new Date(dispatchedAt).toISOString()}>
                        {date(dispatchedAt)} {time(dispatchedAt)}
                      </time>
                    )}
                  </div>
                  {!!dispatches?.length && (
                    <details className="main-node-record-dispatches">
                      <summary>投递和轮次</summary>
                      <ol>
                        {dispatches.map(({ requestId, originTurnId, originSessionId, turnId }) => (
                          <li key={requestId}>
                            <span>请求 {requestId}</span>
                            {originSessionId && <span>来源主会话 {originSessionId}</span>}
                            <span>{originSessionId ? '来源轮次' : '主轮次'} {originTurnId}</span>
                            {turnId && workspaceName ? (
                              <button type="button" onClick={() => onOpen({
                                workspaceId, sessionId, workspaceName,
                                binding: binding?.state === 'turn' && binding.turnId === turnId ? binding :
                                  { state: 'turn', turnId, managing: false },
                              })}>执行轮次 {turnId}</button>
                            ) : <span>执行轮次待确认</span>}
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}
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
            subtitle={sessionTitle}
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
    </>
  );
}

export function MainNodeExecutionDetail({
  execution: { workspaceId, sessionId, workspaceName, binding },
  workspace,
  user,
  taskWatches,
  onClose,
  onOpenOverview,
  mobileTopbar,
  transferred,
  suspended = false,
}: {
  execution: ExecutionSelection;
  workspace?: ManagedWorkspace;
  user: User;
  taskWatches: ReturnType<typeof useTaskWatches>;
  onClose: () => void;
  onOpenOverview?: () => void;
  mobileTopbar?: ReactNode;
  transferred?: boolean;
  suspended?: boolean;
}) {
  const [notice, setNotice] = useState('');
  const mounted = useRef(false);
  const mobile = useMediaQuery('(max-width: 760px)');
  const name = workspace?.name ?? workspaceName;
  const online = !!workspace?.online;
  const turnId = binding?.state === 'turn' ? binding.turnId : undefined;
  const detail = useSessionDetail(sessionId, workspaceId, { poll: true, enabled: online && !suspended, turnId });
  const { page } = detail;
  const scope = executionDetailScope(binding, page, transferred);
  const interaction = useExecutionInteraction(workspaceId, sessionId, online && !suspended && user.role === 'admin' && scope.canHandle);
  const anchor = useMemo(() => turnId ? { turnId } : undefined, [turnId]);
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
      subtitle={name}
      hideHeader={mobile}
      onClose={onClose}
    >
      {mobile && mobileTopbar}
      <Detail
        user={user}
        page={page}
        workspaceId={workspaceId}
        workspaceName={name}
        pendingInteraction={interaction}
        showSessionStatusWithPending
        canSend={!suspended}
        readOnly={scope.readOnlyReason ? {
          reason: scope.readOnlyReason,
          action: { label: '打开当前会话', run: () => openWorkspaceSession(workspaceId, sessionId) },
        } : undefined}
        showApprovals={!suspended && scope.canHandle}
        displayActivity={scope.display}
        showWorkspaceInHeader
        onBack={mobile ? onClose : undefined}
        backLabel="关闭执行会话详情"
        onOpenOverview={page && workspace ? onOpenOverview : undefined}
        taskWatch={taskWatches.forSession(workspaceId, sessionId, page?.session.archived)}
        connected={online}
        offline={!online}
        reconnect={online ? page?.reconnect : undefined}
        loading={online && detail.detailBusy}
        syncing={detail.detailSyncing}
        error={detail.detailError}
        outlineData={detail.outlineData}
        outlineError={detail.outlineError}
        onOutlineEntry={detail.loadOutlineEntry}
        focusAnchor={anchor}
        onLoadAnchor={detail.loadAnchor}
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
  subtitle,
  executionCount,
  hideHeader,
  children,
  onClose,
}: {
  className: string;
  title: string;
  subtitle?: string;
  executionCount?: ExecutionCountProps;
  hideHeader?: boolean;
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
      aria-labelledby={hideHeader ? undefined : heading}
      aria-label={hideHeader ? title : undefined}
      aria-describedby={executionCount ? countId : undefined}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
    >
      {!hideHeader && <header className="main-node-execution-dialog-header">
        <h2 id={heading}>{title}</h2>
        {executionCount && <ExecutionCount {...executionCount} descriptionId={countId} />}
        {subtitle && <span title={subtitle}>{subtitle}</span>}
        <button type="button" className="icon-button" aria-label={`关闭${title}`} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>}
      {children}
    </dialog>
  );
}
