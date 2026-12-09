import { ArrowUpRight, CheckCircle2, X, XCircle } from 'lucide-react';
import { time } from '../../shared/format';
import { isMainNodeRoute, isOverviewRoute, mainNodePath, navigateMainNode, navigateWorkspace } from '../../workspace-scope';
import { useCompletionNotifications } from './useCompletionNotifications';

export function CompletionNotifications() {
  const { notifications, pending, error, dismiss, dismissAll } = useCompletionNotifications();
  if (!notifications.length) return null;
  return (
    <section
      className="completion-notifications"
      aria-label="任务通知"
      aria-live="polite"
      aria-relevant="additions"
    >
      {notifications.length > 1 && (
        <div className="completion-notifications-header">
          <span>{notifications.length} 条任务通知</span>
          <button disabled={pending} onClick={() => void dismissAll()}>
            全部关闭
          </button>
        </div>
      )}
      {error && (
        <div className="completion-notification-error" role="alert">
          {error}
        </div>
      )}
      {notifications
        .slice(-3)
        .reverse()
        .map((item) => {
          const title = item.title || '未命名会话';
          const failed = item.status === 'failed';
          const StatusIcon = failed ? XCircle : CheckCircle2;
          const params = new URLSearchParams({
            workspace: item.workspaceId,
            session: item.sessionId,
          });
          if (item.mainNode) {
            params.set('view', 'attention');
            params.set('result', item.mainNode.turnId);
          }
          const managing = item.managingSession;
          const ownerUrl = managing && mainNodePath + '?' + new URLSearchParams({
            workspace: managing.workspaceId, project: managing.projectId, session: managing.sessionId,
          });
          const original = (item.mainNode || isOverviewRoute() || isMainNodeRoute() ? '/' : location.pathname) + '?' + params;
          const origin = item.mainNode?.origin;
          const sourceUrl = origin && '/?' + new URLSearchParams({
            workspace: item.workspaceId, session: origin.sessionId, view: 'attention', result: origin.turnId,
          });
          return (
            <article className="completion-notification" data-status={item.status} key={item.id}>
              <StatusIcon className="completion-notification-icon" size={21} aria-hidden="true" />
              <div className="completion-notification-body">
                <a
                  href={ownerUrl || original}
                  aria-disabled={pending}
                  onClick={async (event) => {
                    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    if (!await dismiss(item.id)) return;
                    if (ownerUrl) {
                      if (isMainNodeRoute()) navigateMainNode(ownerUrl);
                      else location.assign(ownerUrl);
                    } else navigateWorkspace(item.workspaceId, item.sessionId, item.mainNode ? params : undefined);
                  }}
                  aria-label={`查看${failed ? '失败' : '已完成'}会话：${title}`}
                >
                  <span className="completion-notification-label">
                    {failed ? '任务失败' : '任务已完成'}
                  </span>
                  <strong>{title}</strong>
                  <small>
                    {item.workspaceName} · {time(item.completedAt)}
                  </small>
                  <span className="completion-notification-open">
                    {ownerUrl ? '打开负责会话' : '查看会话'} <ArrowUpRight size={14} aria-hidden="true" />
                  </span>
                </a>
                {ownerUrl && <a href={original}>{sourceUrl ? '查看收尾轮次' : '查看原始轮次'}</a>}
                {sourceUrl && <a href={sourceUrl}>查看来源轮次</a>}
                {item.mainNode?.resumeFailed && <small>主会话续跑投递失败</small>}
                {!!item.mainNode?.issueCount && (
                  <div className="completion-notification-issues">
                    <small>{item.mainNode.issueCount} 个子任务未成功</small>
                    {item.mainNode.issues.map((issue) => {
                      const key = issue.workspaceId + ':' + issue.requestId;
                      if (!issue.sessionId)
                        return <small key={key}>请求 {issue.requestId.slice(-8)}</small>;
                      const target = new URLSearchParams({
                        workspace: issue.workspaceId,
                        session: issue.sessionId,
                        view: 'attention',
                      });
                      if (issue.turnId) target.set('result', issue.turnId);
                      return (
                        <a key={key} href={`/?${target}`}>
                          子会话 {issue.sessionId.slice(-8)}
                        </a>
                      );
                    })}
                    {item.mainNode.issueCount > item.mainNode.issues.length && (
                      <small>打开主会话查看其余子任务</small>
                    )}
                  </div>
                )}
              </div>
              <button
                className="completion-notification-close"
                disabled={pending}
                onClick={() => void dismiss(item.id)}
                aria-label={`关闭通知：${title}`}
                title="关闭通知"
              >
                <X size={16} aria-hidden="true" />
              </button>
            </article>
          );
        })}
      {notifications.length > 3 && (
        <div className="completion-notifications-more">另有 {notifications.length - 3} 条通知</div>
      )}
    </section>
  );
}
