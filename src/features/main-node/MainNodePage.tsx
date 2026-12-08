import { ArrowLeft, List, Plus } from 'lucide-react';
import { useEffect, useId, useRef, useState, type MouseEvent } from 'react';
import type { AttentionSession } from '../../attention-types';
import type { MainNodeSettings, MainNodeTarget } from '../../control-types';
import { Brand } from '../../shared/ui/Brand';
import { Popover } from '../../shared/ui/Popover';
import { useMediaQuery } from '../../shared/useMediaQuery';
import type { User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import { mainNodePath, navigateMainNode } from '../../workspace-scope';
import { NewSessionComposer } from '../control/NewSessionComposer';
import { Detail } from '../session/SessionDetail';
import { useSessionDetail } from '../session/useSessionDetail';
import { Settings } from '../settings/Settings';
import type { WorkspaceAction } from '../workspace/WorkspaceActions';
import { useWorkspaces } from '../workspaces/useWorkspaces';
import { ExecutionCount, type ExecutionCountProps } from './ExecutionCount';
import { MainNodeExecutionRecords } from './MainNodeExecutionRecords';
import { MainNodeSessionList } from './MainNodeSessionList';
import { MainNodeShortcuts } from './MainNodeShortcuts';
import { useMainNode, useMainNodeProject, useMainNodeSelection } from './useMainNode';
import { useMainNodeExecutionCounts } from './useMainNodeExecutionCounts';
import { useMainNodeSessionList } from './useMainNodeSessionList';

function follow(event: MouseEvent<HTMLAnchorElement>, url: string) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  event.preventDefault();
  navigateMainNode(url);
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
  const createLink = selection.link(undefined, true);
  const targetLabel = target && `${workspace?.name ?? target.workspaceId} / ${target.projectName}`;
  const toast = notice && (
    <div className="toast" role="status" onClick={() => setNotice('')}>
      {notice}
    </div>
  );
  return (
    <>
      <main className="main-node">
        <div className="main-node-body" data-detail={showPane}>
          <header className="main-node-header">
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
              settingsAvailable={!error}
              notify={setNotice}
            />
          )}
        </div>
      </main>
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
  settingsAvailable,
  notify,
}: {
  target: MainNodeTarget;
  workspace: MainNodeSettings['workspace'];
  workspaces: ManagedWorkspace[];
  user: User;
  selection: ReturnType<typeof useMainNodeSelection>;
  showPane: boolean;
  settingsAvailable: boolean;
  notify: (message: string) => void;
}) {
  const { search, selected, creating, invalid, link } = selection;
  const online = !!workspace?.online;
  const admin = user.role === 'admin';
  const project = useMainNodeProject(target, online, admin);
  const canSend = admin && settingsAvailable && online && !!project?.available;
  const list = useMainNodeSessionList(target.projectPath, workspace, creating && admin);
  const executions = useMainNodeExecutionCounts(target.revision, online, [
    ...(selected ? [selected] : []),
    ...list.rows.map(({ session }) => session.id),
  ]);
  const composeUrl = `/api/main-node/${target.revision}/sessions`;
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
      <div className="main-node-content" data-detail={showPane}>
        <MainNodeSessionList
          list={list}
          executions={executions}
          online={online}
          selected={selected}
          link={link}
          onFollow={follow}
        />
        {creating && admin && (
          <MainNodeDraft
            key={search}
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
            workspaces={workspaces}
            user={user}
            sessionId={selected}
            executionCount={{ count: executions.counts[selected], state: executions.state }}
            canSend={canSend}
            composeUrl={composeUrl}
            notify={notify}
            onMessageSent={() => void list.loadList(false, true)}
          />
        )}
      </div>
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
    <section className="main-node-compose" aria-label="新建主会话">
      <div className="main-node-pane-header">
        <a
          href={mainNodePath}
          onClick={(event) => follow(event, mainNodePath)}
          aria-label="返回主会话列表"
        >
          <ArrowLeft size={18} />
        </a>
        <h2>新建主会话</h2>
      </div>
      <NewSessionComposer
        user={user}
        workspaceId={target.workspaceId}
        workspace={workspace}
        fixedProject={{ id: target.projectId, path: target.projectPath }}
        activeSessions={activeSessions}
        draftKey={`codex-monitor.main-node-draft.${user.id}.${target.projectId}`}
        url={composeUrl}
        enabled={canSend}
        onCreated={(threadId) => {
          if (!mounted.current) return;
          onCreated();
          navigateMainNode(link(threadId));
        }}
      />
    </section>
  );
}

function MainNodeDetail({
  target,
  workspace,
  workspaces,
  user,
  sessionId,
  executionCount,
  canSend,
  composeUrl,
  notify,
  onMessageSent,
}: {
  target: MainNodeTarget;
  workspace: MainNodeSettings['workspace'];
  workspaces: ManagedWorkspace[];
  user: User;
  sessionId: string;
  executionCount: ExecutionCountProps;
  canSend: boolean;
  composeUrl: string;
  notify: (message: string) => void;
  onMessageSent: () => void;
}) {
  const online = !!workspace?.online;
  const countId = useId();
  const detail = useSessionDetail(sessionId, target.workspaceId, { poll: true, enabled: online });
  const { page } = detail;
  const matches = page?.session.cwd === target.projectPath && !page.session.parentId;
  const recordsInSheet = useMediaQuery('(max-width: 1100px)');
  const [recordsOpen, setRecordsOpen] = useState(false);
  useEffect(() => {
    if (!recordsInSheet) setRecordsOpen(false);
  }, [recordsInSheet]);
  const refresh = () => {
    if (online) void detail.loadDetail(sessionId);
  };
  return (
    <section className="main-node-reader" aria-label="主会话详情">
      <div className="main-node-reader-toolbar">
        <a href={mainNodePath} onClick={(event) => follow(event, mainNodePath)}>
          <ArrowLeft size={18} aria-hidden="true" /> 返回主会话列表
        </a>
        {recordsInSheet && matches && (
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={recordsOpen}
            aria-describedby={countId}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              setRecordsOpen(true);
            }}
          >
            <List size={16} aria-hidden="true" /> 执行记录
            <ExecutionCount {...executionCount} descriptionId={countId} />
          </button>
        )}
      </div>
      {!matches && (
        <p className="main-node-table-note" role="status">
          {page
            ? '此会话不属于当前 Main Node 项目。'
            : !online
              ? '等待节点连接以读取此会话。'
              : detail.detailError || '正在读取会话…'}
        </p>
      )}
      {matches && (
        <div className="main-node-reader-content">
          <Detail
            user={user}
            page={page}
            workspaceId={target.workspaceId}
            workspaceName={workspace?.name ?? target.workspaceId}
            connected={online}
            offline={!online}
            canSend={canSend}
            messageUrl={`${composeUrl}/${sessionId}/messages`}
            loading={detail.detailBusy}
            syncing={detail.detailSyncing}
            error={online ? detail.detailError : ''}
            outlineData={detail.outlineData}
            outlineError={online ? detail.outlineError : ''}
            onOutlineEntry={detail.loadOutlineEntry}
            onRetry={refresh}
            onOlder={() =>
              online
                ? detail.loadDetail(sessionId, true, page.before ?? undefined)
                : Promise.resolve()
            }
            onMessageSent={() => {
              refresh();
              onMessageSent();
            }}
            notify={notify}
          />
          <MainNodeExecutionRecords
            revision={target.revision}
            sessionId={sessionId}
            online={online}
            user={user}
            workspaces={workspaces}
            executionCount={executionCount}
            sheet={
              recordsInSheet
                ? { open: recordsOpen, onClose: () => setRecordsOpen(false) }
                : undefined
            }
          />
        </div>
      )}
    </section>
  );
}
