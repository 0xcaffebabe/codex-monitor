import { ChevronDown, ChevronRight, CircleAlert, Columns2, LoaderCircle, Server, Wrench, X } from 'lucide-react';
import { Component, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  mainNodeSessionPresentation,
  type MainNodeLatestActivity,
  type MainNodeOverviewBlocker,
  type MainNodeOverviewChild,
  type MainNodeOverviewFilter,
  type MainNodeOverviewGroup,
  type MainNodeOverviewPage,
  type MainNodeOverviewToolCall,
  type MainNodeSession,
  type MainNodeStandaloneRow,
  type MainNodeTarget,
} from '../../control-types';
import { date, relative, time, timeWithSeconds } from '../../shared/format';
import { MarkdownPreview } from '../../shared/ui/Markdown';
import { Popover } from '../../shared/ui/Popover';
import { Status, type DisplayStatus } from '../../shared/ui/Status';
import type { User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import { openWorkspaceSession } from '../../workspace-scope';
import type { useTaskWatches } from '../attention/useTaskWatches';
import { Detail } from '../session/SessionDetail';
import { useSessionDetail } from '../session/useSessionDetail';
import type { RunningTask } from '../workspace/running-overview-model';
import { TaskDock } from '../workspace/TaskDock';
import { ExecutionCount, executionCountDescription, sessionExecutionCount, type ExecutionCountProps } from './ExecutionCount';
import { executionDeliveryLabel } from './execution-delivery';
import { MainNodeExecutionRecords, MainNodeExecutionTrigger } from './MainNodeExecutionRecords';
import { MainNodeOverviewHeader } from './MainNodeOverviewHeader';
import { mainNodeChildSession, matchesMainNodeChildFilter, type MainNodeChildFilter } from './main-node-overview-model';
import { isMainNodeSession } from './useMainNode';
import { executionDetailScope, transferredExecutionReason, useExecutionInteraction, type ExecutionSelection } from './useMainNodeExecutions';
import { useMainNodeOverview, useOverviewSelection, type OverviewSelection } from './useMainNodeOverview';
import { useMainNodeRunningSessions } from './useMainNodeSessionList';

type RunningList = ReturnType<typeof useMainNodeRunningSessions>;
type ShowOrdinary = (workspace: ManagedWorkspace, id: string) => void;

const filters: Record<MainNodeOverviewFilter, string> = {
  all: '全部', pending: '待处理', running: '进行中', archived: '已归档',
};
const childFilters = [
  ['running', '进行中'], ['ended', '已结束'], ['all', '全部'],
] as const;
const targetStates = {
  syncing: '工作空间同步中',
  offline: '目标节点离线',
  'missing-workspace': '目标工作空间不可用',
  'missing-session': '目标会话尚未同步',
  upgrade: '目标 Client 待升级',
  unavailable: '目标状态暂不可读',
};
const statusProgress = {
  running: '会话仍在执行',
  waiting: '等待会话确认',
  completed: '最近一轮已完成',
  interrupted: '最近一轮已中断',
  failed: '最近一轮执行失败',
  idle: '等待下一轮',
  stale: '等待同步会话状态',
};

type OverviewScrollProps = {
  scroll: RefObject<HTMLDivElement | null>;
  page: MainNodeOverviewPage | undefined;
  view: readonly unknown[];
  active: boolean;
  children: ReactNode;
};

class OverviewScroll extends Component<OverviewScrollProps, never, boolean | null> {
  private followingBottom = false;

  getSnapshotBeforeUpdate(previous: OverviewScrollProps) {
    const { scroll, page, view, active } = this.props;
    if (!active || !previous.active || view.some((value, index) => value !== previous.view[index])) return false;
    if (previous.page === page) return null;
    // Each poll can commit several table layouts. Read the old scroll range before each commit.
    const element = scroll.current;
    if (!element?.clientHeight) return false;
    const range = element.scrollHeight - element.clientHeight;
    // A partial result can briefly fit without a scrollbar.
    return range > 0 ? range - element.scrollTop <= 1 : this.followingBottom;
  }

  componentDidUpdate(_previous: OverviewScrollProps, _state: never, followingBottom: boolean | null) {
    if (followingBottom === null) return;
    this.followingBottom = followingBottom;
    const element = this.props.scroll.current;
    if (followingBottom && element) element.scrollTop = element.scrollHeight;
  }

  render() {
    return <div className="linked-overview-scroll" ref={this.props.scroll}>{this.props.children}</div>;
  }
}

export function MainNodeLinkedOverview({
  target, workspace, workspaces, user, mobile, canSend, composeUrl, taskWatches, linkedSession,
  headerActions, renderDialogs, renderSplit, split, onCreate, onSplit, mobileTopbar, onClose,
}: {
  target: MainNodeTarget;
  workspace: ManagedWorkspace | null;
  workspaces: ManagedWorkspace[];
  user: User;
  mobile: boolean;
  canSend: boolean;
  composeUrl: string;
  linkedSession?: string;
  taskWatches: ReturnType<typeof useTaskWatches>;
  headerActions: ReactNode;
  renderDialogs: (showTask: (task: RunningTask) => void, showOrdinary: ShowOrdinary) => ReactNode;
  renderSplit: (selected: string | undefined, onSelectSession: (sessionId: string) => void, showOrdinary: ShowOrdinary) => ReactNode;
  split: boolean;
  onCreate?: () => void;
  onSplit?: () => void;
  mobileTopbar?: (workspaceId: string, workspaceName: string) => ReactNode;
  onClose: () => void;
}) {
  const list = useMainNodeOverview(target, user, !!workspace?.online, !split);
  const parentName = workspace?.name ?? target.workspaceId;
  const { select, selection, clear } = useOverviewSelection(target.revision, mobile, linkedSession ? {
    parentId: linkedSession, sessionId: linkedSession, workspaceId: target.workspaceId, workspaceName: parentName,
  } : undefined);
  const detailOnly = mobile && !!selection;
  const runningList = useMainNodeRunningSessions(target, workspace, detailOnly && !split);
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const previousTop = useRef(0);
  const rowFocus = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [childFiltersByParent, setChildFiltersByParent] = useState<Record<string, MainNodeChildFilter>>({});
  const groups = list.page?.groups;
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    heading.current?.focus({ preventScroll: true });
    return () => element.close();
  }, []);
  useEffect(() => {
    if (!groups) return;
    setExpanded((previous) => {
      const active = groups.filter((group) => 'parent' in group).filter(({ parent, children, active, pendingCount }) =>
        !(parent.id in previous) && children.length && !parent.archived && (active || pendingCount > 0),
      );
      return active.length ? { ...previous, ...Object.fromEntries(active.map(({ parent }) => [parent.id, true])) } : previous;
    });
  }, [groups]);
  useLayoutEffect(() => {
    if (!selection && returnFocus.current) {
      if (scroll.current) scroll.current.scrollTop = previousTop.current;
      rowFocus.current?.focus({ preventScroll: true });
      returnFocus.current = false;
    }
  }, [selection]);

  const selectedGroup = groups?.find((group): group is MainNodeOverviewGroup =>
    'parent' in group && group.parent.id === selection?.parentId);
  const selectedStandalone = groups?.find((group): group is MainNodeStandaloneRow =>
    'session' in group && !selection?.parentId && group.workspaceId === selection?.workspaceId && group.session.id === selection.sessionId);
  const selectedParent = selection?.parentId ? (selectedGroup?.parent ?? list.findParent(selection.parentId) ??
    (detailOnly && !split ? runningList.sessions.find(({ id }) => id === selection.parentId) : undefined)) : undefined;
  const selectedParentId = selection?.workspaceId === target.workspaceId && selection.sessionId === selection.parentId
    ? selection.parentId : undefined;
  const selectedChild = selection?.parentId && !selectedParentId
    ? (selectedGroup?.children ?? list.findParentChildren(selection.parentId))?.find((child) =>
        child.workspaceId === selection.workspaceId && child.sessionId === selection.sessionId)
    : undefined;
  const record = selection?.execution?.binding;
  const headerLocations = selectedParentId
    ? parentLocations(selectedGroup?.children ?? list.findParentChildren(selectedParentId) ?? [])
    : undefined;
  const selectedWorkspace = selection?.workspaceId === target.workspaceId
    ? workspace
    : workspaces.find(({ id }) => id === selection?.workspaceId);
  function selectParent(id: string, button?: HTMLButtonElement, eventId?: string) {
    open({
      parentId: id, workspaceId: target.workspaceId, sessionId: id, workspaceName: parentName,
      focus: eventId ? { eventId } : undefined,
    }, button);
  }
  function open(item: OverviewSelection, button?: HTMLButtonElement) {
    if (!selection || button) {
      previousTop.current = scroll.current?.scrollTop ?? 0;
      rowFocus.current = button ?? null;
      returnFocus.current = true;
    }
    const { parentId } = item;
    if (!mobile && parentId && (item.workspaceId !== target.workspaceId || item.sessionId !== parentId))
      setExpanded((previous) => ({ ...previous, [parentId]: true }));
    select(item);
  }
  function showOrdinary(node: ManagedWorkspace, sessionId: string) {
    list.setSearch('');
    list.setFilter('all');
    if (scroll.current) scroll.current.scrollTop = 0;
    open({ workspaceId: node.id, workspaceName: node.name, sessionId });
    list.refresh();
  }

  return (
    <dialog
      ref={dialog}
      className="running-overview-dialog linked-overview-dialog"
      aria-label={split ? undefined : '任务全览'}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (selection) clear();
        else onClose();
      }}
    >
      <div className="linked-overview">
        <MainNodeOverviewHeader
          target={target}
          workspace={workspace}
          headingRef={heading}
          hidden={detailOnly}
          onCreate={onCreate}
          layoutActions={onSplit && (
            <button type="button" className="secondary" aria-label="分屏" title="分屏" onClick={onSplit}>
              <Columns2 size={16} aria-hidden="true" /><span>分屏</span>
            </button>
          )}
          tools={headerActions}
          onClose={onClose}
        />
        <div className="linked-overview-body" data-detail={!!selection}>
          <section className="linked-overview-list" aria-label="主子会话列表" hidden={detailOnly}>
            <div className="linked-overview-controls">
              <div className="linked-overview-filters" role="group" aria-label="任务筛选">
                {(Object.entries(filters) as [MainNodeOverviewFilter, string][]).map(([filter, label]) => (
                  <button key={filter} type="button" aria-pressed={list.filter === filter}
                    onClick={() => {
                      list.setFilter(filter);
                      if (scroll.current) scroll.current.scrollTop = 0;
                    }}>
                    {label}{' '}{list.page && <span>{list.page.counts[filter]}</span>}
                  </button>
                ))}
              </div>
              <div className="linked-overview-query">
                <input
                  type="search"
                  aria-label="搜索会话、节点或项目"
                  placeholder="搜索会话、节点或项目"
                  value={list.search}
                  onChange={(event) => {
                    list.setSearch(event.currentTarget.value);
                    if (scroll.current) scroll.current.scrollTop = 0;
                  }}
                />
                <OverviewWorkspaceStatus list={list} online={!!workspace?.online} />
              </div>
            </div>
            <OverviewScroll
              scroll={scroll}
              page={list.page}
              view={[target.revision, list.filter, list.search, list.limit, expanded, childFiltersByParent, selection]}
              active={!detailOnly && !split}
            >
              {list.error && !list.page && (
                <div className="linked-overview-message" role="alert">
                  {list.error} <button type="button" className="secondary" onClick={list.refresh} disabled={!workspace?.online}>重试</button>
                </div>
              )}
              {list.busy && <p className="linked-overview-message" role="status">正在读取主会话…</p>}
              {list.page && !groups?.length && !list.error && !list.syncing && !list.page.searchIncomplete &&
                (!list.countsIncomplete || (list.filter !== 'pending' && list.filter !== 'running')) && (
                <p className="linked-overview-message" role="status">
                  {list.search.trim() || list.filter !== 'all' ? '没有符合条件的会话。' : '暂无会话。'}
                </p>
              )}
              {!!groups?.length && (
                <table className="linked-overview-table" aria-label="任务全览会话" role="table">
                  <thead role="rowgroup">
                    <tr role="row">
                      <th scope="col" role="columnheader">会话</th>
                      <th scope="col" role="columnheader">最新进展</th>
                    </tr>
                  </thead>
                  {groups.map((group) => {
                    if ('session' in group) {
                      const { workspaceId, workspaceName, session } = group;
                      return (
                        <tbody key={`${workspaceId}:${session.id}`} role="rowgroup">
                          <StandaloneRow row={group} selected={selectedStandalone === group}
                            onOpen={(button, eventId) => open({
                              workspaceId, workspaceName, sessionId: session.id, focus: eventId ? { eventId } : undefined,
                            }, button)} />
                        </tbody>
                      );
                    }
                    const { parent, children } = group;
                    const id = parent.id;
                    const openGroup = group.matchedChild || (expanded[id] ?? (!parent.archived && (group.active || group.pendingCount > 0)));
                    const childFilter = childFiltersByParent[id] ?? 'running';
                    const isSelected = (child: MainNodeOverviewChild) => selection?.parentId === id &&
                      selection.workspaceId === child.workspaceId && selection.sessionId === child.sessionId;
                    const visibleChildren = openGroup ? children.filter((child) =>
                      isSelected(child) || matchesMainNodeChildFilter(child, childFilter)) : [];
                    return (
                      <tbody key={id} role="rowgroup">
                        <ParentRow group={group} expanded={openGroup}
                          selected={selectedParentId === id}
                          onToggle={() => setExpanded((previous) => ({ ...previous, [id]: !openGroup }))}
                          onOpen={(button, eventId) => selectParent(id, button, eventId)} />
                        {openGroup && !!children.length && (
                          <tr className="linked-overview-child-filters" role="row">
                            <td colSpan={2} role="cell">
                              <div className="linked-overview-filters" role="group" aria-label={`筛选 ${parent.title || '未命名会话'} 的子会话`}>
                                {childFilters.map(([value, label]) => (
                                  <button key={value} type="button" aria-pressed={childFilter === value}
                                    onClick={() => setChildFiltersByParent((previous) => ({ ...previous, [id]: value }))}>
                                    {label}
                                  </button>
                                ))}
                                {!visibleChildren.length && <span className="linked-overview-child-empty">
                                  {children.some(({ target }) => target.state === 'syncing') ? '正在同步子会话…' :
                                    childFilter === 'running' ? '没有进行中的子会话。' : '没有已结束的子会话。'}
                                </span>}
                              </div>
                            </td>
                          </tr>
                        )}
                        {visibleChildren.map((child) => (
                          <ChildRow key={`${child.workspaceId}:${child.sessionId}`} child={child}
                            selected={isSelected(child)}
                            onOpen={(button, eventId) => open({
                              parentId: id, workspaceId: child.workspaceId, sessionId: child.sessionId,
                              workspaceName: child.workspaceName ?? child.workspaceId,
                              focus: eventId ? { eventId } : undefined,
                            }, button)} />
                        ))}
                      </tbody>
                    );
                  })}
                </table>
              )}
              {list.page && list.page.groups.length < list.page.counts[list.filter] && (
                <footer className="linked-overview-pager">
                  <span>已显示 {list.page.groups.length} / {list.page.counts[list.filter]} 项</span>
                  <button type="button" className="secondary" onClick={list.loadMore}>加载更多</button>
                </footer>
              )}
            </OverviewScroll>
          </section>
          {selection && (
            <MainNodeOverviewDetail
              key={JSON.stringify([selection.parentId, selection.workspaceId, selection.sessionId,
                record?.state === 'turn' ? record.turnId : undefined])}
              selection={selection}
              target={target}
              child={selectedChild}
              standalone={selectedStandalone}
              parent={!!selectedParentId}
              parentSummary={selectedParent}
              parentProgress={selectedGroup?.progress}
              headerLocations={headerLocations}
              online={!!selectedWorkspace?.online}
              enabled={!split}
              user={user}
              mobile={mobile}
              topbar={mobile && mobileTopbar?.(selection.workspaceId, selection.workspaceName)}
              mobileNavigation={mobile && !split ? { runningList, onSelectParent: selectParent } : undefined}
              canSend={canSend}
              composeUrl={composeUrl}
              taskWatches={taskWatches}
              onClose={clear}
              onRefresh={list.refresh}
              onOpenChild={({ binding, ...child }) => open({
                ...child, parentId: selection.parentId, execution: { binding },
              })}
              onOpenCurrent={() => {
                const { parentId, workspaceId, sessionId, workspaceName } = selection;
                if (selectedParent?.managingSessionId) selectParent(selectedParent.managingSessionId);
                else if (selectedChild) open({ parentId, workspaceId, sessionId, workspaceName });
                else openWorkspaceSession(workspaceId, sessionId);
              }}
            />
          )}
        </div>
      </div>
      {split
        ? renderSplit(selection?.parentId, selectParent, showOrdinary)
        : renderDialogs(({ session }) => {
            selectParent(session.id);
            list.refresh();
          }, showOrdinary)}
    </dialog>
  );
}

function OverviewWorkspaceStatus({ list, online }: { list: ReturnType<typeof useMainNodeOverview>; online: boolean }) {
  const searchIncomplete = list.page?.searchIncomplete && !list.syncing;
  const attention = !!(list.error || searchIncomplete || list.workspaceIssues.some(({ failure }) => failure));
  const syncing = list.busy || list.workspaceIssues.length > 0;
  const Icon = attention ? CircleAlert : syncing ? LoaderCircle : Server;
  return (
    <Popover
      label="工作空间同步状态"
      displayLabel={attention ? '节点异常' : syncing ? '同步中' : '节点状态'}
      icon={<Icon size={15} aria-hidden="true" className={!attention && syncing ? 'spin' : undefined} />}
      className="linked-overview-workspace-trigger"
      placement="auto"
    >
      {() => (
        <div className="linked-overview-workspace-feedback" aria-live="polite">
          {list.error && (
            <p>
              {list.error} <button type="button" className="secondary" onClick={list.refresh} disabled={!online}>重试</button>
            </p>
          )}
          {list.busy && <p>正在读取主会话…</p>}
          {searchIncomplete && <p>部分子会话暂不可搜索。</p>}
          {!!list.workspaceIssues.length && (
            <ul className="linked-overview-workspaces" aria-label="工作空间同步状态">
              {list.workspaceIssues.map(({ id, name, online, failure, retrying }) => (
                <li key={id}>
                  <span>{name} · {failure ?? '同步中'}</span>
                  {online && failure && <button type="button" className="secondary" disabled={retrying}
                    aria-label={`重试 ${name}`} onClick={() => list.retryWorkspace(id)}>{retrying ? '重试中' : '重试'}</button>}
                </li>
              ))}
            </ul>
          )}
          {!attention && !syncing && <p>工作空间已同步。</p>}
        </div>
      )}
    </Popover>
  );
}

function overviewStatus(status: DisplayStatus | undefined, label?: string) {
  return label ? <span className="linked-overview-status">{label}</span> : status && <Status status={status} />;
}

function childLocation({ workspaceId, workspaceName, target }: MainNodeOverviewChild) {
  const node = workspaceName ?? workspaceId;
  const project = target.state === 'available' ? target.session.project : '';
  return {
    key: JSON.stringify([workspaceId, project]),
    label: project ? `${node} · ${project}` : node,
  };
}

function parentLocations(children: MainNodeOverviewChild[]) {
  const locations = new Map<string, string>();
  for (const child of children) {
    const { key, label } = childLocation(child);
    locations.set(key, label);
  }
  return locations;
}

function blockerStatus(blocker?: MainNodeOverviewBlocker) {
  if (blocker) return blocker.kind === 'approval' ? 'pending-approval' : 'pending-input';
}

function blockerReason(blocker: MainNodeOverviewBlocker) {
  return blocker.reason || (blocker.kind === 'approval' ? '等待读取待审批操作' : '等待在 Codex 客户端答复');
}

function OverviewTitle({ title, updatedAt, selected, onOpen }: {
  title: string;
  updatedAt?: number;
  selected: boolean;
  onOpen?: (anchor: HTMLButtonElement) => void;
}) {
  return (
    <div className="linked-overview-title-row">
      {onOpen ? (
        <button type="button" className="linked-overview-title" title={title} aria-current={selected ? 'true' : undefined}
          onClick={(event) => onOpen(event.currentTarget)}>{title}</button>
      ) : <span className="linked-overview-title" title={title}>{title}</span>}
      {updatedAt && updatedAt > 0 ? (
        <time className="linked-overview-title-activity" dateTime={new Date(updatedAt).toISOString()}
          title={date(updatedAt)}>{relative(updatedAt)}</time>
      ) : <span className="linked-overview-title-activity" aria-label="最近活动未知">—</span>}
    </div>
  );
}

function ToolCallButton({ call, onOpen }: {
  call?: MainNodeOverviewToolCall;
  onOpen: (anchor: HTMLButtonElement, eventId: string) => void;
}) {
  if (!call) return null;
  const { eventId, occurredAt } = call;
  const when = occurredAt ? new Date(occurredAt) : undefined;
  const label = when ? `执行过程，最后一次工具调用 ${when.toLocaleString('zh-CN', { hourCycle: 'h23' })}` : '执行过程';
  return (
    <button type="button" className="linked-overview-tool-call" aria-label={label} title={label}
      onClick={(event) => onOpen(event.currentTarget, eventId)}>
      <Wrench size={13} aria-hidden="true" />
      {when && <time dateTime={when.toISOString()}>{timeWithSeconds(when)}</time>}
    </button>
  );
}

function ProgressCell({ progress }: { progress: MainNodeLatestActivity | string }) {
  const { text, markdown, occurredAt } = typeof progress === 'string' ? { text: progress } : progress;
  return (
    <td role="cell" className="linked-overview-progress">
      <div className="linked-overview-progress-text" title={text}>
        {!!occurredAt && (
          <>
            <time className="linked-overview-progress-at" dateTime={new Date(occurredAt).toISOString()}
              title={new Date(occurredAt).toLocaleString('zh-CN', { hourCycle: 'h23' })}>{time(occurredAt)}</time>{' '}
          </>
        )}
        {markdown ? <MarkdownPreview text={markdown} /> : text}
      </div>
    </td>
  );
}

function ParentRow({ group, expanded, selected, onToggle, onOpen }: {
  group: MainNodeOverviewGroup;
  expanded: boolean;
  selected: boolean;
  onToggle: () => void;
  onOpen: (anchor: HTMLButtonElement, eventId?: string) => void;
}) {
  const { parent, children, associationsComplete, unconfirmedDelivery, queuedDeliveries, deliveryFailure, pendingCount } = group;
  const title = parent.title || '未命名会话';
  const display = mainNodeSessionPresentation(parent, parent.executionActivity);
  const links = children.length;
  const running = group.runningCount;
  const failure = deliveryFailure === 'failed' ? { status: 'failed', label: '投递失败' } :
    deliveryFailure === 'cancelled' ? { status: 'interrupted', label: '投递已取消' } : undefined;
  const deliveries = [
    failure,
    unconfirmedDelivery ? { status: 'waiting', label: '投递待确认' } : undefined,
    queuedDeliveries ? { status: 'waiting', label: `${queuedDeliveries} 条消息排队中` } : undefined,
  ].filter((delivery) => delivery !== undefined);
  const relation = !associationsComplete && !deliveries.length ? { status: 'stale', label: '执行关联同步中' } :
    children.some(({ target }) => target.state === 'offline') ? { status: 'offline', label: targetStates.offline } :
    children.some(({ target }) => target.state !== 'available' && target.state !== 'syncing')
      ? { status: 'stale', label: '子会话状态待确认' } : undefined;
  const offline = parent.executionState === 'source-offline';
  const state = offline ? { status: 'offline', label: '主节点离线' } : parent.archived ? { status: 'archived', label: '已归档' } : group.active || group.blocker ? undefined :
    deliveries[0] ?? (display.status === 'failed' || display.status === 'interrupted' ? undefined : relation);
  const status = group.active ? display.status : blockerStatus(group.blocker) ?? display.status;
  const rowStatus = state?.status ?? status;
  const progress = offline ? group.progress ?? '主节点离线' : group.managedWaiting ? '主轮次已结束，托管等待子会话' :
    group.blocker ? blockerReason(group.blocker) :
    deliveries.length ? group.progress || statusProgress[display.status] :
    group.progress || (relation && state !== relation ? relation.label : relation ? '等待刷新执行记录' : statusProgress[display.status]);
  const info = [
    links ? `${associationsComplete ? '' : '至少 '}${links} 个子会话` : associationsComplete && !failure && '无子会话',
    running ? `${running} 进行中` : '',
  ].filter(Boolean);
  const locations = parentLocations(children);
  return (
    <tr className="linked-overview-parent" role="row" data-row-status={rowStatus} data-selected={selected}>
      <td className="linked-overview-name" role="cell">
        {links ? (
          <button type="button" className="linked-overview-expand" aria-expanded={expanded}
            aria-label={`${expanded ? '折叠' : '展开'} ${title} 的子会话`}
            disabled={group.matchedChild} onClick={onToggle}>
            {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          </button>
        ) : <span className="linked-overview-expand-space" />}
        <div>
          <OverviewTitle title={title} updatedAt={display.updatedAt} selected={selected} onOpen={onOpen} />
          <div className="linked-overview-meta">
            {overviewStatus(status, state?.label)}
            {deliveries.filter((delivery) => delivery !== state).map(({ label }) => (
              <span key={label} className="linked-overview-status">{label}</span>
            ))}
            <ToolCallButton call={group.latestToolCall} onOpen={onOpen} />
            {(!!info.length || pendingCount > 0) && (
              <span className="linked-overview-group-meta">
                {info.map((text, index) => <Fragment key={index}>{index > 0 && ' · '}{text}</Fragment>)}
                {pendingCount > 0 && <strong>{info.length ? ' · ' : ''}{pendingCount} 待处理</strong>}
              </span>
            )}
            {[...locations].map(([key, label]) => (
              <span className="linked-overview-location" title={label} key={key}>{label}</span>
            ))}
          </div>
        </div>
      </td>
      <ProgressCell progress={progress} />
    </tr>
  );
}

function StandaloneRow({ row, selected, onOpen }: {
  row: MainNodeStandaloneRow;
  selected: boolean;
  onOpen: (anchor: HTMLButtonElement, eventId?: string) => void;
}) {
  const { session, workspaceName, blocker, progress, latestToolCall } = row;
  const location = session.project ? `${workspaceName} · ${session.project}` : workspaceName;
  const status = row.offline ? 'offline' : session.archived ? 'archived' : blockerStatus(blocker) ?? session.status;
  return (
    <tr className="linked-overview-standalone" role="row" data-row-status={status} data-selected={selected}>
      <td className="linked-overview-name" role="cell">
        <span className="linked-overview-expand-space" />
        <div>
          <OverviewTitle title={session.title || '未命名会话'} updatedAt={session.updatedAt} selected={selected} onOpen={onOpen} />
          <div className="linked-overview-meta">
            {overviewStatus(session.status, row.offline ? targetStates.offline : session.archived ? '已归档' : undefined)}
            {blocker && <span title={blockerReason(blocker)}>{overviewStatus(blockerStatus(blocker))}</span>}
            <ToolCallButton call={latestToolCall} onOpen={onOpen} />
            <span className="linked-overview-location" title={location}>{location}</span>
          </div>
        </div>
      </td>
      <ProgressCell progress={progress || (blocker ? blockerReason(blocker) : statusProgress[session.status])} />
    </tr>
  );
}

function ChildRow({ child, selected, onOpen }: {
  child: MainNodeOverviewChild;
  selected: boolean;
  onOpen: (anchor: HTMLButtonElement, eventId?: string) => void;
}) {
  const { workspaceName, sessionId, target, blocker, binding } = child;
  const session = mainNodeChildSession(child);
  const unavailable = target.state === 'available' ? undefined : targetStates[target.state];
  const title = session?.title || (session ? '未命名会话' : `目标会话 ${sessionId.slice(0, 8)}`);
  const delivery = executionDeliveryLabel(binding);
  const status = session?.status;
  const pending = blockerStatus(blocker);
  const waitingForDelivery = delivery && (status === 'idle' || status === 'completed');
  const rowStatus = session?.archived ? 'archived' :
    !status ? (target.state === 'offline' || target.state === 'missing-workspace' ? 'offline' : 'stale') :
    status === 'failed' ? status : pending ?? (waitingForDelivery ? 'waiting' : status);
  const progress = session?.latestActivity || child.cachedProgress || unavailable ||
    (session ? statusProgress[session.status] : '等待同步会话状态');
  const { label: location } = childLocation(child);
  return (
    <tr className="linked-overview-child" role="row" data-row-status={rowStatus} data-selected={selected}>
      <td className="linked-overview-name" role="cell">
        <OverviewTitle title={title} updatedAt={session?.updatedAt} selected={selected}
          onOpen={workspaceName ? onOpen : undefined} />
        <div className="linked-overview-meta">
          {overviewStatus(status, unavailable)}
          {blocker && <span title={blockerReason(blocker)}>{overviewStatus(pending)}</span>}
          {delivery && overviewStatus(undefined, delivery)}
          <ToolCallButton call={session?.latestToolCall} onOpen={onOpen} />
          <span className="linked-overview-location" title={location}>{location}</span>
        </div>
      </td>
      <ProgressCell progress={progress} />
    </tr>
  );
}

function MainNodeOverviewDetail({
  selection, target, child, standalone, parent, parentSummary, parentProgress, headerLocations, online, enabled, mobile, topbar, mobileNavigation,
  user, canSend, composeUrl, taskWatches, onClose, onRefresh, onOpenChild, onOpenCurrent,
}: {
  selection: OverviewSelection;
  standalone?: MainNodeStandaloneRow;
  target: MainNodeTarget;
  child?: MainNodeOverviewChild;
  parent: boolean;
  parentSummary?: MainNodeSession;
  parentProgress?: MainNodeLatestActivity;
  headerLocations?: ReadonlyMap<string, string>;
  online: boolean;
  enabled: boolean;
  mobile: boolean;
  topbar: ReactNode;
  mobileNavigation?: { runningList: RunningList; onSelectParent: (id: string) => void };
  user: User;
  canSend: boolean;
  composeUrl: string;
  taskWatches: ReturnType<typeof useTaskWatches>;
  onClose: () => void;
  onRefresh: () => void;
  onOpenChild: (child: ExecutionSelection) => void;
  onOpenCurrent: () => void;
}) {
  const { workspaceId, sessionId, workspaceName, execution, focus } = selection;
  const currentBinding = child?.binding;
  const savedBinding = execution?.binding;
  const turnId = savedBinding?.state === 'turn' ? savedBinding.turnId : undefined;
  const anchor = useMemo(() => turnId ? { turnId } : focus?.eventId ? focus : undefined, [turnId, focus]);
  const binding = !execution || (currentBinding?.state === 'turn' && currentBinding.turnId === turnId)
    ? currentBinding : savedBinding;
  const detail = useSessionDetail(sessionId, workspaceId, {
    poll: true, enabled: online && enabled, turnId,
  });
  const outside = parent && detail.page && !isMainNodeSession(detail.page.session, target.projectPath);
  const page = outside ? undefined : detail.page;
  const transferred = !!parentSummary?.managingSessionId;
  const scope = executionDetailScope(binding, page, transferred);
  const ordinary = !selection.parentId;
  const canHandle = (ordinary || parent || !!child) && scope.canHandle;
  const interaction = useExecutionInteraction(workspaceId, sessionId,
    online && enabled && user.role === 'admin' && canHandle);
  const childSession = child && mainNodeChildSession(child);
  const summary = ordinary ? page?.session ?? standalone?.session : parent ? parentSummary : childSession;
  const title = summary?.title || (summary ? '未命名会话' : `${parent ? '主会话' : '目标会话'} ${sessionId.slice(0, 8)}`);
  const turnActivity = binding?.state === 'turn' ? binding.activity : undefined;
  const progress = execution ? turnActivity?.latestActivity :
    parent ? parentProgress : standalone?.progress ?? childSession?.latestActivity;
  const parentActivity = parent ? page?.session ?? parentSummary : undefined;
  const summaryActivity = execution ? turnActivity : summary;
  const displayActivity = parentActivity ? mainNodeSessionPresentation(parentActivity, parentSummary?.executionActivity) :
    scope.display ?? (!page && summaryActivity
      ? { status: summaryActivity.status, updatedAt: summaryActivity.updatedAt ?? 0 } : undefined);
  let readOnlyReason: string | undefined;
  if (!parent && !ordinary) {
    if (transferred) readOnlyReason = transferredExecutionReason;
    else if (!child) readOnlyReason = '子会话关联待确认，此处的记录为只读。';
    else if (execution) readOnlyReason = scope.readOnlyReason;
  }
  const [notice, setNotice] = useState('');
  const [recordsOpen, setRecordsOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (mobile) panel.current?.querySelector<HTMLButtonElement>('.back-button')?.focus({ preventScroll: true });
    else setRecordsOpen(false);
  }, [mobile]);
  const count: ExecutionCountProps = parentSummary
    ? sessionExecutionCount(parentSummary, online, false)
    : { state: online ? 'loading' : 'source-offline' };
  function refresh() {
    if (online && enabled) void detail.loadDetail(sessionId);
  }
  return (
    <div className="linked-overview-detail" ref={panel}>
      {topbar}
      <Detail
        user={user}
        page={page}
        summary={{ title, project: summary?.project ?? (parent ? target.projectName : undefined) }}
        preview={progress && (
          <section className="linked-overview-preview" aria-label={execution ? '执行轮次进展' : '全览最新进展'}>
            <h2>{execution ? '本轮进展' : '最新进展'}</h2>
            <p>{progress.text}</p>
          </section>
        )}
        workspaceId={workspaceId}
        workspaceName={workspaceName}
        showWorkspaceInHeader={!parent}
        headerLocations={headerLocations}
        pendingInteraction={interaction}
        showSessionStatusWithPending
        displayActivity={displayActivity}
        connected={online}
        offline={!online}
        reconnect={online ? page?.reconnect : undefined}
        canSend={enabled && (!parent || canSend)}
        readOnly={readOnlyReason ? {
          reason: readOnlyReason,
          action: { label: transferred ? '打开负责会话' : '打开当前会话', run: onOpenCurrent },
        } : undefined}
        showApprovals={enabled && (parent || canHandle)}
        messageUrl={parent ? `${composeUrl}/${sessionId}/messages` : undefined}
        draftKey={ordinary ? undefined : parent ? `codex-monitor.main-node-overview-draft.${user.id}.${sessionId}` :
          `codex-monitor.execution-draft.${user.id}.${sessionId}`}
        taskWatch={taskWatches.forSession(workspaceId, sessionId, page?.session.archived)}
        loading={online && detail.detailBusy}
        syncing={detail.detailSyncing}
        error={outside ? '此会话不属于当前 Main Node 项目。' : detail.detailError}
        outlineData={page ? detail.outlineData : undefined}
        outlineError={page && online ? detail.outlineError : ''}
        onOutlineEntry={detail.loadOutlineEntry}
        focusAnchor={anchor}
        onLoadAnchor={detail.loadAnchor}
        onBack={mobile ? onClose : undefined}
        backLabel="返回任务全览"
        headerActions={!mobile && (
          <>
            {parent && page && (
              <Popover label="子会话" panelLabel="执行记录" description={executionCountDescription(count)}
                className="main-node-children-trigger" panelClassName="main-node-execution-popover"
                suffix={<ExecutionCount {...count} />} placement="auto">
                {(close, open) => open && (
                  <MainNodeExecutionRecords revision={target.revision} sessionId={sessionId} online={online}
                    executionCount={count} onOpen={(item) => { close(); onOpenChild(item); }} />
                )}
              </Popover>
            )}
            <button type="button" className="icon-button" aria-label="关闭会话详情" onClick={onClose}>
              <X size={18} aria-hidden="true" />
            </button>
          </>
        )}
        onRetry={refresh}
        onOlder={() => detail.loadDetail(sessionId, true, page?.before ?? undefined)}
        onMessageSent={() => { refresh(); onRefresh(); }}
        notify={setNotice}
      />
      {mobileNavigation && (
        <TaskDock
          mobile
          runningList={mobileNavigation.runningList}
          workspaceId={target.workspaceId}
          selected={parent ? sessionId : undefined}
          onSessions={onClose}
          sessions={false}
          onSelectSession={({ id }) => mobileNavigation.onSelectParent(id)}
          scopeLabel={target.projectName}
          trailingAction={parent && page && (
            <MainNodeExecutionTrigger executionCount={count} open={recordsOpen} onOpen={() => setRecordsOpen(true)} />
          )}
        />
      )}
      {mobileNavigation && parent && page && (
        <MainNodeExecutionRecords
          revision={target.revision}
          sessionId={sessionId}
          sessionTitle={page.session.title}
          online={online}
          executionCount={count}
          sheet={{ open: recordsOpen, onClose: () => setRecordsOpen(false) }}
          onOpen={(item) => { setRecordsOpen(false); onOpenChild(item); }}
        />
      )}
      {notice && <div className="toast" role="status" onClick={() => setNotice('')}>{notice}</div>}
    </div>
  );
}
