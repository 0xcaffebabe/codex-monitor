import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { mainNodeSessionPresentation, type MainNodeSession, type MainNodeTarget } from '../../control-types';
import { Popover } from '../../shared/ui/Popover';
import type { Session, User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import { useAttention } from '../attention/useAttention';
import type { useTaskWatches } from '../attention/useTaskWatches';
import { RunningOverviewDialog } from '../workspace/RunningOverview';
import { overviewTasks, taskKey, type RunningTask } from '../workspace/running-overview-model';
import { ExecutionCount, executionCountDescription, sessionExecutionCount, type ExecutionCountProps } from './ExecutionCount';
import {
  MainNodeExecutionDetail,
  MainNodeExecutionRecords,
} from './MainNodeExecutionRecords';
import { MainNodeOverviewHeader } from './MainNodeOverviewHeader';
import { isMainNodeSession } from './useMainNode';
import { useMainNodeExecutionCounts } from './useMainNodeExecutionCounts';
import type { ExecutionSelection } from './useMainNodeExecutions';
import { useLinkedRunningMainNodeSession, type useMainNodeRunningSessions } from './useMainNodeSessionList';

export function MainNodeOverview({
  user,
  target,
  workspace,
  workspaces,
  list,
  selected,
  canSend,
  composeUrl,
  taskWatches,
  headerActions,
  sessionList,
  renderDialogs,
  onCreate,
  onReturn,
  onOpenSession,
  onSelectSession,
  onClose,
}: {
  user: User;
  target: MainNodeTarget;
  workspace: ManagedWorkspace | null;
  workspaces: ManagedWorkspace[];
  list: ReturnType<typeof useMainNodeRunningSessions>;
  selected?: string;
  canSend: boolean;
  composeUrl: string;
  taskWatches: ReturnType<typeof useTaskWatches>;
  headerActions: ReactNode;
  sessionList: ReactNode;
  renderDialogs: (showTask: (task: RunningTask) => void) => ReactNode;
  onCreate?: () => void;
  onReturn: () => void;
  onOpenSession: (sessionId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onClose: () => void;
}) {
  const [ready, setReady] = useState(false);
  const online = !!workspace?.online;
  const sources = useMemo(() => (workspace ? [workspace] : []), [workspace]);
  const attention = useAttention(sources, user.id);
  const taskAttention = new Map(
    overviewTasks(attention.groups).map((task) => [taskKey(task), task]),
  );
  const linkedId =
    online && list.sessions.length < list.total && !list.sessions.some(({ id }) => id === selected)
      ? selected
      : undefined;
  const linked = useLinkedRunningMainNodeSession(target, workspace, linkedId);
  const loadingLinkedParent = !ready && !!linkedId && !linked.session && linked.busy;
  const parents = new Map(
    [...(linked.session ? [linked.session] : []), ...list.sessions]
      .filter((session) => !session.archived && isMainNodeSession(session, target.projectPath))
      .map((session) => [session.id, session]),
  );
  const tasks = workspace && !loadingLinkedParent
    ? [...parents.values()].map((session) => {
        const task = { workspace, session };
        const live = taskAttention.get(taskKey(task));
        return {
          ...task,
          approval: session.hasPendingApproval || live?.approval ? (true as const) : undefined,
          questions: live?.questions,
        };
      })
    : [];
  const loaded = list.workspaceTotals.has(target.workspaceId) && !loadingLinkedParent;
  useEffect(() => {
    if (loaded) setReady(true);
  }, [loaded]);
  const loadMore = online && !list.error && list.sessions.length < list.total;
  const empty = list.error ? (
    <div role="alert">
      {list.error}{' '}
      <button className="secondary" type="button" onClick={() => void list.loadList(false, true)}>
        重试
      </button>
    </div>
  ) : (
    <span role="status">
      {list.listBusy || loadingLinkedParent
        ? '正在读取主会话…'
        : online ? '暂无运行中的主会话。' : '节点连接后将读取主会话。'}
    </span>
  );

  return (
    <RunningOverviewDialog
      user={user}
      groups={attention.groups}
      workspaceId={target.workspaceId}
      taskWatches={taskWatches}
      onRefresh={() => {
        attention.refresh();
        void list.loadList(false, true);
      }}
      onOpenSession={(_, sessionId) => onOpenSession(sessionId)}
      onClose={onClose}
      catalog={{
        id: `main-node.${target.revision}`,
        tasks,
        initialTask: selected ? JSON.stringify([target.workspaceId, selected]) : undefined,
        onSelectSession,
        total: list.total,
        empty,
        loadMore: loadMore ? () => void list.loadList(true) : undefined,
        loadingMore: list.listBusy,
        renderHeader: ({ headingId, runningCount, syncAction, layoutAction }) => (
          <MainNodeOverviewHeader
            target={target}
            workspace={workspace}
            headingId={headingId}
            runningCount={runningCount}
            layoutActions={<>{syncAction}{sessionList}{layoutAction}</>}
            tools={headerActions}
            onCreate={onCreate}
            onReturn={onReturn}
            onClose={onClose}
          />
        ),
        renderDialogs,
        renderPane: (task, render) => (
          <MainNodeOverviewPane
            task={task}
            active={parents.get(task.session.id)}
            complete={loaded && list.sessions.length >= list.total}
            target={target}
            workspace={workspace}
          >
            {({ displayActivity, count, dismissible, transferred }) => render({
              acceptsSession: (session) => isMainNodeSession(session, target.projectPath),
              displayActivity,
              canSend,
              dismissible,
              messageUrl: `${composeUrl}/${task.session.id}/messages`,
              draftKey: `codex-monitor.main-node-overview-draft.${user.id}.${task.session.id}`,
              headerActions: (
                <OverviewExecutionPopover
                  session={task.session}
                  count={count}
                  transferred={transferred}
                  revision={target.revision}
                  online={online}
                  workspaces={workspaces}
                  user={user}
                  taskWatches={taskWatches}
                />
              ),
            })}
          </MainNodeOverviewPane>
        ),
      }}
    />
  );
}

function MainNodeOverviewPane({ task, active, complete, target, workspace, children }: {
  task: RunningTask;
  active?: MainNodeSession;
  complete: boolean;
  target: MainNodeTarget;
  workspace: ManagedWorkspace | null;
  children: (options: {
    displayActivity: (session?: Session) => MainNodeSession | Session | undefined;
    count: ExecutionCountProps;
    transferred: boolean;
    dismissible: boolean;
  }) => ReactNode;
}) {
  const { id } = task.session;
  const online = !!workspace?.online;
  // A running parent can leave the loaded prefix when a more recent parent enters it.
  const linked = useLinkedRunningMainNodeSession(target, workspace, online && !active && !complete ? id : undefined);
  const item = active ?? linked.session;
  const counts = useMainNodeExecutionCounts(target.revision, online, item ? [] : [id]);
  const activity = counts.activities[id];
  return children({
    displayActivity: (session) => item ?? (session && mainNodeSessionPresentation(session, activity)),
    count: item ? sessionExecutionCount(item, online, false) : { count: counts.counts[id], state: counts.state },
    transferred: !!(item?.managingSessionId ?? counts.counts[id]?.managingSessionId),
    dismissible: online && !item && !activity?.running && (complete || linked.loaded),
  });
}

type OverviewExecutionProps = {
  session: RunningTask['session'];
  count: ExecutionCountProps;
  transferred: boolean;
  revision: string;
  online: boolean;
  workspaces: ManagedWorkspace[];
  user: User;
  taskWatches: ReturnType<typeof useTaskWatches>;
};

function OverviewExecutionPopover(props: OverviewExecutionProps) {
  const { count } = props;
  return (
    <Popover
      label="子会话"
      panelLabel="执行记录"
      description={executionCountDescription(count)}
      suffix={<ExecutionCount {...count} />}
      className="main-node-children-trigger"
      panelClassName="main-node-execution-popover"
      placement="auto"
    >
      {(_, open) => open && <OverviewExecutionList {...props} />}
    </Popover>
  );
}

function OverviewExecutionList({
  session, count, transferred, revision, online, workspaces, user, taskWatches,
}: OverviewExecutionProps) {
  const [execution, setExecution] = useState<ExecutionSelection>();
  const workspace = execution && workspaces.find(({ id }) => id === execution.workspaceId);
  const title = session.title || '未命名会话';
  return (
    <>
      <p className="main-node-execution-popover-title" title={title}>{title}</p>
      <MainNodeExecutionRecords
        revision={revision}
        sessionId={session.id}
        online={online}
        executionCount={count}
        onOpen={setExecution}
      />
      {execution && (
        <MainNodeExecutionDetail
          execution={execution}
          workspace={workspace}
          user={user}
          taskWatches={taskWatches}
          transferred={transferred}
          onClose={() => setExecution(undefined)}
        />
      )}
    </>
  );
}
