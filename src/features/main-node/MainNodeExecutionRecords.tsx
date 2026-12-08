import { ArrowUpRight, ChevronDown } from 'lucide-react';
import { useId, useState } from 'react';
import { date, time } from '../../shared/format';
import { Status } from '../../shared/ui/Status';
import { useMainNodeExecutions } from './useMainNodeExecutions';

const unavailable = {
  offline: '目标节点离线',
  'missing-workspace': '目标工作空间不可用',
  'missing-session': '目标会话暂不可见',
  upgrade: '更新目标 Client 后可读取会话状态',
  unavailable: '目标会话状态暂不可读',
};

export function MainNodeExecutionRecords({
  revision,
  sessionId,
  online,
}: {
  revision: string;
  sessionId: string;
  online: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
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
  return (
    <aside className="main-node-records" aria-label="执行记录" data-expanded={expanded}>
      <h2>执行记录</h2>
      <button
        type="button"
        className="main-node-records-toggle"
        aria-controls={panelId}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        执行记录 <ChevronDown size={16} aria-hidden="true" />
      </button>
      <div id={panelId} className="main-node-records-body">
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
                const href =
                  '/?' +
                  new URLSearchParams({ workspace: workspaceId, session: sessionId, view: 'all' });
                return (
                  <li className="main-node-record" key={`${workspaceId}:${sessionId}`}>
                    {workspaceName ? (
                      <a href={href}>
                        {title}
                        <ArrowUpRight size={14} aria-hidden="true" />
                      </a>
                    ) : (
                      <strong>{title}</strong>
                    )}
                    <p>
                      {[workspaceName ?? workspaceId, session?.project].filter(Boolean).join(' / ')}
                    </p>
                    <div className="main-node-record-status">
                      {target.state !== 'available' && <span>{unavailable[target.state]}</span>}
                      {session && (
                        <span>
                          {state === 'source-offline' || target.state !== 'available'
                            ? '上次会话状态'
                            : '会话状态'}
                          <Status status={session.status} />
                        </span>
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
        {snapshot?.limited && <p>部分较早或过大的日志记录未纳入。</p>}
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
    </aside>
  );
}
