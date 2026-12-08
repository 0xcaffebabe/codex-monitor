import { Plus } from 'lucide-react';
import { useEffect, useId, useRef, useState, type MouseEvent, type RefObject } from 'react';
import type { AttentionSession } from '../../attention-types';
import {
  mainNodeSessionPresentation,
  type MainNodeExecutionActivity,
  type MainNodeSettings,
  type MainNodeTarget,
} from '../../control-types';
import { cx } from '../../shared/format';
import { Brand } from '../../shared/ui/Brand';
import { Popover } from '../../shared/ui/Popover';
import { useMediaQuery } from '../../shared/useMediaQuery';
import type { Session, User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import { closeMainNodeOverview, mainNodePath, navigateMainNode, openMainNodeOverview } from '../../workspace-scope';
import { useTaskWatches } from '../attention/useTaskWatches';
import { Detail, NewSessionDetail } from '../session/SessionDetail';
import { useSessionDetail } from '../session/useSessionDetail';
import { Settings } from '../settings/Settings';
import { SessionListToggle, SessionPanes } from '../workspace/SessionPanes';
import { TaskDock } from '../workspace/TaskDock';
import type { WorkspaceAction } from '../workspace/WorkspaceActions';
import { useDesktopLayout } from '../workspace/useDesktopLayout';
import { useWorkspaces } from '../workspaces/useWorkspaces';
import { ExecutionCount, type ExecutionCountProps } from './ExecutionCount';
import { MainNodeExecutionDetail, MainNodeExecutionRecords } from './MainNodeExecutionRecords';
import { MainNodeOverview, type OverviewExecution } from './MainNodeOverview';
import { MainNodeSessionList } from './MainNodeSessionList';
import { MainNodeShortcuts } from './MainNodeShortcuts';
import {
  useMainNode,
  isMainNodeSession,
  useMainNodeProject,
  useMainNodeSelection,
} from './useMainNode';
import { useMainNodeExecutionCounts } from './useMainNodeExecutionCounts';
import type { ExecutionSelection } from './useMainNodeExecutions';
import { useMainNodeRunningSessions, useMainNodeSessionList } from './useMainNodeSessionList';

function follow(event: MouseEvent<HTMLAnchorElement>, url: string, onFollow?: () => void) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  event.preventDefault();
  onFollow?.();
  navigateMainNode(url);
}

function returnToMainNodeList() {
  navigateMainNode(mainNodePath);
}

export default function MainNodePage({ user, onLogout }: { user: User; onLogout: () => void }) {
  const { settings, error, applySettings, refresh } = useMainNode();
  const workspaceModel = useWorkspaces(user.id, { syncSelection: false });
  const mobile = useMediaQuery('(max-width: 760px)');
  const [action, setAction] = useState<WorkspaceAction>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const admin = user.role === 'admin';
  const target = settings?.target;
  const workspace = settings?.workspace ?? null;
  const selection = useMainNodeSelection(target);
  const showPane = !!selection.selected || (selection.creating && admin);
  const searchRef = useRef<HTMLInputElement>(null);
  const layout = useDesktopLayout(
    showPane ? selection.selected ?? 'new' : undefined,
    searchRef,
    'codex-monitor.main-node-layout.v1',
  );
  const runningList = useMainNodeRunningSessions(target, workspace, mobile);
  const createLink = selection.link(undefined, true);
  const targetLabel = target && `${workspace?.name ?? target.workspaceId} / ${target.projectName}`;
  const toast = notice && (
    <div className="toast" role="status" onClick={() => setNotice('')}>
      {notice}
    </div>
  );
  return (
    <>
      <div className={cx(
        'app-shell main-node',
        showPane && 'has-detail',
        !layout.sessionsVisible && 'sessions-collapsed',
      )}>
        <main className="main">
          <header className="main-node-header">
            {showPane && (
              <SessionListToggle visible={layout.sessionsVisible} onToggle={layout.toggleSessions} />
            )}
            <a className="main-node-brand" href="/" aria-label="返回监控首页">
              <Brand />
              <h1>Main Node 任务台</h1>
            </a>
            {target && (
              <div className="main-node-target" role="group" aria-label="Main Node 工作空间和项目">
                <strong
                  className="main-node-target-name"
                  title={`${targetLabel}\n${target.projectPath}`}
                >
                  {targetLabel}
                </strong>
                <span className="main-node-connection" data-online={!!workspace?.online}>
                  {workspace ? (workspace.online ? '在线' : '离线') : '工作空间已移除'}
                </span>
                {admin && (
                  <Popover
                    label="新建会话"
                    className="main-node-create"
                    placement="below"
                    icon={<Plus size={16} aria-hidden="true" />}
                  >
                    {(close) => (
                      <div className="session-action-options">
                        <a
                          href={createLink}
                          onClick={(event) => {
                            close();
                            follow(event, createLink);
                          }}
                        >
                          新建主会话
                        </a>
                        <button
                          type="button"
                          aria-haspopup="dialog"
                          onClick={() => {
                            close();
                            setAction('new');
                          }}
                        >
                          选择项目新建
                        </button>
                      </div>
                    )}
                  </Popover>
                )}
              </div>
            )}
            <MainNodeShortcuts
              user={user}
              workspaceId={target?.workspaceId ?? ''}
              model={workspaceModel}
              action={action}
              setAction={setAction}
              mobile={mobile}
              onSettings={() => setSettingsOpen(true)}
              onLogout={onLogout}
            />
          </header>
          {error && (
            <div className="main-node-notice alert error" role="alert">
              <span>{error}</span>
              <button className="secondary" type="button" onClick={() => void refresh()}>
                重试
              </button>
            </div>
          )}
          {!settings && !error && <p role="status">正在读取 Main Node 配置…</p>}
          {settings && !settings.target && (
            <div className="main-node-empty">
              <h2>尚未配置 Main Node</h2>
              {admin ? (
                <button className="primary" type="button" onClick={() => setSettingsOpen(true)}>
                  配置工作空间和项目
                </button>
              ) : (
                <p>请联系管理员配置工作空间和项目。</p>
              )}
            </div>
          )}
          {target && (
            <MainNodeWorkspace
              key={target.revision}
              target={target}
              workspace={workspace}
              workspaces={workspaceModel.workspaces}
              user={user}
              selection={selection}
              showPane={showPane}
              searchRef={searchRef}
              layout={layout}
              settingsAvailable={!error}
              notify={setNotice}
            />
          )}
        </main>
        {mobile && target && (
          <TaskDock
            key={target.revision}
            mobile
            runningList={runningList}
            workspaceId={target.workspaceId}
            selected={selection.selected}
            onSessions={returnToMainNodeList}
            sessions={!showPane}
            onSelectSession={({ id }) => navigateMainNode(selection.link(id))}
            scopeLabel={target.projectName}
          />
        )}
      </div>
      {settingsOpen ? (
        <Settings
          user={user}
          workspaceAvailable={false}
          toast={toast}
          notify={setNotice}
          onMainNodeChange={applySettings}
          onClose={() => setSettingsOpen(false)}
        />
      ) : (
        toast
      )}
    </>
  );
}

function MainNodeWorkspace({
  target,
  workspace,
  workspaces,
  user,
  selection,
  showPane,
  searchRef,
  layout,
  settingsAvailable,
  notify,
}: {
  target: MainNodeTarget;
  workspace: MainNodeSettings['workspace'];
  workspaces: ManagedWorkspace[];
  user: User;
  selection: ReturnType<typeof useMainNodeSelection>;
  showPane: boolean;
  searchRef: RefObject<HTMLInputElement | null>;
  layout: ReturnType<typeof useDesktopLayout>;
  settingsAvailable: boolean;
  notify: (message: string) => void;
}) {
  const { selected, creating, invalid, overview, link } = selection;
  const online = !!workspace?.online;
  const admin = user.role === 'admin';
  const taskWatches = useTaskWatches(admin);
  const project = useMainNodeProject(target, online, admin);
  const canSend = admin && settingsAvailable && online && !!project?.available;
  const list = useMainNodeSessionList(target, workspace, creating && admin);
  const detail = useSessionDetail(selected, target.workspaceId, { poll: true, enabled: online });
  const page = detail.page && isMainNodeSession(detail.page.session, target.projectPath)
    ? detail.page
    : undefined;
  const listed = list.sessions.find(({ id }) => id === selected);
  const counts = useMainNodeExecutionCounts(target.revision, online, selected && !listed ? [selected] : []);
  const activities = new Map(list.sessions.map(({ id, executionActivity }) => [id, executionActivity]));
  if (selected && !listed) activities.set(selected, counts.activities[selected]);
  const [selectedExecution, setSelectedExecution] = useState<{ mainId: string; execution: ExecutionSelection }>();
  const execution = selectedExecution && selectedExecution.mainId === selected ? selectedExecution.execution : undefined;
  const recordsInSheet = useMediaQuery('(max-width: 1100px)');
  const [recordsFor, setRecordsFor] = useState<string>();
  const recordsOpen = !!selected && recordsFor === selected;
  const [overviewEntry, setOverviewEntry] = useState<{
    source?: string;
    main?: Session;
    execution?: OverviewExecution;
  }>();
  const entry = overviewEntry?.source === selected ? overviewEntry : undefined;
  useEffect(() => {
    if (recordsFor && (!recordsInSheet || recordsFor !== selected)) setRecordsFor(undefined);
    if (selectedExecution && selectedExecution.mainId !== selected) setSelectedExecution(undefined);
  }, [recordsFor, recordsInSheet, selected, selectedExecution]);
  const composeUrl = `/api/main-node/${target.revision}/sessions`;
  const firstMain = list.sessions.find((session) => isMainNodeSession(session, target.projectPath));
  const executionWorkspace = workspaces.find(({ id }) => id === execution?.workspaceId);

  function showOverview(main?: Session, execution?: OverviewExecution) {
    setOverviewEntry({ source: selected, main, execution });
    openMainNodeOverview();
  }
  function openOverviewSession(mainId: string, nextExecution?: ExecutionSelection) {
    if (nextExecution) setSelectedExecution({ mainId, execution: nextExecution });
    else {
      setSelectedExecution(undefined);
      setRecordsFor(undefined);
    }
    if (mainId === selected) closeMainNodeOverview();
    else navigateMainNode(link(mainId), true);
  }

  return (
    <>
      {!online && (
        <p className="main-node-notice" role="status">
          {workspace
            ? '节点离线。已加载的记录和草稿仍可查看，连接恢复后可发送。'
            : '请在系统设置中选择可用的工作空间。'}
        </p>
      )}
      {online && project?.error && (
        <p className="main-node-notice alert warning" role="status">
          {project.error}
        </p>
      )}
      {invalid && (
        <p className="main-node-notice alert warning" role="status">
          此链接的会话或目标与当前 Main Node 配置不符。
        </p>
      )}
      <SessionPanes
        split={showPane}
        onCloseDrawer={showPane && layout.sessionDrawerOpen ? layout.closeSessionDrawer : undefined}
      >
        <MainNodeSessionList
          searchRef={searchRef}
          list={list}
          online={online}
          selected={selected}
          link={link}
          onFollow={(event, href) => follow(event, href, layout.closeSessionDrawer)}
          onOpenOverview={() => showOverview(page?.session ?? firstMain)}
        />
        {creating && admin && (
          <MainNodeDraft
            target={target}
            workspace={workspace}
            activeSessions={list.activeSessions}
            user={user}
            canSend={canSend}
            composeUrl={composeUrl}
            link={link}
            onCreated={list.reloadAfterCreation}
          />
        )}
        {selected && (
          <MainNodeDetail
            key={selected}
            target={target}
            workspace={workspace}
            user={user}
            sessionId={selected}
            detail={detail}
            page={page}
            taskWatches={taskWatches}
            activeSessions={list.activeSessions}
            executionCount={listed ? {
              count: listed.executionCount,
              state: !online ? 'source-offline' : list.cached ? 'source-unavailable' : listed.executionState,
            } : { count: counts.counts[selected], state: counts.state }}
            executionActivity={activities.get(selected)}
            canSend={canSend}
            composeUrl={composeUrl}
            notify={notify}
            recordsSheet={recordsInSheet ? { open: recordsOpen, onClose: () => setRecordsFor(undefined) } : undefined}
            onShowRecords={() => setRecordsFor(selected)}
            onOpenExecution={(execution) => setSelectedExecution({ mainId: selected, execution })}
            onOpenOverview={() => showOverview(page?.session)}
            onMessageSent={() => void list.loadList(false, true)}
          />
        )}
      </SessionPanes>
      {page && execution && (
        <MainNodeExecutionDetail
          key={JSON.stringify([selected, execution.workspaceId, execution.sessionId])}
          execution={execution}
          workspace={executionWorkspace}
          user={user}
          taskWatches={taskWatches}
          onClose={() => setSelectedExecution(undefined)}
          onOpenOverview={(session) => showOverview(page.session, { selection: execution, session })}
        />
      )}
      {overview && (
        <MainNodeOverview
          user={user}
          target={target}
          workspace={workspace}
          workspaces={workspaces}
          main={selected ? page?.session : entry?.main ?? firstMain}
          activities={activities}
          execution={entry?.execution}
          canSend={canSend}
          taskWatches={taskWatches}
          onClose={closeMainNodeOverview}
          onOpenSession={openOverviewSession}
        />
      )}
    </>
  );
}

function MainNodeDraft({
  target,
  workspace,
  activeSessions,
  user,
  canSend,
  composeUrl,
  link,
  onCreated,
}: {
  target: MainNodeTarget;
  workspace: MainNodeSettings['workspace'];
  activeSessions: AttentionSession[];
  user: User;
  canSend: boolean;
  composeUrl: string;
  link: (id?: string) => string;
  onCreated: () => void;
}) {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return (
    <NewSessionDetail
      user={user}
      title="新建主会话"
      activeSessions={activeSessions}
      onBack={returnToMainNodeList}
      options={{
        workspaceId: target.workspaceId,
        workspace,
        fixedProject: { id: target.projectId, path: target.projectPath },
        draftKey: `codex-monitor.main-node-draft.${user.id}.${target.projectId}`,
        url: composeUrl,
        enabled: canSend,
        onCreated: (threadId) => {
          if (!mounted.current) return;
          onCreated();
          navigateMainNode(link(threadId));
        },
      }}
    />
  );
}

function MainNodeDetail({
  target,
  workspace,
  user,
  sessionId,
  detail,
  page,
  taskWatches,
  activeSessions,
  executionCount,
  executionActivity,
  canSend,
  composeUrl,
  notify,
  recordsSheet,
  onShowRecords,
  onOpenExecution,
  onOpenOverview,
  onMessageSent,
}: {
  target: MainNodeTarget;
  workspace: MainNodeSettings['workspace'];
  user: User;
  sessionId: string;
  detail: ReturnType<typeof useSessionDetail>;
  page?: ReturnType<typeof useSessionDetail>['page'];
  taskWatches: ReturnType<typeof useTaskWatches>;
  activeSessions: AttentionSession[];
  executionCount: ExecutionCountProps;
  executionActivity?: MainNodeExecutionActivity;
  canSend: boolean;
  composeUrl: string;
  notify: (message: string) => void;
  recordsSheet?: { open: boolean; onClose: () => void };
  onShowRecords: () => void;
  onOpenExecution: (execution: ExecutionSelection) => void;
  onOpenOverview: () => void;
  onMessageSent: () => void;
}) {
  const online = !!workspace?.online;
  const countId = useId();
  const scopeError = detail.page && !page ? '此会话不属于当前 Main Node 项目。' : '';
  const refresh = () => {
    if (online) void detail.loadDetail(sessionId);
  };
  return (
    <>
      <Detail
        user={user}
        page={page}
        displayActivity={page && mainNodeSessionPresentation(page.session, executionActivity)}
        workspaceId={target.workspaceId}
        workspaceName={workspace?.name ?? target.workspaceId}
        connected={online}
        offline={!online}
        reconnect={online ? page?.reconnect : undefined}
        canSend={canSend}
        messageUrl={`${composeUrl}/${sessionId}/messages`}
        loading={online && detail.detailBusy && !scopeError}
        syncing={detail.detailSyncing}
        error={scopeError || detail.detailError}
        outlineData={page ? detail.outlineData : undefined}
        outlineError={page && online ? detail.outlineError : ''}
        onOutlineEntry={detail.loadOutlineEntry}
        onBack={returnToMainNodeList}
        onOpenOverview={page ? onOpenOverview : undefined}
        activeSessions={activeSessions}
        taskWatch={taskWatches.forSession(target.workspaceId, sessionId, page?.session.archived)}
        onRetry={refresh}
        onOlder={() =>
          online && page
            ? detail.loadDetail(sessionId, true, page.before ?? undefined)
            : Promise.resolve()
        }
        onMessageSent={() => {
          refresh();
          onMessageSent();
        }}
        notify={notify}
        headerActions={recordsSheet && page && (
          <button
            className="main-node-children-trigger"
            type="button"
            aria-haspopup="dialog"
            aria-expanded={recordsSheet.open}
            aria-describedby={countId}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              onShowRecords();
            }}
          >
            子会话
            <ExecutionCount {...executionCount} descriptionId={countId} />
          </button>
        )}
      />
      {page && (
        <MainNodeExecutionRecords
          revision={target.revision}
          sessionId={sessionId}
          online={online}
          executionCount={executionCount}
          sheet={recordsSheet}
          onOpen={onOpenExecution}
        />
      )}
    </>
  );
}
