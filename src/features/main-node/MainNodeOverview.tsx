import { ChevronLeft, ChevronRight, FolderOpen } from 'lucide-react';
import { useState } from 'react';
import {
  MAIN_NODE_EXECUTION_PAGE_SIZE,
  mainNodeSessionPresentation,
  type MainNodeExecutionActivity,
  type MainNodeSettings,
  type MainNodeTarget,
} from '../../control-types';
import type { Session, User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import { useAttention } from '../attention/useAttention';
import type { useTaskWatches } from '../attention/useTaskWatches';
import { RunningOverviewDialog } from '../workspace/RunningOverview';
import { SessionPickerDialog } from '../workspace/SessionPickerDialog';
import { overviewTasks, taskKey, type OverviewTask } from '../workspace/running-overview-model';
import { isMainNodeSession } from './useMainNode';
import { useMainNodeExecutionCounts } from './useMainNodeExecutionCounts';
import { useMainNodeExecutions, type ExecutionSelection } from './useMainNodeExecutions';

export type OverviewExecution = { selection: ExecutionSelection; session: Session };

type OverviewProps = {
  user: User;
  target: MainNodeTarget;
  workspace: MainNodeSettings['workspace'];
  workspaces: ManagedWorkspace[];
  main?: Session;
  activities: ReadonlyMap<string, MainNodeExecutionActivity | undefined>;
  execution?: OverviewExecution;
  canSend: boolean;
  taskWatches: ReturnType<typeof useTaskWatches>;
  onClose: () => void;
  onOpenSession: (mainId: string, execution?: ExecutionSelection) => void;
};

export function MainNodeOverview(props: OverviewProps) {
  const [chosen, setChosen] = useState<Session>();
  const main = chosen ?? props.main;
  return (
    <MainNodeOverviewSessions
      key={main?.id}
      {...props}
      main={main}
      execution={chosen ? undefined : props.execution}
      onChooseMain={setChosen}
    />
  );
}

function MainNodeOverviewSessions({
  user,
  target,
  workspace,
  workspaces,
  main,
  activities,
  execution,
  canSend,
  taskWatches,
  onClose,
  onOpenSession,
  onChooseMain,
}: OverviewProps & { onChooseMain: (session: Session) => void }) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const mainTask = main && workspace ? { workspace, session: main } : undefined;
  const mainKey = mainTask && taskKey(mainTask);
  const extra = useMainNodeExecutionCounts(
    target.revision, !!workspace?.online, main && !activities.has(main.id) ? [main.id] : [],
  );
  const activity = main && (activities.has(main.id) ? activities.get(main.id) : extra.activities[main.id]);
  const { offset, snapshot, state, previousPage, nextPage } = useMainNodeExecutions(
    target.revision,
    main?.id ?? '',
    !!mainTask?.workspace.online,
    execution?.selection.offset,
  );
  const tasks = new Map<string, OverviewTask>();
  if (mainKey && mainTask) tasks.set(mainKey, mainTask);
  const executions = new Map<string, ExecutionSelection>();
  for (const record of snapshot?.records ?? []) {
    const targetWorkspace = workspaces.find(({ id }) => id === record.workspaceId);
    if (!record.workspaceName || !targetWorkspace || record.target.state === 'missing-session')
      continue;
    const summary = record.target.state === 'available' ? record.target.session : record.lastKnown;
    const task = {
      workspace: targetWorkspace,
      session: {
        ...summary,
        id: record.sessionId,
        updatedAt: summary?.updatedAt ?? record.dispatchedAt,
        title: summary?.title || `目标会话 ${record.sessionId.slice(0, 8)}`,
      },
    };
    const key = taskKey(task);
    if (tasks.has(key)) continue;
    tasks.set(key, task);
    executions.set(key, {
      workspaceId: record.workspaceId,
      workspaceName: targetWorkspace.name,
      sessionId: record.sessionId,
      offset,
    });
  }
  const initialWorkspace =
    execution && workspaces.find(({ id }) => id === execution.selection.workspaceId);
  const initialTask =
    initialWorkspace && execution
      ? { workspace: initialWorkspace, session: execution.session }
      : undefined;
  const initialKey = initialTask ? taskKey(initialTask) : mainKey;
  if (
    mainTask &&
    execution &&
    initialTask &&
    initialKey &&
    (!snapshot || state === 'source-offline') &&
    offset === execution.selection.offset &&
    !tasks.has(initialKey)
  ) {
    tasks.set(initialKey, initialTask);
    executions.set(initialKey, execution.selection);
  }

  const scopedWorkspaces = [
    ...new Map([...tasks.values()].map(({ workspace }) => [workspace.id, workspace])).values(),
  ];
  const { groups, refresh } = useAttention(scopedWorkspaces, user.id);
  const attention = new Map(overviewTasks(groups).map((task) => [taskKey(task), task]));
  const current = new Map(
    groups.flatMap(({ workspace, snapshot, fresh }) =>
      fresh && snapshot
        ? [...snapshot.running, ...snapshot.waiting, ...snapshot.ended, ...snapshot.stale].map(
            (session) => [taskKey({ workspace, session }), session] as const,
          )
        : [],
    ),
  );
  const scopedTasks = [...tasks].map(([key, task]) => {
    const pending = attention.get(key);
    const summary = current.get(key);
    const session = summary && summary.updatedAt >= task.session.updatedAt ? summary : task.session;
    return {
      ...task,
      session: key === mainKey ? mainNodeSessionPresentation(session, activity) : session,
      approval: pending?.approval,
      questions: pending?.questions,
    };
  });

  return (
    <RunningOverviewDialog
      user={user}
      groups={groups}
      workspaceId={target.workspaceId}
      taskWatches={taskWatches}
      onRefresh={refresh}
      onClose={onClose}
      onOpenSession={(workspaceId, sessionId) => {
        if (!mainTask) return;
        const selected = executions.get(JSON.stringify([workspaceId, sessionId]));
        if (selected) onOpenSession(mainTask.session.id, selected);
        else if (workspaceId === target.workspaceId && sessionId === mainTask.session.id)
          onOpenSession(sessionId);
      }}
      scope={{
        id: `main-node.${target.revision}.${main?.id ?? 'none'}`,
        tasks: scopedTasks,
        initialTask: initialKey,
        expandInitialTask: !!initialTask,
        emptyMessage: workspace?.online
          ? '选择要查看的主会话。'
          : 'Main Node 未连接，暂时无法读取主会话。',
        paneOptions: (task) => {
          const primary = taskKey(task) === mainKey;
          return {
            acceptsSession: primary
              ? (session) => isMainNodeSession(session, target.projectPath)
              : undefined,
            displayActivity: primary ? (session) => mainNodeSessionPresentation(session, activity) : undefined,
            canSend: primary ? canSend : undefined,
            messageUrl: primary
              ? `/api/main-node/${target.revision}/sessions/${task.session.id}/messages`
              : undefined,
            draftKey: `codex-monitor.main-node-overview-draft.${user.id}.${task.session.id}`,
          };
        },
        actions: (
          <button
            type="button"
            className="secondary"
            aria-label="选择主会话"
            title="选择主会话"
            aria-haspopup="dialog"
            onClick={() => setPickerOpen(true)}
          >
            <FolderOpen size={16} aria-hidden="true" />
            <span>选择主会话</span>
          </button>
        ),
        footer: mainTask && (
          <footer className="main-node-overview-footer">
            {state === 'loading' && <span role="status">正在读取执行会话…</span>}
            {state !== 'loading' && state !== 'available' && (
              <span role="status">暂时无法同步执行会话。</span>
            )}
            {(offset > 0 || snapshot?.hasMore) && (
              <nav className="running-overview-pager" aria-label="全览执行会话分页">
                <button
                  type="button"
                  className="icon-button"
                  aria-label="上一页执行会话"
                  disabled={!workspace?.online || !offset}
                  onClick={previousPage}
                >
                  <ChevronLeft size={17} aria-hidden="true" />
                </button>
                <span>执行会话第 {offset / MAIN_NODE_EXECUTION_PAGE_SIZE + 1} 页</span>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="下一页执行会话"
                  disabled={state !== 'available' || !snapshot?.hasMore}
                  onClick={nextPage}
                >
                  <ChevronRight size={17} aria-hidden="true" />
                </button>
              </nav>
            )}
          </footer>
        ),
      }}
      overlay={
        pickerOpen && (
          <SessionPickerDialog
            mode="project"
            workspaces={workspace ? [workspace] : []}
            project={target.projectPath}
            portalContainer={null}
            onClose={() => setPickerOpen(false)}
            onSelect={(session) => {
              if (
                session.workspaceId !== target.workspaceId ||
                !isMainNodeSession(session, target.projectPath)
              )
                return;
              setPickerOpen(false);
              if (session.id !== main?.id) onChooseMain(session);
            }}
          />
        )
      }
    />
  );
}
