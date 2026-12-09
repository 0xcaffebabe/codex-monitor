import { ListFilter } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type { MainNodeTarget } from '../../control-types';
import { Popover } from '../../shared/ui/Popover';
import type { Session, User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import { useAttention } from '../attention/useAttention';
import type { useTaskWatches } from '../attention/useTaskWatches';
import { RunningOverviewDialog } from '../workspace/RunningOverview';
import { overviewTasks, taskKey } from '../workspace/running-overview-model';
import { sessionExecutionCount, type ExecutionCountProps } from './ExecutionCount';
import {
  MainNodeExecutionDetail,
  MainNodeExecutionRecords,
  MainNodeExecutionTrigger,
} from './MainNodeExecutionRecords';
import { MainNodeSessionFilters } from './MainNodeSessionList';
import { isMainNodeSession } from './useMainNode';
import type { ExecutionSelection } from './useMainNodeExecutions';
import type { useMainNodeSessionList } from './useMainNodeSessionList';

type OverviewParent = { session: Session; count: ExecutionCountProps; pendingApproval?: boolean };

export function MainNodeOverview({
  user,
  target,
  workspace,
  workspaces,
  list,
  selected,
  selectedParent,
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
  list: ReturnType<typeof useMainNodeSessionList>;
  selected?: string;
  selectedParent?: OverviewParent;
  canSend: boolean;
  composeUrl: string;
  taskWatches: ReturnType<typeof useTaskWatches>;
  onOpenSession: (sessionId: string) => void;
  onClose: () => void;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const [parent, setParent] = useState<OverviewParent>();
  const [execution, setExecution] = useState<ExecutionSelection>();
  const online = !!workspace?.online;
  const sources = useMemo(() => (workspace ? [workspace] : []), [workspace]);
  const attention = useAttention(sources, user.id);
  const taskAttention = new Map(
    overviewTasks(attention.groups).map((task) => [taskKey(task), task]),
  );
  const parents = new Map<string, OverviewParent>();
  for (const { session } of list.rows) {
    if (!isMainNodeSession(session, target.projectPath)) continue;
    parents.set(session.id, {
      session,
      count: sessionExecutionCount(session, online, list.cached),
      pendingApproval: online && session.hasPendingApproval,
    });
  }
  // A detail link can point past the first page of the unfiltered project list.
  if (
    selectedParent &&
    list.filter === 'all' &&
    !list.query &&
    !parents.has(selectedParent.session.id)
  ) {
    parents.set(selectedParent.session.id, selectedParent);
  }
  const tasks = workspace
    ? [...parents.values()].map(({ session, pendingApproval }) => {
        const task = { workspace, session };
        const live = taskAttention.get(taskKey(task));
        return {
          ...task,
          approval: pendingApproval || live?.approval ? (true as const) : undefined,
          questions: live?.questions,
        };
      })
    : [];
  const currentParent = parent && (parents.get(parent.session.id) ?? parent);
  const loadMore =
    online &&
    !list.cached &&
    !list.error &&
    list.total !== undefined &&
    list.rows.length < list.total;
  const empty = list.error ? (
    <div role="alert">
      {list.error}{' '}
      <button className="secondary" type="button" onClick={() => void list.loadList(false, true)}>
        重试
      </button>
    </div>
  ) : (
    <span role="status">
      {list.busy ? '正在读取主会话…' : online ? '没有匹配的主会话。' : '节点连接后将读取主会话。'}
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
        controls: (
          <Popover
            label="筛选主会话"
            displayLabel="筛选"
            icon={<ListFilter size={16} aria-hidden="true" />}
            className="main-node-overview-filter"
            active={!!list.query || list.filter !== 'all'}
            placement="below"
          >
            {() => <MainNodeSessionFilters list={list} searchRef={searchRef} />}
          </Popover>
        ),
        empty,
        loadMore: loadMore ? () => void list.loadList(true) : undefined,
        loadingMore: list.busy,
        paneOptions: (sessionId) => {
          const item = parents.get(sessionId);
          return {
            acceptsSession: (session) => !!item && isMainNodeSession(session, target.projectPath),
            displayActivity: item?.session,
            canSend,
            messageUrl: `${composeUrl}/${sessionId}/messages`,
            draftKey: `codex-monitor.main-node-overview-draft.${user.id}.${sessionId}`,
            headerActions: item && (
              <MainNodeExecutionTrigger
                executionCount={item.count}
                open={currentParent?.session.id === sessionId}
                onOpen={() => setParent(item)}
              />
            ),
          };
        },
      }}
    >
      {currentParent && (
        <MainNodeExecutionRecords
          key={currentParent.session.id}
          revision={target.revision}
          sessionId={currentParent.session.id}
          sessionTitle={currentParent.session.title || '未命名会话'}
          online={online}
          executionCount={currentParent.count}
          sheet={{
            open: true,
            onClose: () => {
              setExecution(undefined);
              setParent(undefined);
            },
          }}
          onOpen={setExecution}
        />
      )}
      {execution && (
        <MainNodeExecutionDetail
          key={JSON.stringify([execution.workspaceId, execution.sessionId])}
          execution={execution}
          workspace={workspaces.find(({ id }) => id === execution.workspaceId)}
          user={user}
          taskWatches={taskWatches}
          onClose={() => setExecution(undefined)}
        />
      )}
    </RunningOverviewDialog>
  );
}
