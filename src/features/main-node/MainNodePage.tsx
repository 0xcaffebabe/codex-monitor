import { ArrowLeft, Plus, Settings2 } from 'lucide-react';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import type { AttentionSession } from '../../attention-types';
import type { MainNodeSettings, MainNodeTarget } from '../../control-types';
import { Brand } from '../../shared/ui/Brand';
import type { User } from '../../types';
import { mainNodePath, navigateMainNode } from '../../workspace-scope';
import { NewSessionComposer } from '../control/NewSessionComposer';
import { Detail } from '../session/SessionDetail';
import { useSessionDetail } from '../session/useSessionDetail';
import { Settings } from '../settings/Settings';
import { MainNodeExecutionRecords } from './MainNodeExecutionRecords';
import { MainNodeSessionList } from './MainNodeSessionList';
import { MainNodeShortcuts } from './MainNodeShortcuts';
import { useMainNode, useMainNodeProject, useMainNodeSelection } from './useMainNode';
import { useMainNodeSessionList } from './useMainNodeSessionList';

function follow(event: MouseEvent<HTMLAnchorElement>, url: string) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  event.preventDefault();
  navigateMainNode(url);
}

export default function MainNodePage({ user, onLogout }: { user: User; onLogout: () => void }) {
  const { settings, error, applySettings, refresh } = useMainNode();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const admin = user.role === 'admin';
  const toast = notice && (
    <div className="toast" role="status" onClick={() => setNotice('')}>
      {notice}
    </div>
  );
  return (
    <>
      <main className="main-node">
        <header className="main-node-header">
          <a className="main-node-brand" href="/" aria-label="返回监控首页">
            <Brand />
          </a>
          <nav aria-label="任务台导航">
            {admin && (
              <button type="button" className="secondary" onClick={() => setSettingsOpen(true)}>
                <Settings2 size={15} /> 系统设置
              </button>
            )}
            <button type="button" className="secondary" onClick={onLogout}>
              退出登录
            </button>
          </nav>
        </header>
        <div className="main-node-body">
          <div className="main-node-title">
            <h1>Main Node 任务台</h1>
            <MainNodeShortcuts user={user} workspaceId={settings?.target?.workspaceId ?? ''} />
          </div>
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
          {settings?.target && (
            <MainNodeWorkspace
              key={settings.target.revision}
              target={settings.target}
              workspace={settings.workspace}
              user={user}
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
  user,
  settingsAvailable,
  notify,
}: {
  target: MainNodeTarget;
  workspace: MainNodeSettings['workspace'];
  user: User;
  settingsAvailable: boolean;
  notify: (message: string) => void;
}) {
  const { search, selected, creating, invalid, link } = useMainNodeSelection(target);
  const online = !!workspace?.online;
  const admin = user.role === 'admin';
  const project = useMainNodeProject(target, online, admin);
  const canSend = admin && settingsAvailable && online && !!project?.available;
  const list = useMainNodeSessionList(target.projectPath, workspace, creating && admin);
  const composeUrl = `/api/main-node/${target.revision}/sessions`;
  const showPane = !!selected || (creating && admin);
  const createLink = link(undefined, true);
  return (
    <>
      <div className="main-node-target" role="group" aria-label="Main Node 工作空间和项目">
        <div className="main-node-target-name">
          <strong>
            {workspace?.name ?? target.workspaceId} / {target.projectName}
          </strong>
          <code title={target.projectPath}>{target.projectPath}</code>
        </div>
        <span className="main-node-connection" data-online={online}>
          {workspace ? (online ? '在线' : '离线') : '工作空间已移除'}
        </span>
        {admin && !creating && (
          <a
            className="main-node-new"
            href={createLink}
            onClick={(event) => follow(event, createLink)}
          >
            <Plus size={16} aria-hidden="true" /> 新建主会话
          </a>
        )}
      </div>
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
            user={user}
            sessionId={selected}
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
  user,
  sessionId,
  canSend,
  composeUrl,
  notify,
  onMessageSent,
}: {
  target: MainNodeTarget;
  workspace: MainNodeSettings['workspace'];
  user: User;
  sessionId: string;
  canSend: boolean;
  composeUrl: string;
  notify: (message: string) => void;
  onMessageSent: () => void;
}) {
  const online = !!workspace?.online;
  const detail = useSessionDetail(sessionId, target.workspaceId, { poll: true, enabled: online });
  const { page } = detail;
  const matches = page?.session.cwd === target.projectPath && !page.session.parentId;
  const refresh = () => {
    if (online) void detail.loadDetail(sessionId);
  };
  return (
    <section className="main-node-reader" aria-label="主会话详情">
      <div className="main-node-pane-header main-node-mobile-back">
        <a href={mainNodePath} onClick={(event) => follow(event, mainNodePath)}>
          <ArrowLeft size={18} aria-hidden="true" /> 返回主会话列表
        </a>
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
          />
        </div>
      )}
    </section>
  );
}
