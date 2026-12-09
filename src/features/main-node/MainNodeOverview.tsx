import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { MainNodeSession, MainNodeTarget } from '../../control-types';
import { Popover } from '../../shared/ui/Popover';
import type { User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import { useAttention } from '../attention/useAttention';
import type { useTaskWatches } from '../attention/useTaskWatches';
import { RunningOverviewDialog } from '../workspace/RunningOverview';
import { overviewTasks, taskKey } from '../workspace/running-overview-model';
import { ExecutionCount, executionCountDescription, sessionExecutionCount } from './ExecutionCount';
import {
  MainNodeExecutionDetail,
  MainNodeExecutionRecords,
} from './MainNodeExecutionRecords';
import { isMainNodeSession } from './useMainNode';
import type { ExecutionSelection } from './useMainNodeExecutions';
import { useLinkedRunningMainNodeSession, type useMainNodeRunningSessions } from './useMainNodeSessionList';

export function MainNodeOverview({
  user,
  target,
  workspace,
  workspaces,
  list,
  selected,
  executionTopbar,
  canSend,
  composeUrl,
  taskWatches,
  onOpenSession,
  onClose,
}: {
  user: User;
  target: MainNodeTarget;
  workspace: ManagedWorkspace | null;
  workspaces: ManagedWorkspace[];
  list: ReturnType<typeof useMainNodeRunningSessions>;
  selected?: string;
  executionTopbar?: (workspaceId: string, label: string) => ReactNode;
  canSend: boolean;
  composeUrl: string;
  taskWatches: ReturnType<typeof useTaskWatches>;
  onOpenSession: (sessionId: string) => void;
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
      onOpenSession={(_, sessionId) => {
        if (parents.has(sessionId)) onOpenSession(sessionId);
      }}
      onClose={onClose}
      catalog={{
        id: `main-node.${target.revision}`,
        tasks,
        initialTask: selected ? JSON.stringify([target.workspaceId, selected]) : undefined,
        total: list.total,
        empty,
        loadMore: loadMore ? () => void list.loadList(true) : undefined,
        loadingMore: list.listBusy,
        paneOptions: (sessionId) => {
          const item = parents.get(sessionId);
          return {
            acceptsSession: (session) => !!item && isMainNodeSession(session, target.projectPath),
            displayActivity: item,
            canSend,
            messageUrl: `${composeUrl}/${sessionId}/messages`,
            draftKey: `codex-monitor.main-node-overview-draft.${user.id}.${sessionId}`,
            headerActions: item && (
              <OverviewExecutionPopover
                session={item}
                revision={target.revision}
                online={online}
                workspaces={workspaces}
                user={user}
                taskWatches={taskWatches}
                executionTopbar={executionTopbar}
              />
            ),
          };
        },
      }}
    />
  );
}

type OverviewExecutionProps = {
  session: MainNodeSession;
  revision: string;
  online: boolean;
  workspaces: ManagedWorkspace[];
  user: User;
  taskWatches: ReturnType<typeof useTaskWatches>;
  executionTopbar?: (workspaceId: string, label: string) => ReactNode;
};

function OverviewExecutionPopover(props: OverviewExecutionProps) {
  const count = sessionExecutionCount(props.session, props.online, false);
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

function OverviewExecutionList({ session, revision, online, workspaces, user, taskWatches, executionTopbar }: OverviewExecutionProps) {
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
        executionCount={sessionExecutionCount(session, online, false)}
        onOpen={setExecution}
      />
      {execution && (
        <MainNodeExecutionDetail
          execution={execution}
          workspace={workspace}
          user={user}
          taskWatches={taskWatches}
          onClose={() => setExecution(undefined)}
          mobileTopbar={executionTopbar?.(execution.workspaceId, workspace?.name ?? execution.workspaceName)}
        />
      )}
    </>
  );
}
