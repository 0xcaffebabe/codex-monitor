import { GitMerge, PanelsLeftBottom, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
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
import { ThemeToggle } from '../../shared/ui/ThemeToggle';
import { useMediaQuery } from '../../shared/useMediaQuery';
import type { User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import {
  closeMainNodeOverview,
  mainNodeListUrl,
  navigateMainNode,
  openMainNodeOverview,
  openWorkspaceSession,
  workspaceHomeUrl,
} from '../../workspace-scope';
import { useTaskWatches } from '../attention/useTaskWatches';
import { NewSessionComposer, type NewSessionOptions } from '../control/NewSessionComposer';
import { Detail, NewSessionDetail } from '../session/SessionDetail';
import { useSessionDetail } from '../session/useSessionDetail';
import { Settings } from '../settings/Settings';
import { Sub2ApiUsageSummary } from '../usage/Sub2ApiUsageSummary';
import { OverviewNewSessionDialog } from '../workspace/OverviewNewSession';
import { SessionListToggle, SessionPanes } from '../workspace/SessionPanes';
import type { RunningTask } from '../workspace/running-overview-model';
import { TaskDock } from '../workspace/TaskDock';
import type { WorkspaceAction } from '../workspace/WorkspaceActions';
import { useDesktopLayout } from '../workspace/useDesktopLayout';
import { useWorkspaces } from '../workspaces/useWorkspaces';
import { sessionExecutionCount, type ExecutionCountProps } from './ExecutionCount';
import { MainNodeExecutionDetail, MainNodeExecutionRecords, MainNodeExecutionTrigger } from './MainNodeExecutionRecords';
import { MainNodeLinkedOverview } from './MainNodeLinkedOverview';
import { MainNodeMergeDialog } from './MainNodeMergeDialog';
import { MainNodeOverview } from './MainNodeOverview';
import { MainNodeConnection } from './MainNodeOverviewHeader';
import { MainNodeSessionList } from './MainNodeSessionList';
import { MainNodeShortcutDialogs, MainNodeShortcuts } from './MainNodeShortcuts';
import {
  useMainNode,
  isMainNodeSession,
  useMainNodeProject,
  useMainNodeSelection,
} from './useMainNode';
import { useMainNodeExecutionCounts } from './useMainNodeExecutionCounts';
import type { ExecutionSelection } from './useMainNodeExecutions';
import { useMainNodeRunningSessions, useMainNodeSessionList } from './useMainNodeSessionList';

function follow(
  event: MouseEvent<HTMLAnchorElement>,
  url: string,
  navigate: (url: string) => void = navigateMainNode,
) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  event.preventDefault();
  navigate(url);
}

function returnToMainNodeList() {
  navigateMainNode(mainNodeListUrl());
}

export default function MainNodePage({ user, onLogout, dark, setDark }: {
  user: User;
  onLogout: () => void;
  dark: boolean;
  setDark: (value: boolean) => void;
}) {
  const { settings, error, applySettings, refresh } = useMainNode();
  const workspaceModel = useWorkspaces(user.id, { syncSelection: false });
  const mobile = useMediaQuery('(max-width: 760px)');
  const [shortcut, setShortcut] = useState<{ action: WorkspaceAction; workspaceId: string }>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sub2ApiRevision, setSub2ApiRevision] = useState(0);
  const [notice, setNotice] = useState('');
  const admin = user.role === 'admin';
  const rereadSub2Api = () => setSub2ApiRevision((value) => value + 1);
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
  const createLink = selection.link(undefined, true);
  const targetLabel = target && `${workspace?.name ?? target.workspaceId} / ${target.projectName}`;
  const toast = notice && (
    <div className="toast" role="status" onClick={() => setNotice('')}>
      {notice}
    </div>
  );
  function shortcuts(workspaceId = target?.workspaceId ?? '', detailLabel?: string, inOverview = false) {
    return (
      <MainNodeShortcuts
        admin={admin}
        hasWorkspaces={workspaceModel.workspaces.length > 0}
        hasTarget={!!target}
        mobile={mobile}
        inOverview={inOverview}
        overviewMenu={mobile && inOverview && target ? (close) => (
          <>
            <div className="main-node-menu-location" role="group" aria-label="当前工作空间和项目">
              <span>{workspace?.name ?? target.workspaceId}</span>
              <strong>{target.projectName}</strong>
              <MainNodeConnection workspace={workspace} />
            </div>
            <ThemeToggle dark={dark} showLabel setDark={(next) => { setDark(next); close(); }} />
          </>
        ) : undefined}
        detailLabel={detailLabel}
        onManageWorkspaces={() => workspaceModel.setManaging(true)}
        onAction={(action) => setShortcut({ action, workspaceId })}
        onSettings={() => setSettingsOpen(true)}
      />
    );
  }
  const targetControls = target && (
    <div className="main-node-target" role="group" aria-label="Main Node 工作空间和项目">
      <strong
        className="main-node-target-name"
        title={`${targetLabel}\n${target.projectPath}`}
      >
        {targetLabel}
      </strong>
      <MainNodeConnection workspace={workspace} />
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
                  setShortcut({ action: 'new', workspaceId: target.workspaceId });
                }}
              >
                选择项目新建
              </button>
            </div>
          )}
        </Popover>
      )}
    </div>
  );
  const header = (
    <>
      {mobile && selection.selected ? shortcuts(target?.workspaceId, targetLabel ?? undefined) : (
        <header className="main-node-header">
          {showPane && (
            <SessionListToggle visible={layout.sessionsVisible} onToggle={layout.toggleSessions} />
          )}
          <a className="main-node-brand" href={workspaceHomeUrl} aria-label="返回工作空间">
            <Brand />
            <h1>Main Node 任务台</h1>
          </a>
          {targetControls}
          {shortcuts()}
        </header>
      )}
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
    </>
  );
  const shortcutDialogs = (showTask?: (task: RunningTask) => void) => (
    <MainNodeShortcutDialogs
      user={user}
      workspaceId={shortcut?.workspaceId ?? target?.workspaceId ?? ''}
      model={workspaceModel}
      action={shortcut?.action}
      onClose={() => {
        if (shortcut?.action === 'usage') rereadSub2Api();
        setShortcut(undefined);
      }}
      onContinue={(source, session) => {
        if (showTask && target?.workspaceId === source.id && isMainNodeSession(session, target.projectPath)) {
          showTask({ workspace: source, session });
        } else {
          openWorkspaceSession(source.id, session.id);
        }
      }}
    />
  );
  return (
    <>
      {target ? (
        <MainNodeWorkspace
          key={target.revision}
          target={target}
          workspace={workspace}
          workspaces={workspaceModel.workspaces}
          user={user}
          selection={selection}
          showPane={showPane}
          mobile={mobile}
          searchRef={searchRef}
          layout={layout}
          settingsAvailable={!error}
          notify={setNotice}
          header={header}
          overviewActions={
            <>
              {!mobile && <ThemeToggle dark={dark} setDark={setDark} />}
              {admin && <Sub2ApiUsageSummary key={user.id} userId={user.id} revision={sub2ApiRevision} />}
              {shortcuts(target.workspaceId, undefined, true)}
            </>
          }
          renderOverviewDialogs={shortcutDialogs}
          executionTopbar={mobile ? shortcuts : undefined}
        />
      ) : (
        <MainNodeShell showPane={showPane} sessionsVisible={layout.sessionsVisible}>
          {header}
        </MainNodeShell>
      )}
      {!selection.overview && shortcutDialogs()}
      {settingsOpen ? (
        <Settings
          user={user}
          workspaceAvailable={false}
          toast={toast}
          notify={setNotice}
          onLogout={onLogout}
          onMainNodeChange={applySettings}
          onSub2ApiChange={rereadSub2Api}
          onClose={() => setSettingsOpen(false)}
        />
      ) : (
        toast
      )}
    </>
  );
}

function MainNodeShell({ showPane, sessionsVisible, children, dock }: {
  showPane: boolean;
  sessionsVisible: boolean;
  children: ReactNode;
  dock?: ReactNode;
}) {
  return (
    <div className={cx(
      'app-shell main-node',
      showPane && 'has-detail',
      !sessionsVisible && 'sessions-collapsed',
    )}>
      <main className="main">{children}</main>
      {dock}
    </div>
  );
}

function MainNodeWorkspace({
  target,
  workspace,
  workspaces,
  user,
  selection,
  showPane,
  mobile,
  searchRef,
  layout,
  settingsAvailable,
  notify,
  header,
  overviewActions,
  renderOverviewDialogs,
  executionTopbar,
}: {
  target: MainNodeTarget;
  workspace: MainNodeSettings['workspace'];
  workspaces: ManagedWorkspace[];
  user: User;
  selection: ReturnType<typeof useMainNodeSelection>;
  showPane: boolean;
  mobile: boolean;
  searchRef: RefObject<HTMLInputElement | null>;
  layout: ReturnType<typeof useDesktopLayout>;
  settingsAvailable: boolean;
  notify: (message: string) => void;
  header: ReactNode;
  overviewActions: ReactNode;
  renderOverviewDialogs: (showTask: (task: RunningTask) => void) => ReactNode;
  executionTopbar?: (workspaceId: string, label: string) => ReactNode;
}) {
  const { selected, creating, invalid, overview, link } = selection;
  const online = !!workspace?.online;
  const admin = user.role === 'admin';
  const taskWatches = useTaskWatches(admin);
  const project = useMainNodeProject(target, online, admin);
  const canSend = admin && settingsAvailable && online && !!project?.available;
  const [splitRequested, setSplitRequested] = useState(false);
  const splitOverview = !mobile && splitRequested;
  const [creatingInOverview, setCreatingInOverview] = useState(false);
  useEffect(() => {
    if (!overview || mobile) setSplitRequested(false);
    if (!overview) setCreatingInOverview(false);
  }, [mobile, overview]);
  const draftActive = admin && (creating || creatingInOverview);
  const list = useMainNodeSessionList(target, workspace, draftActive, !overview || splitOverview || creatingInOverview);
  const overviewSearchRef = useRef<HTMLInputElement>(null);
  const runningList = useMainNodeRunningSessions(target, workspace, overview ? splitOverview : mobile);
  const detail = useSessionDetail(selected, target.workspaceId, { poll: true, enabled: online && !overview });
  const page = detail.page && isMainNodeSession(detail.page.session, target.projectPath)
    ? detail.page
    : undefined;
  const listed = list.sessions.find(({ id }) => id === selected);
  const counts = useMainNodeExecutionCounts(
    target.revision,
    online,
    selected && !listed && !overview ? [selected] : [],
  );
  const executionCount = listed
    ? sessionExecutionCount(listed, online, list.cached)
    : { count: selected ? counts.counts[selected] : undefined, state: counts.state };
  const executionActivity = listed ? listed.executionActivity : selected ? counts.activities[selected] : undefined;
  const managingSessionId = listed?.managingSessionId ?? (selected ? counts.counts[selected]?.managingSessionId : undefined);
  const [selectedExecution, setSelectedExecution] = useState<{ mainId: string; execution: ExecutionSelection }>();
  const execution = selectedExecution && selectedExecution.mainId === selected ? selectedExecution.execution : undefined;
  const recordsInSheet = useMediaQuery('(max-width: 1100px)');
  const [recordsFor, setRecordsFor] = useState<string>();
  const recordsOpen = !!selected && recordsFor === selected;
  const childrenTrigger = selected && page && (
    <MainNodeExecutionTrigger
      executionCount={executionCount}
      open={recordsOpen}
      onOpen={() => setRecordsFor(selected)}
    />
  );
  useEffect(() => {
    if (recordsFor && (!recordsInSheet || recordsFor !== selected)) setRecordsFor(undefined);
    if (selectedExecution && selectedExecution.mainId !== selected) setSelectedExecution(undefined);
  }, [recordsFor, recordsInSheet, selected, selectedExecution]);
  const composeUrl = `/api/main-node/${target.revision}/sessions`;
  const executionWorkspace = workspaces.find(({ id }) => id === execution?.workspaceId);

  function openOverviewSession(sessionId: string) {
    setSelectedExecution(undefined);
    setRecordsFor(undefined);
    layout.closeSessionDrawer();
    if (sessionId === selected) closeMainNodeOverview();
    else navigateMainNode(link(sessionId), true);
  }

  const createInOverview = admin ? () => setCreatingInOverview(true) : undefined;
  const draftOptions = {
    target, workspace, activeSessions: list.activeSessions, user, canSend, composeUrl,
  };
  function overviewDialogs(showTask: (task: RunningTask) => void, showOrdinary: (node: ManagedWorkspace, id: string) => void) {
    return (
      <>
        {renderOverviewDialogs(showTask)}
        {creatingInOverview && admin && (
          <MainNodeDraft
            {...draftOptions}
            picker={{ workspaces, onCreated: (node, id) => {
              setCreatingInOverview(false);
              setSplitRequested(false);
              showOrdinary(node, id);
            } }}
            onClose={() => setCreatingInOverview(false)}
            onCreated={(id) => {
              setCreatingInOverview(false);
              if (workspace) showTask({ workspace, session: { id, updatedAt: Date.now() } });
              if (splitOverview) void runningList.loadList(false, true);
            }}
          />
        )}
      </>
    );
  }

  return (
    <>
      <MainNodeShell
        showPane={showPane}
        sessionsVisible={layout.sessionsVisible}
        dock={mobile && (
          <TaskDock
            mobile
            runningList={runningList}
            workspaceId={target.workspaceId}
            selected={selected}
            onSessions={returnToMainNodeList}
            sessions={!showPane}
            onSelectSession={({ id }) => navigateMainNode(link(id))}
            scopeLabel={target.projectName}
            trailingAction={childrenTrigger}
          />
        )}
      >
        {header}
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
            onFollow={(event, href) => follow(event, href, (url) => {
              layout.closeSessionDrawer();
              navigateMainNode(url);
            })}
            onOpenOverview={openMainNodeOverview}
          />
          {creating && admin && (
            <MainNodeDraft
              {...draftOptions}
              onCreated={(id) => {
                list.reloadAfterCreation();
                navigateMainNode(link(id));
              }}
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
              executionCount={executionCount}
              executionActivity={executionActivity}
              managingSessionId={managingSessionId}
              sessionLink={link}
              canSend={canSend}
              composeUrl={composeUrl}
              notify={notify}
              recordsSheet={recordsInSheet ? { open: recordsOpen, onClose: () => setRecordsFor(undefined) } : undefined}
              readExecutionRecords={!overview}
              headerActions={!mobile && recordsInSheet && childrenTrigger}
              onOpenExecution={(execution) => setSelectedExecution({ mainId: selected, execution })}
              onOpenOverview={openMainNodeOverview}
              onMessageSent={() => void list.loadList(false, true)}
            />
          )}
        </SessionPanes>
      </MainNodeShell>
      {page && execution && (
        <MainNodeExecutionDetail
          key={JSON.stringify([selected, execution.workspaceId, execution.sessionId])}
          execution={execution}
          workspace={executionWorkspace}
          user={user}
          taskWatches={taskWatches}
          transferred={!!managingSessionId}
          suspended={overview}
          onClose={() => setSelectedExecution(undefined)}
          onOpenOverview={openMainNodeOverview}
          mobileTopbar={executionTopbar?.(execution.workspaceId, executionWorkspace?.name ?? execution.workspaceName)}
        />
      )}
      {overview && (
        <MainNodeLinkedOverview
          user={user}
          target={target}
          workspace={workspace}
          workspaces={workspaces}
          mobile={mobile}
          mobileTopbar={executionTopbar}
          canSend={canSend}
          composeUrl={composeUrl}
          taskWatches={taskWatches}
          linkedSession={selected}
          headerActions={overviewActions}
          onCreate={createInOverview}
          renderDialogs={overviewDialogs}
          split={splitOverview}
          onSplit={mobile ? undefined : () => setSplitRequested(true)}
          renderSplit={(current, onSelectSession, showOrdinary) => (
            <MainNodeOverview
              user={user}
              target={target}
              workspace={workspace}
              workspaces={workspaces}
              list={runningList}
              selected={current ?? selected}
              canSend={canSend}
              composeUrl={composeUrl}
              taskWatches={taskWatches}
              headerActions={overviewActions}
              onCreate={createInOverview}
              onReturn={() => setSplitRequested(false)}
              renderDialogs={(showTask) => overviewDialogs(showTask, showOrdinary)}
              sessionList={
                <Popover
                  label="主会话列表"
                  displayLabel=""
                  className="main-node-overview-list-trigger"
                  panelClassName="main-node-overview-list"
                  placement="auto"
                  icon={<PanelsLeftBottom size={18} aria-hidden="true" />}
                >
                  {(close, open) => open && (
                    <MainNodeSessionList
                      id="overview-main-node-sessions"
                      searchRef={overviewSearchRef}
                      list={list}
                      online={online}
                      selected={selected}
                      link={link}
                      onFollow={(event, href) => follow(event, href, (url) => {
                        close();
                        layout.closeSessionDrawer();
                        navigateMainNode(url, true);
                      })}
                    />
                  )}
                </Popover>
              }
              onOpenSession={openOverviewSession}
              onSelectSession={onSelectSession}
              onClose={closeMainNodeOverview}
            />
          )}
          onClose={closeMainNodeOverview}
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
  picker,
  onClose,
  onCreated,
}: {
  target: MainNodeTarget;
  workspace: MainNodeSettings['workspace'];
  activeSessions: AttentionSession[];
  user: User;
  canSend: boolean;
  composeUrl: string;
  picker?: { workspaces: ManagedWorkspace[]; onCreated: (node: ManagedWorkspace, id: string) => void };
  onClose?: () => void;
  onCreated: (id: string) => void;
}) {
  const mounted = useRef(false);
  const [workspaceId, setWorkspaceId] = useState(target.workspaceId);
  const selectedNode = picker?.workspaces.find(({ id }) => id === workspaceId);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const options: NewSessionOptions = {
    workspaceId: target.workspaceId,
    workspace,
    fixedProject: { id: target.projectId, path: target.projectPath },
    draftKey: `codex-monitor.main-node-draft.${user.id}.${target.projectId}`,
    url: composeUrl,
    enabled: canSend,
    onCreated: (threadId) => {
      if (mounted.current) onCreated(threadId);
    },
  };
  return onClose && picker ? (
    <OverviewNewSessionDialog title="新建会话" onClose={onClose}>
      <NewSessionComposer
        key={workspaceId}
        user={user}
        workspaceId={workspaceId}
        workspaces={picker.workspaces}
        activeSessions={workspaceId === target.workspaceId ? activeSessions : undefined}
        mainProject={workspaceId === target.workspaceId ? options : undefined}
        draftKey={options.draftKey}
        onWorkspaceChange={setWorkspaceId}
        onCreated={(id) => {
          if (mounted.current && selectedNode) picker.onCreated(selectedNode, id);
        }}
      />
    </OverviewNewSessionDialog>
  ) : (
    <NewSessionDetail
      user={user}
      title="新建主会话"
      centerComposer
      activeSessions={activeSessions}
      onBack={returnToMainNodeList}
      options={options}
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
  managingSessionId,
  sessionLink,
  canSend,
  composeUrl,
  notify,
  recordsSheet,
  readExecutionRecords,
  headerActions,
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
  managingSessionId?: string;
  sessionLink: (id: string) => string;
  canSend: boolean;
  composeUrl: string;
  notify: (message: string) => void;
  recordsSheet?: { open: boolean; onClose: () => void };
  readExecutionRecords: boolean;
  headerActions?: ReactNode;
  onOpenExecution: (execution: ExecutionSelection) => void;
  onOpenOverview: () => void;
  onMessageSent: () => void;
}) {
  const online = !!workspace?.online;
  const [mergeOpen, setMergeOpen] = useState(false);
  const [recordsRefresh, setRecordsRefresh] = useState(0);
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
        headerActions={(headerActions || managingSessionId) && (
          <>
            {headerActions}
            {managingSessionId && (
              <a className="main-node-merged-link" href={sessionLink(managingSessionId)}
                onClick={(event) => follow(event, sessionLink(managingSessionId))}>
                已交接 · 打开负责会话
              </a>
            )}
          </>
        )}
        menuActions={page && readExecutionRecords && canSend && !page.session.archived && !managingSessionId
          ? (close) => (
            <button type="button" aria-haspopup="dialog" onClick={() => {
              close();
              setMergeOpen(true);
            }}>
              <GitMerge size={16} aria-hidden="true" />
              接手主会话
            </button>
          ) : undefined}
      />
      {page && (
        <MainNodeExecutionRecords
          revision={target.revision}
          sessionId={sessionId}
          online={online}
          enabled={readExecutionRecords}
          refreshVersion={recordsRefresh}
          executionCount={executionCount}
          sheet={recordsSheet}
          onOpen={onOpenExecution}
        />
      )}
      {page && readExecutionRecords && mergeOpen && (
        <MainNodeMergeDialog
          revision={target.revision}
          recipient={page.session}
          workspaceName={workspace?.name ?? target.workspaceId}
          onClose={() => setMergeOpen(false)}
          onCommitted={() => {
            setRecordsRefresh((value) => value + 1);
            refresh();
            onMessageSent();
          }}
          sourceLink={sessionLink}
          onOpenSource={(id) => navigateMainNode(sessionLink(id))}
        />
      )}
    </>
  );
}
