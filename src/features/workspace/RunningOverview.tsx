import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  GripVertical,
  LayoutGrid,
  MessageCircleQuestion,
  WifiOff,
  X,
} from 'lucide-react';
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import type { Session, User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import type { AttentionSession, AttentionWorkspace } from '../../attention-types';
import { Popover } from '../../shared/ui/Popover';
import { Status } from '../../shared/ui/Status';
import type { useTaskWatches } from '../attention/useTaskWatches';
import { Detail } from '../session/SessionDetail';
import { useSessionDetail } from '../session/useSessionDetail';
import { WorkspaceActions, WorkspaceActionDialogs, type WorkspaceAction } from './WorkspaceActions';
import { overviewTasks, runningTasks, taskKey, type OverviewTask, type RunningTask } from './running-overview-model';
import { useRunningOverview } from './useRunningOverview';

type OverviewPaneOptions = {
  acceptsSession: (session: Session) => boolean;
  displayActivity: (session?: Session) => Pick<Session, 'status' | 'updatedAt'> | undefined;
  canSend: boolean;
  messageUrl: string;
  draftKey: string;
  headerActions: ReactNode;
  dismissible: boolean;
};

type RunningOverviewProps = {
  user: User;
  groups: AttentionWorkspace[];
  workspaceId: string;
  onClose: () => void;
  onOpenSession: (workspaceId: string, sessionId: string) => void;
  onRefresh: () => void;
  taskWatches: ReturnType<typeof useTaskWatches>;
  onManageWorkspaces?: () => void;
  catalog?: {
    id: string;
    tasks: OverviewTask[];
    initialTask?: string;
    onSelectSession: (sessionId: string) => void;
    total: number;
    empty: ReactNode;
    loadMore?: () => void;
    loadingMore: boolean;
    headerContext: ReactNode;
    headerActions: ReactNode;
    sessionList: ReactNode;
    renderDialogs: (showTask: (task: RunningTask) => void) => ReactNode;
    renderPane: (task: RunningTask, render: (options: OverviewPaneOptions) => ReactNode) => ReactNode;
  };
};

export function RunningOverviewDialog({
  children,
  ...props
}: RunningOverviewProps & { children?: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="running-overview-dialog"
      data-project-overview={props.catalog ? '' : undefined}
      aria-labelledby="running-overview-heading"
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        props.onClose();
      }}
    >
      <RunningOverview key={props.user.id} {...props} />
      {children}
    </dialog>
  );
}

const gap = 8;
const paneMinWidth = 340;
const paneMinHeight = 280;
const pagerHeight = 40;
const dragThreshold = 6;

function taskAtPointer(event: PointerEvent<HTMLDivElement>) {
  const pane = document
    .elementFromPoint(event.clientX, event.clientY)
    ?.closest<HTMLElement>('[data-overview-task]');
  return pane && event.currentTarget.contains(pane) ? pane.dataset.overviewTask : undefined;
}

type PaneReorder = {
  onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
};

function RunningOverview({
  user,
  groups,
  workspaceId,
  onClose,
  onOpenSession,
  onRefresh,
  taskWatches,
  onManageWorkspaces,
  catalog,
}: RunningOverviewProps) {
  const active = catalog?.tasks ?? overviewTasks(groups);
  const runningCount = catalog?.total ?? runningTasks(groups).length;
  const unavailable = groups.filter(({ fresh }) => !fresh).map(({ workspace }) => workspace.name);
  const {
    tasks,
    current,
    sortStatus,
    showTask: trackTask,
    dismissTask,
    moveTask: reorderTask,
    layout,
    changeLayout,
  } = useRunningOverview(user.id, active, catalog?.id);
  const [page, setPage] = useState<number>();
  const [expanded, setExpanded] = useState<string>();
  const [selected, setSelected] = useState(catalog?.initialTask);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const [overlay, setOverlay] = useState<WorkspaceAction>();
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [notice, setNotice] = useState('');
  const [dragging, setDragging] = useState<{ source: string; target?: string }>();
  const area = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const press = useRef<{ key: string; pointerId: number; x: number; y: number }>(null);
  const restoreFocus = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const element = area.current!;
    const measure = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      setSize((previous) =>
        previous.width === width && previous.height === height ? previous : { width, height },
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    restoreFocus.current?.focus({ preventScroll: true });
    restoreFocus.current = null;
  }, [tasks]);
  const observations = new Map(groups.map((group) => [group.workspace.id, group]));
  const maxColumns = Math.max(1, Math.floor((size.width + gap) / (paneMinWidth + gap)));
  const rowsFor = (height: number) =>
    Math.max(1, Math.floor((height + gap) / (paneMinHeight + gap)));
  const targetColumns = tasks.length === 4 && rowsFor(size.height) >= 2 ? 2 : 3;
  const columns = Math.min(maxColumns, targetColumns);
  const needsPages = tasks.length > columns * rowsFor(size.height);
  const pageSize = columns * rowsFor(size.height - (needsPages || catalog?.loadMore ? pagerHeight : 0));
  const pageCount = Math.max(1, Math.ceil(tasks.length / pageSize));
  const selectedTask = tasks.find((task) => taskKey(task) === selected) ?? tasks[0];
  const initialPage = catalog && selectedTask ? Math.floor(tasks.indexOf(selectedTask) / pageSize) : 0;
  const activePage = Math.min(page ?? initialPage, pageCount - 1);
  const start = activePage * pageSize;
  const visible = tasks.slice(start, start + pageSize);
  const focusMode = layout === 'focus';
  const expandedTask = focusMode ? undefined : tasks.find((task) => taskKey(task) === expanded);
  const singleTask = focusMode ? selectedTask : expandedTask;
  const shownTasks = catalog && !size.width ? [] : singleTask ? [singleTask] : visible;
  const shown = new Set(shownTasks.map(taskKey));
  // The running view retains visited panes. Project pages mount only the panes in view.
  const mounted = catalog
    ? shownTasks
    : tasks.filter((task) => shown.has(taskKey(task)) || opened.has(taskKey(task)));
  const gridColumns = expandedTask ? 1 : Math.max(1, Math.min(visible.length, columns));
  const showPages = !focusMode && pageCount > 1 && !expandedTask;
  const loadMore = !expandedTask && catalog?.loadMore;

  useLayoutEffect(() => {
    if (catalog) return;
    setOpened((previous) => {
      if ([...shown].every((key) => previous.has(key))) return previous;
      return new Set([...previous, ...shown]);
    });
  }, [catalog, shown]);

  useEffect(() => {
    if (page !== undefined && page !== activePage) setPage(activePage);
  }, [page, activePage]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  function selectTask(task: RunningTask | undefined) {
    setSelected(task && taskKey(task));
    if (task) catalog?.onSelectSession(task.session.id);
  }

  function showTask(task: RunningTask) {
    trackTask(task);
    selectTask(task);
    setExpanded(undefined);
    setPage(0);
  }

  function switchLayout() {
    if (focusMode) {
      const selectedIndex = tasks.indexOf(selectedTask);
      setPage(Math.floor(Math.max(0, selectedIndex) / pageSize));
    } else {
      const main = expandedTask ?? (visible.includes(selectedTask) ? selectedTask : visible[0]);
      selectTask(main);
    }
    setExpanded(undefined);
    changeLayout(focusMode ? 'grid' : 'focus');
  }

  function moveTask(source: string, target: string, focusedHandle?: HTMLButtonElement) {
    if (reorderTask(source, target)) restoreFocus.current = focusedHandle ?? null;
  }

  function cancelDrag() {
    press.current = null;
    setDragging(undefined);
  }

  function dragTarget(event: PointerEvent<HTMLDivElement>) {
    const target = taskAtPointer(event);
    const source = press.current?.key;
    return !expandedTask &&
      target !== source &&
      visible.some((task) => taskKey(task) === source) &&
      visible.some((task) => taskKey(task) === target)
      ? target
      : undefined;
  }

  function crossedDragThreshold(event: PointerEvent<HTMLDivElement>) {
    const origin = press.current;
    return (
      !!origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) >= dragThreshold
    );
  }

  function showCreatedSession(workspace: ManagedWorkspace, sessionId: string) {
    showTask({ workspace, session: { id: sessionId, updatedAt: Date.now() } });
    onRefresh();
  }

  return (
    <div
      className="running-overview"
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          (event.target instanceof Element &&
            event.target.closest('dialog') !== event.currentTarget.closest('dialog'))
        ) {
          return;
        }
        if (press.current) {
          event.preventDefault();
          cancelDrag();
          return;
        }
        if (
          !event.nativeEvent.isComposing &&
          expandedTask &&
          !event.currentTarget.querySelector(':popover-open')
        ) {
          event.preventDefault();
          setExpanded(undefined);
        }
      }}
    >
      <header className="running-overview-header">
        {catalog?.sessionList}
        <h2 id="running-overview-heading">
          <LayoutGrid size={19} aria-hidden="true" />
          任务全览
        </h2>
        <span className="running-overview-scope">{runningCount} 个运行中</span>
        {!!unavailable.length && (
          <Popover
            label={`${unavailable.length} 个工作空间未同步`}
            displayLabel={`未同步 ${unavailable.length}`}
            className="running-overview-sync"
            placement="below"
            icon={<WifiOff size={15} aria-hidden="true" />}
          >
            {() => <ul className="running-overview-unsynced">{unavailable.map((name, index) => (
              <li key={index}>{name}</li>
            ))}</ul>}
          </Popover>
        )}
        {catalog?.headerContext}
        <div className="running-overview-actions">
          {catalog?.headerActions}
          <button
            type="button"
            aria-label={focusMode ? '切换到分屏' : '切换到主会话'}
            title={focusMode ? '切换到分屏' : '切换到主会话'}
            onClick={switchLayout}
          >
            {focusMode ? <LayoutGrid size={16} aria-hidden="true" /> : <Columns2 size={16} aria-hidden="true" />}
            <span>{focusMode ? '分屏' : '主会话'}</span>
          </button>
          {!catalog && (
            <WorkspaceActions
              admin={user.role === 'admin'}
              hasWorkspaces={groups.length > 0}
              inOverview
              onManageWorkspaces={onManageWorkspaces}
              onOpen={setOverlay}
            />
          )}
          <button autoFocus type="button" className="secondary" aria-label="退出全览" onClick={onClose}>
            <X size={16} aria-hidden="true" />
            <span>退出全览</span>
          </button>
        </div>
      </header>
      <div className="running-overview-area" ref={area} data-layout={focusMode ? 'focus' : 'grid'}>
        {focusMode && tasks.length > 1 && (
          <nav className="running-overview-list" aria-label="全览会话">
            {tasks.map((saved) => {
              const key = taskKey(saved);
              const liveTask = current.get(key);
              const task = liveTask ?? saved;
              const observation = observations.get(task.workspace.id);
              const status = liveTask?.session.status ??
                [observation?.snapshot?.waiting, observation?.snapshot?.ended, observation?.snapshot?.stale]
                  .flatMap((sessions) => sessions ?? []).find((session) => session.id === task.session.id)?.status;
              const title = task.session.title || (task.session.status ? '未命名会话' : '新会话');
              return (
                <button key={key} type="button" title={title}
                  aria-current={taskKey(selectedTask) === key ? 'true' : undefined}
                  onClick={() => selectTask(task)}
                >
                  <strong>{title}</strong>
                  <span className="running-overview-list-meta">
                    <span className="running-overview-location">
                      {[observation?.workspace.name || task.workspace.name, task.session.project].filter(Boolean).join(' · ')}
                    </span>
                    {!(catalog ? task.workspace.online : observation?.fresh) ? <span>未同步</span> : liveTask?.approval || liveTask?.questions?.length ? (
                      <span className="running-overview-attention">
                        {liveTask.approval && liveTask.questions?.length ? '待审批 · 待答复' : liveTask.approval ? '待审批' : '待答复'}
                      </span>
                    ) : status ? <Status status={status} /> : <span>{task.session.status ? '已离开运行列表' : '等待同步'}</span>}
                  </span>
                </button>
              );
            })}
          </nav>
        )}
        {tasks.length ? (
          <div
            className="running-overview-grid"
            ref={grid}
            data-dragging={dragging ? '' : undefined}
            onPointerMove={(event) => {
              const origin = press.current;
              if (
                origin?.pointerId !== event.pointerId ||
                (!dragging && !crossedDragThreshold(event))
              )
                return;
              const target = dragTarget(event);
              setDragging((previous) =>
                previous?.source === origin.key && previous.target === target
                  ? previous
                  : { source: origin.key, target },
              );
            }}
            onPointerUp={(event) => {
              const origin = press.current;
              if (origin?.pointerId !== event.pointerId) return;
              const target = crossedDragThreshold(event) ? dragTarget(event) : undefined;
              cancelDrag();
              if (target) moveTask(origin.key, target);
            }}
            onLostPointerCapture={(event) => {
              if (press.current?.pointerId === event.pointerId) cancelDrag();
            }}
            onPointerCancel={(event) => {
              if (press.current?.pointerId === event.pointerId) cancelDrag();
            }}
            style={{
              gridTemplateColumns: `repeat(${singleTask ? 1 : gridColumns}, minmax(0, 1fr))`,
              gridTemplateRows: `repeat(${singleTask ? 1 : Math.ceil(visible.length / gridColumns)}, minmax(0, 1fr))`,
            }}
          >
            {mounted.map((saved) => {
              const key = taskKey(saved);
              const liveTask = current.get(key);
              const task = liveTask ?? saved;
              const observation = observations.get(task.workspace.id);
              const session = task.session;
              const renderPane = (options?: OverviewPaneOptions) => (
                <OverviewPane
                  user={user}
                  task={task}
                  approval={!!liveTask?.approval}
                  questions={liveTask?.questions}
                  workspaceName={observation?.workspace.name || task.workspace.name}
                  online={!!observation?.workspace.online}
                  dismissible={!catalog && !!observation?.fresh && !current.has(key)}
                  hidden={!shown.has(key)}
                  focusMode={focusMode}
                  expanded={expanded === key}
                  dragState={
                    dragging?.source === key
                      ? 'source'
                      : dragging?.target === key
                        ? 'target'
                        : undefined
                  }
                  reorder={
                    focusMode || expandedTask || visible.length < 2 || !shown.has(key)
                      ? undefined
                      : {
                          onPointerDown: (event) => {
                            if (!event.isPrimary || event.button !== 0 || press.current) return;
                            grid.current?.setPointerCapture(event.pointerId);
                            press.current = {
                              key,
                              pointerId: event.pointerId,
                              x: event.clientX,
                              y: event.clientY,
                            };
                          },
                          onKeyDown: (event) => {
                            const offset = {
                              ArrowLeft: -1,
                              ArrowRight: 1,
                              ArrowUp: -gridColumns,
                              ArrowDown: gridColumns,
                            }[event.key];
                            if (!offset || event.altKey || event.ctrlKey || event.metaKey) return;
                            event.preventDefault();
                            const target = visible[visible.indexOf(saved) + offset];
                            if (target) moveTask(key, taskKey(target), event.currentTarget);
                          },
                        }
                  }
                  notify={setNotice}
                  activeSessions={observation?.fresh && observation.snapshot
                    ? [...observation.snapshot.running, ...observation.snapshot.waiting]
                    : undefined}
                  taskWatches={taskWatches}
                  onRefresh={onRefresh}
                  onExpand={() => {
                    setExpanded(expanded === key ? undefined : key);
                    if (expanded !== key) catalog?.onSelectSession(session.id);
                  }}
                  onOpen={() => onOpenSession(task.workspace.id, session.id)}
                  options={options}
                  onDismiss={() => {
                    dismissTask(key);
                    if (expanded === key) setExpanded(undefined);
                    if (selectedTask && taskKey(selectedTask) === key) {
                      const index = tasks.indexOf(saved);
                      const next = tasks[index + 1] ?? tasks[index - 1];
                      selectTask(next);
                    }
                  }}
                />
              );
              return (
                <Fragment key={key}>
                  {catalog ? catalog.renderPane(task, renderPane) : renderPane()}
                </Fragment>
              );
            })}
          </div>
        ) : (
          <div className="running-overview-empty">{catalog?.empty ?? '已同步的工作空间中暂无运行中的会话。'}</div>
        )}
        {(showPages || loadMore) && (
          <footer className="running-overview-pager">
            {showPages && (
              <>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="上一页"
                  disabled={!activePage}
                  onClick={() => setPage(activePage - 1)}
                >
                  <ChevronLeft size={17} />
                </button>
                <span aria-live="polite">
                  {start + 1}–{start + visible.length} / {Math.max(catalog?.total ?? 0, tasks.length)} 个会话
                </span>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="下一页"
                  disabled={activePage === pageCount - 1}
                  onClick={() => setPage(activePage + 1)}
                >
                  <ChevronRight size={17} />
                </button>
              </>
            )}
            {loadMore && (
              <button type="button" className="secondary" disabled={catalog?.loadingMore} onClick={loadMore}>
                {catalog?.loadingMore ? '正在加载…' : '加载更多会话'}
              </button>
            )}
          </footer>
        )}
      </div>
      <div className="running-overview-sort-status" role="status">
        {sortStatus}
      </div>
      {notice && (
        <div className="toast" role="status">
          {notice}
        </div>
      )}
      {catalog ? catalog.renderDialogs(showTask) : (
        <WorkspaceActionDialogs
          action={overlay}
          user={user}
          groups={groups}
          workspaceId={workspaceId}
          onClose={() => setOverlay(undefined)}
          onOpenSession={onOpenSession}
          onCreated={showCreatedSession}
          onContinue={(workspace, session) => showTask({ workspace, session })}
        />
      )}
    </div>
  );
}

function OverviewPane({
  user,
  task: { workspace, session },
  approval,
  questions,
  workspaceName,
  online,
  dismissible,
  hidden,
  focusMode,
  expanded,
  dragState,
  reorder,
  notify,
  taskWatches,
  activeSessions,
  onRefresh,
  onExpand,
  onOpen,
  onDismiss,
  options,
}: {
  user: User;
  task: RunningTask;
  approval: boolean;
  questions?: OverviewTask['questions'];
  workspaceName: string;
  online: boolean;
  dismissible: boolean;
  hidden: boolean;
  focusMode: boolean;
  expanded: boolean;
  dragState?: 'source' | 'target';
  reorder?: PaneReorder;
  notify: (message: string) => void;
  taskWatches: ReturnType<typeof useTaskWatches>;
  activeSessions?: AttentionSession[];
  onRefresh: () => void;
  onExpand: () => void;
  onOpen: () => void;
  onDismiss: () => void;
  options?: OverviewPaneOptions;
}) {
  const { id: sessionId } = session;
  const pane = useRef<HTMLElement>(null);
  const { page: loaded, outlineData, outlineError, detailError, detailBusy, detailSyncing, loadDetail, loadOutlineEntry } =
    useSessionDetail(sessionId, workspace.id, { poll: true, enabled: online && !hidden });
  const outsideScope = loaded && options && !options.acceptsSession(loaded.session);
  const page = outsideScope ? undefined : loaded;
  const removable = options
    ? options.dismissible && (!!outsideScope || (!!page && page.session.status !== 'running'))
    : dismissible && (session.status || (page && page.session.status !== 'running'));
  const title =
    page?.session.title || session.title || (page || session.status ? '未命名会话' : '新会话');
  const updatedAt = Math.max(session.updatedAt, page?.session.updatedAt ?? 0);
  const lastActiveAt =
    page?.events.reduce((latest, event) => Math.max(latest, event.timestamp), updatedAt) ?? updatedAt;
  const refresh = () => {
    if (online && !hidden) void loadDetail(sessionId);
  };

  return (
    <section
      className="running-overview-pane"
      ref={pane}
      data-overview-task={taskKey({ workspace, session })}
      data-drag-state={dragState}
      aria-label={`${workspaceName} · ${title}`}
      hidden={hidden}
    >
      <Detail
        user={user}
        page={page}
        displayActivity={options?.displayActivity(page?.session)}
        workspaceId={workspace.id}
        workspaceName={workspaceName}
        activeSessions={activeSessions}
        outlineData={outsideScope ? undefined : outlineData}
        outlineError={outsideScope ? '' : outlineError}
        onOutlineEntry={loadOutlineEntry}
        loading={online && detailBusy}
        syncing={detailSyncing}
        connected={online}
        reconnect={online ? page?.reconnect : undefined}
        error={outsideScope ? '此会话不属于当前项目。' : detailError}
        canSend={options ? !!page && options.canSend : undefined}
        messageUrl={options?.messageUrl}
        draftKey={options?.draftKey}
        headerActions={!outsideScope && options?.headerActions}
        onRetry={refresh}
        onOlder={() => loadDetail(sessionId, true, page?.before ?? undefined)}
        onMessageSent={() => {
          refresh();
          onRefresh();
        }}
        notify={notify}
        taskWatch={taskWatches.forSession(workspace.id, sessionId, page?.session.archived)}
        overview={{
          title,
          lastActiveAt,
          sessionId,
          hidden,
          approval,
          anchor: pane,
          resize: focusMode ? undefined : { expanded, toggle: onExpand },
          onOpen,
          onDismiss: removable ? onDismiss : undefined,
          leading: reorder && (
            <button
              type="button"
              className="icon-button running-overview-reorder"
              title="拖拽排序（也可使用方向键）"
              aria-label={`调整 ${title} 的顺序`}
              {...reorder}
            >
              <GripVertical size={16} aria-hidden="true" />
            </button>
          ),
          attention: !!questions?.length && (
            <Popover
              label="待答复问题"
              className="running-overview-question"
              placement="below"
              icon={<MessageCircleQuestion size={16} aria-hidden="true" />}
            >
              {() => (
                <div className="running-overview-question-body">
                  {questions.map((request) => (
                    <div key={request.id}>
                      {(request.questions ?? [{ text: request.title, options: [] }]).map(({ text, options }, index) => (
                        <div key={index}>
                          <p>{text}</p>
                          {!!options.length && <ul>{options.map((option, i) => <li key={i}>{option}</li>)}</ul>}
                        </div>
                      ))}
                    </div>
                  ))}
                  <p>请在 {workspaceName} 的 Codex 客户端答复。</p>
                </div>
              )}
            </Popover>
          ),
        }}
      />
    </section>
  );
}
