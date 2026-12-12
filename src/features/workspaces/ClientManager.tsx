import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Activity, Check, Copy, Monitor, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { useWorkspaceLatency } from './useWorkspaceLatency';
import type { WorkspacesModel } from './useWorkspaces';
import {
  clientUpdateInProgress,
  HOST_RESOURCE_STALE_MS,
  WORKSPACE_PING_TIMEOUT_MS,
  type ClientUpdateStatus,
  type ManagedWorkspace,
} from '../../workspaces';
import { relative } from '../../shared/format';
import { ResourceMetrics } from './ResourceMetrics';
import { ProcessCleanup } from '../processes/ProcessCleanup';

const buildTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function BuildTime({ commitAt }: { commitAt?: number | null }) {
  if (commitAt == null) return '未知';
  return <time dateTime={new Date(commitAt).toISOString()}>{buildTime.format(commitAt)}</time>;
}

function formatUptime(seconds: number) {
  if (seconds < 60) return '不足 1 分钟';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  return `${days ? `${days} 天 ` : ''}${days || hours ? `${hours} 小时 ` : ''}${minutes} 分钟`;
}

const updateLabels: Record<ClientUpdateStatus['phase'], string> = {
  requested: '等待客户端响应',
  pulling: '正在拉取更新',
  installing: '正在安装依赖',
  building: '正在构建',
  restarting: '正在重启，等待客户端重新连接',
  succeeded: '更新完成',
  failed: '更新失败',
};

function UpdateConfirmation({
  title,
  message,
  confirmLabel,
  disabled,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  disabled: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const messageId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="update-confirm-dialog"
      aria-labelledby={titleId}
      aria-describedby={messageId}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div className="update-confirm-content">
        <h2 id={titleId}>{title}</h2>
        <p className="help" id={messageId}>
          {message}
        </p>
        <div className="update-confirm-actions">
          <button className="secondary" type="button" onClick={onCancel}>
            取消
          </button>
          <button className="primary" type="button" disabled={disabled} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}

type Latency = ReturnType<typeof useWorkspaceLatency>;

function latencyText(reading: Latency['browser']) {
  const value = reading?.value;
  if (typeof value !== 'number') return value ?? '未测';
  const late = reading?.sample && value >= WORKSPACE_PING_TIMEOUT_MS;
  return value < 1 ? '<1 ms' : `${Math.round(value)} ms${late ? '（迟到）' : ''}`;
}

function ProbeDetails({ reading }: { reading: Latency['browser'] }) {
  const sample = reading?.sample;
  const stats = sample?.reporting;
  if (!sample || (sample.state === 'pong' && (sample.elapsedMs ?? 0) < 1000 &&
    (sample.resourceAgeMs ?? 0) < HOST_RESOURCE_STALE_MS && !stats?.sendSkips &&
    (stats?.timerDelayMs ?? 0) < 1000)) return null;
  return (
    <p className="help client-details">
      <span>服务端写入：{sample.writeMs == null ? '尚未确认' : `${Math.round(sample.writeMs)} ms`}</span>
      {!!sample.bufferedBytes && <span>发送前缓冲：{Math.ceil(sample.bufferedBytes / 1024)} KiB</span>}
      <span>测量时距上次资源上报：{sample.resourceAgeMs == null ? '未收到' : `${Math.floor(sample.resourceAgeMs / 1000)} 秒`}</span>
      {stats ? (
        <span>客户端上次上报：定时器迟到 {stats.timerDelayMs} ms，发送忙跳过 {stats.sendSkips} 次，采样缓冲峰值 {Math.ceil(stats.peakBufferedBytes / 1024)} KiB</span>
      ) : <span>暂无客户端调度与发送数据</span>}
    </p>
  );
}

function ClientRow({ workspace, model, runningCount, latency }: {
  workspace: ManagedWorkspace;
  model: WorkspacesModel;
  runningCount: number | null;
  latency: Latency;
}) {
  const reading = latency.reading(workspace);
  const [name, setName] = useState(workspace.name);
  const [confirming, setConfirming] = useState<'rotate' | 'remove' | 'update' | ''>('');
  const [cleaning, setCleaning] = useState(false);
  const update = workspace.clientUpdate;
  const updating = clientUpdateInProgress(update);
  const canUpdate = model.updatableClientIds.has(workspace.id) && !model.pending;
  const updateTitle = updating
    ? updateLabels[update!.phase]
    : !workspace.online
      ? '客户端离线'
      : !workspace.clientUpdateSupported
        ? '此客户端暂不支持在线更新'
        : '更新并重启';
  const copy = model.connectionCopy?.id === workspace.id ? model.connectionCopy : null;
  const resources = workspace.resources;
  const uptimeSeconds =
    workspace.platform === 'win32' &&
    workspace.online &&
    !model.error &&
    resources &&
    resources.ageMs < HOST_RESOURCE_STALE_MS
      ? resources.uptimeSeconds
      : undefined;
  return (
    <article className="client-row">
      <div className="client-heading">
        <Monitor size={20} />
        <strong>{workspace.name}</strong>
        {workspace.id !== 'local' && (
          <span className="client-update-action" title={updateTitle}>
            <button
              type="button"
              className="client-update"
              aria-label="更新并重启"
              aria-haspopup="dialog"
              disabled={!canUpdate}
              onClick={() => setConfirming('update')}
            >
              <RefreshCw size={14} aria-hidden="true" />
              更新
            </button>
          </span>
        )}
        <span className={`client-status ${workspace.online ? 'client-online' : 'muted'}`}>
          {workspace.online ? '在线' : '离线'}
        </span>
      </div>
      <p className="help client-details">
        <span>
          {workspace.hostname || '等待 client 首次连接'}
          {workspace.platform && ` · ${workspace.platform}`}
        </span>
        <span>
          客户端版本 <BuildTime commitAt={workspace.buildCommitAt} />
        </span>
        {uptimeSeconds !== undefined && <span>开机时长 {formatUptime(uptimeSeconds)}</span>}
        {!workspace.online && workspace.lastSeen && (
          <span>最后连接 {relative(workspace.lastSeen)}</span>
        )}
      </p>
      <div className="client-metrics">
        <ResourceMetrics workspace={workspace} unavailable={!!model.error} runningCount={runningCount} />
        <button
          type="button"
          className="host-resource-metric client-latency"
          title="服务端与客户端之间的 WebSocket 往返耗时"
          disabled={!workspace.online || !workspace.connectionId || reading?.busy}
          onClick={() => void latency.run(workspace)}
        >
          <Activity size={14} aria-hidden="true" />
          <span className="host-resource-label">服务端 ↔ 客户端</span>
          <strong aria-live="polite">{workspace.online ? latencyText(reading) : '离线'}</strong>
          {workspace.online && workspace.connectionId && !reading?.busy && (
            <span className="latency-action">{reading === undefined ? '测量' : '重测'}</span>
          )}
        </button>
      </div>
      {workspace.online && <ProbeDetails reading={reading} />}
      <code className="client-id">{workspace.id}</code>
      <div className="client-actions">
        <input
          aria-label={`${workspace.name}的新名称`}
          value={name}
          maxLength={80}
          onChange={(event) => setName(event.target.value)}
        />
        <button
          disabled={!!model.pending || !name.trim() || name.trim() === workspace.name}
          onClick={() => void model.rename(workspace.id, name.trim())}
        >
          保存名称
        </button>
        {workspace.workspaceProcessCleanup && (
          <button type="button" aria-haspopup="dialog" onClick={() => setCleaning(true)}>
            <Trash2 size={15} aria-hidden="true" />
            清理残留进程
          </button>
        )}
        {workspace.id !== 'local' && (
          <>
            <button
              type="button"
              className="client-copy"
              disabled={!!model.pending}
              onClick={() => void model.copyWorkspaceCommand(workspace.id)}
            >
              {copy?.status === 'copied' ? <Check size={15} /> : <Copy size={15} />}
              <span aria-live="polite">
                {copy?.status === 'copied'
                  ? '已复制'
                  : copy?.status === 'copying'
                    ? '复制中…'
                    : '复制连接命令'}
              </span>
            </button>
            <button disabled={!!model.pending} onClick={() => setConfirming('rotate')}>
              轮换密钥
            </button>
            <button
              className="text-danger"
              disabled={!!model.pending}
              onClick={() => setConfirming('remove')}
            >
              移除
            </button>
          </>
        )}
      </div>
      {cleaning && (
        <ProcessCleanup workspaceId={workspace.id} workspaceName={workspace.name} onClose={() => setCleaning(false)} />
      )}
      {copy?.status === 'error' && (
        <p className="alert error" role="alert">
          {copy.message}
        </p>
      )}
      {update && (
        <p className={update.phase === 'failed' ? 'alert error' : 'help'} role="status">
          {update.message || updateLabels[update.phase]}
        </p>
      )}
      {confirming === 'update' ? (
        <UpdateConfirmation
          title="更新客户端"
          message={`客户端「${workspace.name}」的部署代码将重置到 Git 上游。本地已跟踪文件的改动和仅在本地的提交会被丢弃，客户端重启时将短暂离线。`}
          confirmLabel="确认更新"
          disabled={!canUpdate}
          onConfirm={() => {
            setConfirming('');
            void model.updateClient(workspace.id);
          }}
          onCancel={() => setConfirming('')}
        />
      ) : confirming && (
        <div className="client-confirm">
          <span>
            {confirming === 'rotate'
              ? '轮换后当前连接立即断开，需要更新 client 本地密钥。'
              : '移除后此 client 将无法连接，client 本机数据保留。'}
          </span>
          <button
            disabled={!!model.pending}
            onClick={() => {
              void (confirming === 'rotate'
                ? model.rotate(workspace.id)
                : model.remove(workspace.id));
              setConfirming('');
            }}
          >
            确认{confirming === 'rotate' ? '轮换' : '移除'}
          </button>
          <button onClick={() => setConfirming('')}>取消</button>
        </div>
      )}
    </article>
  );
}

export function ClientManager({ model, runningCounts }: {
  model: WorkspacesModel;
  runningCounts: ReadonlyMap<string, number>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const latency = useWorkspaceLatency(model.workspaces);
  const [confirmingServerUpdate, setConfirmingServerUpdate] = useState(false);
  const [confirmingClientUpdates, setConfirmingClientUpdates] = useState(false);
  const serverUpdate = model.serverUpdate;
  const updatingServer = clientUpdateInProgress(serverUpdate);
  const canUpdateServer = model.serverUpdateSupported && !updatingServer && !model.pending;
  const canUpdateClients = model.updatableClientIds.size > 0 && !model.pending;
  const batch = model.clientUpdateBatch;
  let batchMessage = model.dispatchingClientUpdates ? '正在发起客户端更新请求…' : '';
  if (batch) {
    const failed = batch.failures.length;
    batchMessage = batch.accepted || failed
      ? `本次已发起 ${batch.accepted} 个客户端更新请求${failed ? `，${failed} 个请求失败` : ''}。`
      : '当前没有符合条件的客户端。';
  }
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="settings-modal client-manager"
      aria-labelledby="client-manager-title"
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        model.close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) model.close();
      }}
    >
      <header>
        <Monitor size={24} />
        <div>
          <h2 id="client-manager-title">管理工作空间</h2>
          <p className="server-version">
            <span>
              服务端版本 <BuildTime commitAt={model.serverBuildCommitAt} />
            </span>
            {model.serverUpdateSupported && (
              <button
                type="button"
                className="client-update"
                aria-label="更新并重启服务端"
                aria-haspopup="dialog"
                disabled={!canUpdateServer}
                onClick={() => setConfirmingServerUpdate(true)}
              >
                <RefreshCw size={14} aria-hidden="true" />
                更新
              </button>
            )}
          </p>
          <p>一个 client 对应一个工作空间</p>
        </div>
        <button
          autoFocus
          className="icon-button"
          aria-label="关闭工作空间管理"
          onClick={model.close}
        >
          <X size={20} />
        </button>
      </header>
      <div className="settings-body">
        {serverUpdate && (
          <p className={serverUpdate.phase === 'failed' ? 'alert error' : 'help'} role="status">
            {serverUpdate.message ||
              `服务端${serverUpdate.phase === 'requested' ? '等待开始更新' : updateLabels[serverUpdate.phase]}`}
          </p>
        )}
        {confirmingServerUpdate && (
          <UpdateConfirmation
            title="更新服务端"
            message="服务端重启时，网页和客户端连接会短暂中断。"
            confirmLabel="确认更新服务端"
            disabled={!canUpdateServer}
            onConfirm={() => {
              setConfirmingServerUpdate(false);
              void model.updateServer();
            }}
            onCancel={() => setConfirmingServerUpdate(false)}
          />
        )}
        {model.error && (
          <div className="alert error" role="alert">
            {model.error}
          </div>
        )}
        <form
          className="client-create"
          onSubmit={(event) => {
            event.preventDefault();
            void model.create();
          }}
        >
          <label htmlFor="new-workspace">添加工作空间</label>
          <div>
            <input
              id="new-workspace"
              placeholder="例如：办公室电脑"
              value={model.name}
              maxLength={80}
              onChange={(event) => model.setName(event.target.value)}
              required
            />
            <button className="primary" disabled={!!model.pending || !model.name.trim()}>
              <Plus size={16} />
              添加
            </button>
          </div>
        </form>
        <div className="client-batch-actions">
          <div className="client-latency-controls">
            <button type="button" className="secondary" disabled={latency.measuring} onClick={latency.runAll}>
              <Activity size={16} aria-hidden="true" />
              {latency.measuring ? '测量中' : latency.browser === undefined ? '测量延迟' : '全部重测'}
            </button>
            <span title="当前浏览器访问服务端健康接口的 HTTP 往返耗时">
              浏览器 ↔ 服务端 <strong aria-live="polite">{latencyText(latency.browser)}</strong>
            </span>
          </div>
          <button
            type="button"
            className="secondary"
            aria-haspopup="dialog"
            disabled={!canUpdateClients}
            onClick={() => setConfirmingClientUpdates(true)}
          >
            <RefreshCw size={16} aria-hidden="true" />
            一键更新客户端
          </button>
        </div>
        {batchMessage && <p className="help" role="status">{batchMessage}</p>}
        {!!batch?.failures.length && (
          <div className="alert error client-batch-failures" role="alert">
            <ul>
              {batch.failures.map(({ id, name, message }) => (
                <li key={id}>
                  <strong>{name}</strong>（<code>{id}</code>） {message}
                </li>
              ))}
            </ul>
          </div>
        )}
        {confirmingClientUpdates && (
          <UpdateConfirmation
            title="批量更新客户端"
            message="将更新确认时在线、支持独立更新且未在更新的客户端。各客户端的部署目录将硬重置到 Git 上游。本地已跟踪文件的改动和仅在本地的提交会被丢弃，客户端重启时将短暂离线。"
            confirmLabel="确认批量更新"
            disabled={!canUpdateClients}
            onConfirm={() => {
              setConfirmingClientUpdates(false);
              void model.updateClients();
            }}
            onCancel={() => setConfirmingClientUpdates(false)}
          />
        )}
        {model.connectionCommand && (
          <section className="client-config" aria-label="Client 连接命令">
            <h3>client 启动命令</h3>
            <p className="help">
              复制下方命令，在 client 机器的项目目录中运行。固定 AES 密钥只在此显示，请妥善保存。
            </p>
            <textarea
              readOnly
              aria-label="Client 启动命令"
              value={model.connectionCommand}
              rows={5}
              spellCheck={false}
            />
            <button disabled={!!model.pending} onClick={() => void model.copy()}>
              <Copy size={15} />
              {model.copied ? '已复制' : '复制 client 启动命令'}
            </button>
            <p className="help">
              在 client 机器启动应用后，此工作空间将显示在线。关闭此窗口后不再显示密钥。
            </p>
          </section>
        )}
        {model.workspaces.map((workspace) => (
          <ClientRow
            key={workspace.id}
            workspace={workspace}
            model={model}
            latency={latency}
            runningCount={runningCounts.get(workspace.id) ?? null}
          />
        ))}
      </div>
    </dialog>
  );
}
