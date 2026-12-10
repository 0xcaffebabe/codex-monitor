import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DesktopBridge, type DesktopControl, type NativeCreationSettings } from './desktop.js';
import type { Project, TurnDispatch } from '../src/control-types.js';
import { ControlError } from './control-error.js';
import { createKeyedExecutor } from './keyed-executor.js';
import { logger } from './logger.js';
import {
  NativeRpc,
  requestOwnedThread,
  interruptOwnedThread,
  compactOwnedThread,
} from './native.js';
import type { SessionMessageSettings, SessionReconnect } from '../src/types.js';
import { sessionPermissionModes, type SessionPermissionMode } from '../src/approval-types.js';
import { NativeApprovals } from './native-approvals.js';
import { generateSessionTitle, setSessionTitle } from './session-title.js';
import { NativeMcpOrigin } from './native-mcp-origin.js';
import { hasPortableNetworkRequirements, projectPathKey } from './main-node-permissions.js';
import {
  inheritedPermissionLocation,
  inheritedThreadSettings,
  verifyInheritedThread,
} from './native-permissions.js';

type Activity = { turnId: string; running: boolean; compacting: boolean };
type LiveTurn = Pick<Activity, 'turnId' | 'running'> & {
  observed?: true;
  compactions?: Map<string, 'started' | 'completed'>;
};
type Options = {
  codexHome: string;
  activity: (id: string) => Activity | undefined;
  onCreated?: (id: string) => void;
  onReconnect?: (threadId: string, reconnect: SessionReconnect | null) => void;
  projectPath?: string;
  permissionDb?: DatabaseSync;
  workspaceId?: string;
  sessionCwd?: (id: string) => Promise<string | undefined>;
};
type ExplicitPermissionMode = Exclude<SessionPermissionMode, 'inherit'>;
type NativeControl = Pick<NativeRpc, 'request' | 'models' | 'get' | 'set' | 'clear' | 'close'> & {
  dispose?: () => Promise<void>;
};

function noOwner(error: unknown) {
  return (
    error instanceof ControlError &&
    !error.uncertain &&
    (error.code === 'no_owner' || error.code === 'owner_unavailable')
  );
}

function threadPermissionSettings(mode: ExplicitPermissionMode) {
  const fullAccess = mode === 'danger-full-access';
  return {
    sandbox: mode === 'workspace-write-network' ? 'workspace-write' : mode,
    approvalPolicy: fullAccess ? 'never' : 'on-request',
    approvalsReviewer: 'user',
    ...(fullAccess ? {} : {
      config: { 'sandbox_workspace_write.network_access': mode === 'workspace-write-network' },
    }),
  };
}

/** Share the CLI app-server and approval callbacks across Windows and macOS,
 * while routing desktop-owned threads to their existing owner. */
export class NativeDesktopControl implements DesktopControl {
  readonly contextRequired = false;
  readonly creationPermissions = true;
  readonly inheritedCreationPermissions = true;
  private origins: NativeMcpOrigin;
  readonly messagePermissions = true;
  readonly desktopChannel = true;
  readonly approvals = new NativeApprovals();
  private fileChanges = new Map<string, unknown>();
  private native: NativeControl;
  private desktop: Pick<DesktopControl, 'projects' | 'state' | 'send' | 'create' | 'markRead' | 'close'>;
  private runtimes = new Map<string, NativeControl>();
  private pendingRuntimes = new Set<NativeControl>();
  private turns = new Map<string, LiveTurn>();
  private manualCompactions = new Map<string, string | null>();
  private closed = false;
  private inLane = createKeyedExecutor();
  private titleJobs = new Map<string, AbortController>();

  constructor(
    private options: Options,
    private dependencies: {
      native?: NativeControl;
      owner?: typeof requestOwnedThread;
      compactOwner?: typeof compactOwnedThread;
      launch?: ConstructorParameters<typeof NativeRpc>[1];
      generateTitle?: typeof generateSessionTitle;
      desktop?: NativeDesktopControl['desktop'];
    } = {},
  ) {
    this.options.permissionDb?.exec(`CREATE TABLE IF NOT EXISTS monitor_session_permissions (
      thread_id TEXT PRIMARY KEY, mode TEXT NOT NULL, effective_json TEXT
    )`);
    if (options.permissionDb && !options.permissionDb.prepare(
      "SELECT 1 FROM pragma_table_info('monitor_session_permissions') WHERE name='effective_json'",
    ).get()) options.permissionDb.exec('ALTER TABLE monitor_session_permissions ADD COLUMN effective_json TEXT');
    this.origins = new NativeMcpOrigin(options.workspaceId);
    this.native = dependencies.native ?? new NativeRpc(options.codexHome);
    this.desktop =
      dependencies.desktop ??
      new DesktopBridge({ codexHome: options.codexHome, activity: options.activity });
  }

  private savedPermission(threadId: string) {
    const row = this.options.permissionDb
      ?.prepare('SELECT mode, effective_json FROM monitor_session_permissions WHERE thread_id=?')
      .get(threadId);
    if (!row || row.effective_json != null) return undefined;
    const mode = sessionPermissionModes.find(
      (candidate) => candidate !== 'inherit' && candidate === row.mode,
    );
    if (!mode || mode === 'inherit')
      throw new ControlError('无法读取已保存的会话权限，请检查后重试。', false, 409);
    return mode;
  }

  private savePermission(threadId: string, mode: ExplicitPermissionMode) {
    this.options.permissionDb?.prepare(`INSERT INTO monitor_session_permissions (thread_id, mode)
      VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET mode=excluded.mode, effective_json=NULL`).run(threadId, mode);
  }

  private async resume(runtime: NativeControl, threadId: string) {
    const row = this.options.permissionDb
      ?.prepare('SELECT effective_json FROM monitor_session_permissions WHERE thread_id=?')
      .get(threadId);
    const inherited = row?.effective_json == null
      ? undefined
      : inheritedPermissionLocation.parse(JSON.parse(String(row.effective_json)));
    const mode = inherited ? undefined : this.savedPermission(threadId);
    const cwd = inherited?.cwd ?? (this.options.workspaceId
      ? await this.options.sessionCwd?.(threadId)
      : undefined);
    const prepared = await this.origins.prepare(this.native, cwd);
    const settings = inherited
      ? inheritedThreadSettings(inherited.permissions, inherited.cwd)
      : mode ? threadPermissionSettings(mode) : undefined;
    if (inherited) await this.verifyTargetNetwork(runtime);
    const result = await runtime.request('thread/resume', {
      threadId,
      excludeTurns: true,
      ...(inherited && { cwd: inherited.cwd }),
      ...settings,
      ...(prepared && { config: { ...settings?.config, ...prepared.config } }),
    });
    if (inherited) verifyInheritedThread(
      result, inherited.cwd, inherited.permissions, settings && 'permissions' in settings ? settings.permissions : undefined,
    );
    this.origins.attach(runtime, threadId, result, prepared);
  }

  mainNodeMcpOrigin: NonNullable<DesktopControl['mainNodeMcpOrigin']> = (request) => {
    const runtime = this.runtimes.get(request.threadId);
    const origin = runtime && this.origins.locate(runtime, request);
    if (!origin) return;
    const { call, cwd, bound } = origin;
    const turn = this.turns.get(request.threadId);
    if (!call || !turn?.running || turn.turnId !== request.turnId) return { cwd, bound };
    return {
      cwd,
      bound,
      call: {
        ...call,
        readNetworkRequirements: () => runtime.request('configRequirements/read', {}),
      },
    };
  };

  private async verifyTargetNetwork(runtime: NativeControl) {
    const response = await runtime.request('configRequirements/read', {}).catch(() => undefined);
    if (!hasPortableNetworkRequirements(response))
      throw new ControlError(
        '无法确认目标的网络要求与发起轮次等价。请检查目标的强制网络配置和 Codex CLI 版本。',
        false,
        409,
      );
  }

  private createRuntime() {
    if (this.closed) throw new ControlError('客户端正在停止。', false, 503);
    const identity: { id?: string } = {};
    const observedTurns = new Set<string>();
    let reconnectingTurn: string | undefined;
    const clearReconnect = (id: string) => {
      if (!reconnectingTurn) return;
      reconnectingTurn = undefined;
      this.options.onReconnect?.(id, null);
    };
    let runtime: NativeControl;
    runtime =
      this.dependencies.native && !this.dependencies.launch
        ? this.dependencies.native
        : new NativeRpc(this.options.codexHome, this.dependencies.launch, {
            request: (method, params, signal) => {
              if (!identity.id || (params as any)?.threadId !== identity.id)
                throw new ControlError('审批请求不属于此会话运行时。', false, 409);
              return this.approvals.request(
                method,
                params,
                signal,
                this.fileChanges.get(
                  `${(params as any)?.threadId}:${(params as any)?.turnId}:${(params as any)?.itemId}`,
                ),
              );
            },
            disconnected: () => {
              const owner = identity.id && this.runtimes.get(identity.id);
              if (identity.id && (!owner || owner === runtime)) clearReconnect(identity.id);
              if (identity.id)
                for (const key of this.fileChanges.keys())
                  if (key.startsWith(`${identity.id}:`)) this.fileChanges.delete(key);
              if (identity.id && this.runtimes.get(identity.id) === runtime) {
                this.runtimes.delete(identity.id);
                this.turns.delete(identity.id);
                this.manualCompactions.delete(identity.id);
              }
            },
            notification: (method, params) => {
              const id = identity.id;
              if (id && params?.threadId === id && this.runtimes.get(id) === runtime) {
                this.origins.notification(runtime, id, method, params);
                const eventTurnId: unknown = params.turnId;
                if (method === 'error' && typeof eventTurnId === 'string') {
                  const turn = this.turns.get(id);
                  if (params.willRetry === true && typeof params.error?.message === 'string' &&
                      (!turn || (turn.turnId === eventTurnId && turn.running))) {
                    reconnectingTurn = eventTurnId;
                    const details = params.error.additionalDetails;
                    this.options.onReconnect?.(id, {
                      turnId: eventTurnId,
                      message: params.error.message.slice(0, 1000),
                      details: typeof details === 'string' ? details.slice(0, 1000) : undefined,
                    });
                  } else if (params.willRetry === false && eventTurnId === reconnectingTurn) {
                    clearReconnect(id);
                  }
                }
                if (reconnectingTurn && (
                  (method === 'turn/started' && params.turn?.id !== reconnectingTurn) ||
                  (method === 'turn/completed' && params.turn?.id === reconnectingTurn) ||
                  (eventTurnId === reconnectingTurn && (
                    method === 'item/agentMessage/delta' ||
                    method === 'item/reasoning/textDelta' ||
                    method === 'item/reasoning/summaryTextDelta' ||
                    (method === 'item/started' && ['agentMessage', 'reasoning'].includes(params.item?.type))
                  ))
                )) clearReconnect(id);
              }
              if (method === 'item/started' && params.item?.type === 'fileChange') {
                this.fileChanges.set(
                  `${params.threadId}:${params.turnId}:${params.item.id}`,
                  params.item.changes,
                );
                this.approvals.updateFileChanges(
                  params.threadId,
                  params.turnId,
                  params.item.id,
                  params.item.changes,
                );
              }
              if (method === 'item/fileChange/patchUpdated') {
                this.fileChanges.set(
                  `${params.threadId}:${params.turnId}:${params.itemId}`,
                  params.changes,
                );
                this.approvals.updateFileChanges(
                  params.threadId,
                  params.turnId,
                  params.itemId,
                  params.changes,
                );
              }
              if (!id || params?.threadId !== id || this.runtimes.get(id) !== runtime) return;
              const turn = this.turns.get(id);
              if (method === 'turn/started' || method === 'turn/completed') {
                const turnId: unknown = params.turn?.id;
                if (typeof turnId !== 'string' || !turnId) return;
                if (method === 'turn/started') {
                  if (observedTurns.has(turnId)) return;
                  observedTurns.add(turnId);
                  // Keep new input queued until the standalone compaction turn ends.
                  if (this.manualCompactions.get(id) === null) this.manualCompactions.set(id, turnId);
                  else this.manualCompactions.delete(id);
                  this.turns.set(id, {
                    turnId,
                    running: true,
                    observed: true,
                    compactions: turn?.turnId === turnId ? turn.compactions : undefined,
                  });
                } else {
                  observedTurns.add(turnId);
                  this.approvals.cancelTurn(id, turnId);
                  for (const key of this.fileChanges.keys())
                    if (key.startsWith(`${id}:${turnId}:`)) this.fileChanges.delete(key);
                  if (turn && turn.turnId !== turnId) return;
                  if (this.manualCompactions.get(id) === turnId) this.manualCompactions.delete(id);
                  this.turns.set(id, { turnId, running: false, observed: true });
                  void this.releaseIdle(id, turnId).catch(() => {});
                }
              } else if (
                (method === 'item/started' || method === 'item/completed') &&
                params.item?.type === 'contextCompaction' &&
                typeof params.item.id === 'string' &&
                turn?.running &&
                params.turnId === turn.turnId
              ) {
                const items = (turn.compactions ??= new Map());
                if (method === 'item/completed') items.set(params.item.id, 'completed');
                else if (!items.has(params.item.id)) items.set(params.item.id, 'started');
              }
            },
          });
    this.pendingRuntimes.add(runtime);
    return {
      runtime,
      register: (id: string) => {
        identity.id = id;
        this.pendingRuntimes.delete(runtime);
        this.runtimes.set(id, runtime);
      },
      discard: async () => {
        this.pendingRuntimes.delete(runtime);
        await (runtime.dispose?.() ?? runtime.close());
      },
    };
  }

  async markRead(threadId: string) {
    await this.desktop.markRead?.(threadId);
  }

  async projects(_context: string): Promise<Project[]> {
    const projects: Project[] = [],
      cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.native.request('project/list', {
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      if (!Array.isArray(result?.data))
        throw new ControlError('Codex 项目列表无效，请升级桌面版后重试。', false, 502);
      for (const entry of result.data) {
        const root = this.options.projectPath
          ? entry?.roots?.find(
              (r: any) =>
                typeof r?.path === 'string' && path.resolve(r.path) === this.options.projectPath,
            )?.path
          : entry?.roots?.[0]?.path;
        if (typeof entry?.id === 'string' && typeof root === 'string' && path.isAbsolute(root))
          projects.push({
            id: entry.id,
            name: typeof entry.name === 'string' ? entry.name : path.basename(root),
            path: root,
          });
      }
      cursor = result.nextCursor ?? undefined;
      if (cursor && (typeof cursor !== 'string' || cursors.has(cursor)))
        throw new ControlError('Codex 项目列表分页异常。', false, 502);
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return projects;
  }

  models() {
    return this.native.models();
  }

  private serial<T>(id: string, action: () => Promise<T>): Promise<T> {
    return this.inLane(id, () => {
      if (this.closed) throw new ControlError('客户端正在停止。', false, 503);
      return action();
    });
  }

  private releaseIdle(id: string, turnId: string) {
    return this.serial(id, async () => {
      if (
        !this.runtimes.has(id) ||
        this.manualCompactions.has(id) ||
        this.turns.get(id)?.turnId !== turnId ||
        this.turns.get(id)?.running
      )
        return;
      // Keep an active goal's runtime alive. Completed/paused threads release
      // their writer so the desktop can resume them without a writer conflict.
      if ((await this.native.get(id))?.status === 'active') return;
      const runtime = this.runtimes.get(id)!;
      const { thread } = await runtime.request('thread/read', {
        threadId: id,
        includeTurns: false,
      });
      if (thread.status?.type === 'active' || this.closed) return;
      // unsubscribe only removes notifications in some CLI builds. Process exit
      // is the reliable writer boundary and affects only this idle thread.
      this.runtimes.delete(id);
      await (runtime.dispose?.() ?? runtime.close());
    });
  }

  private owner(
    threadId: string,
    method: string,
    params = {},
    version = 1,
    readOnly = false,
    timeoutMs?: number,
  ) {
    return (this.dependencies.owner ?? requestOwnedThread)(
      threadId,
      method,
      params,
      version,
      '会话操作',
      this.options.codexHome,
      undefined,
      readOnly,
      timeoutMs,
    );
  }

  async state(
    context: string,
    threadId: string,
    options?: { inspectOwner?: boolean },
  ): ReturnType<DesktopControl['state']> {
    const runtime = this.runtimes.get(threadId);
    if (!runtime && options?.inspectOwner) {
      // Desktop tools can see a loaded thread even when follower IPC is unavailable.
      const state = await this.desktop.state(context || threadId, threadId).catch(() => undefined);
      if (state?.status === 'active' || state?.status === 'idle')
        return { ...state, owner: 'desktop' };
    }
    let result: any;
    try {
      result = await (runtime ?? this.native).request('thread/read', {
        threadId,
        includeTurns: false,
      });
    } catch (error) {
      if (!runtime || this.runtimes.get(threadId) === runtime) throw error;
      result = await this.native.request('thread/read', { threadId, includeTurns: false });
    }
    const { thread } = result;
    if (thread?.id !== threadId) throw new ControlError('Codex 返回了错误的会话。', false, 502);
    const turn = this.turns.get(threadId);
    if (this.runtimes.has(threadId) && thread.status?.type !== 'notLoaded') {
      const active = thread.status.type === 'active';
      const activity =
        !turn || (active && turn.running && !turn.compactions)
          ? this.options.activity(threadId)
          : undefined;
      // History can retain completed items in the active turn.
      const compacting = turn?.compactions
        ? Array.from(turn.compactions.values()).includes('started')
        : !!activity?.compacting && (!turn || activity.turnId === turn.turnId);
      return {
        status: thread.status.type,
        owner: 'monitor',
        permissionMode: this.savedPermission(threadId),
        turnId: turn?.turnId ?? activity?.turnId,
        compacting: this.manualCompactions.has(threadId) || (active && compacting),
      };
    }
    if (runtime && this.runtimes.get(threadId) === runtime) {
      this.runtimes.delete(threadId);
      this.manualCompactions.delete(threadId);
      await (runtime.dispose?.() ?? runtime.close());
    }
    const persisted = this.options.activity(threadId);
    const completed =
      persisted && !persisted.running
        ? {
            status: 'notLoaded',
            turnId: persisted.turnId,
            compacting: false,
            permissionMode: this.savedPermission(threadId),
          }
        : undefined;
    if (completed && !options?.inspectOwner) return completed;
    try {
      // This read confirms a live owner without loading history or claiming its writer.
      await this.owner(
        threadId,
        'thread-follower-read-model-settings',
        {},
        1,
        true,
        completed ? 3000 : undefined,
      );
      const activity = this.options.activity(threadId);
      return {
        status: activity?.running ? 'active' : 'idle',
        owner: 'desktop',
        turnId: activity?.turnId,
        compacting: !!activity?.compacting,
      };
    } catch (error) {
      if (completed) return completed;
      if (!noOwner(error)) throw error;
      return {
        status: 'notLoaded',
        turnId: turn?.turnId ?? persisted?.turnId,
        compacting: false,
        canAttemptResume: true,
        permissionMode: this.savedPermission(threadId),
      };
    }
  }

  send(context: string, threadId: string, prompt: string, settings: SessionMessageSettings = {}) {
    return this.serial(threadId, () => this.sendNow(context, threadId, prompt, settings));
  }

  private async sendDesktop(
    context: string,
    threadId: string,
    prompt: string,
    settings: SessionMessageSettings,
  ) {
    const runtime = this.runtimes.get(threadId);
    if (runtime) {
      const { thread } = await runtime.request('thread/read', {
        threadId,
        includeTurns: false,
      });
      if (
        thread.status?.type === 'active' ||
        (await this.native.get(threadId))?.status === 'active'
      )
        throw new ControlError(
          '桌面通道消息已排队，等待当前执行或目标结束后交接桌面。',
          false,
          409,
          'desktop_busy',
        );
      // The desktop must acquire the same writer after this idle CLI process exits.
      this.runtimes.delete(threadId);
      await (runtime.dispose?.() ?? runtime.close());
      this.turns.delete(threadId);
    }
    if (this.closed) throw new ControlError('客户端正在停止，消息未发送。', false, 503);
    return this.desktop.send(context || threadId, threadId, prompt, {
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.thinking ? { thinking: settings.thinking } : {}),
    });
  }

  private async sendNow(
    context: string,
    threadId: string,
    prompt: string,
    settings: SessionMessageSettings,
  ): Promise<TurnDispatch> {
    const permissionMode = settings.permissionMode === 'inherit' ? undefined : settings.permissionMode;
    if (permissionMode && settings.channel === 'desktop')
      throw new ControlError('桌面通道沿用 Codex 桌面端的权限设置。', false, 400);
    if (settings.channel === 'desktop')
      return this.sendDesktop(context, threadId, prompt, settings);
    // Desktop owner IPC retains this input for rendering before CLI defaults apply.
    const input = [{ type: 'text', text: prompt, text_elements: [] }];
    const request = {
      threadId,
      input,
      clientUserMessageId: randomUUID(),
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.thinking ? { effort: settings.thinking } : {}),
    };
    let runtime = this.runtimes.get(threadId);
    if (!runtime) {
      try {
        if (permissionMode) {
          await this.owner(threadId, 'thread-follower-read-model-settings', {}, 1, true);
          throw new ControlError('此会话由 Codex 桌面端持有，请在桌面端切换权限。', false, 409);
        }
        const receipt = await this.owner(
          threadId,
          'thread-follower-start-turn',
          { turnStart: { request } },
          2,
        );
        if (typeof receipt.result?.turn?.id !== 'string')
          throw new ControlError('桌面发送回执无效，请检查原请求，勿重复发送。', true, 502);
        // Older App Servers can return a submission ID when steering. Confirm it
        // against that exact turn in history or a live observation.
        const turnId = receipt.result.turn.id;
        try {
          if (this.options.activity(threadId)?.turnId === turnId) return { threadId, turnId };
        } catch {
          // The native receipt remains valid when local history cannot be read.
        }
        return { threadId, turnCandidateId: turnId };
      } catch (error) {
        if (!noOwner(error)) throw error;
      }
      if (this.closed) throw new ControlError('客户端正在停止，消息未发送。', false, 503);
      const created = this.createRuntime();
      try {
        await this.resume(created.runtime, threadId);
        created.register(threadId);
        runtime = created.runtime;
      } catch (error) {
        await created.discard();
        throw error;
      }
    }
    if (permissionMode) {
      const { thread } = await runtime.request('thread/read', { threadId, includeTurns: false });
      if (
        thread?.id !== threadId ||
        thread.status?.type !== 'idle' ||
        this.manualCompactions.has(threadId)
      )
        throw new ControlError('仅可在会话空闲时切换权限，消息未发送。', false, 409);
    }
    const { turn } = await runtime.request('turn/start', {
      ...request,
      ...(permissionMode ? {
        sandboxPolicy: permissionMode === 'danger-full-access'
          ? { type: 'dangerFullAccess' }
          : permissionMode === 'read-only'
            ? { type: 'readOnly', networkAccess: false }
            : { type: 'workspaceWrite', networkAccess: permissionMode === 'workspace-write-network' },
        approvalPolicy: permissionMode === 'danger-full-access' ? 'never' : 'on-request',
        approvalsReviewer: 'user',
      } : {}),
    });
    if (typeof turn?.id !== 'string' || !turn.id)
      throw new ControlError('发送回执无效，请检查会话，勿重复发送。', true, 502);
    const current = this.turns.get(threadId);
    const observed = current?.observed && current.turnId === turn.id;
    if (current?.turnId !== turn.id && !(current?.observed && current.running))
      this.turns.set(threadId, {
        turnId: turn.id,
        running: turn.status === 'inProgress',
      });
    if (permissionMode) {
      try {
        this.savePermission(threadId, permissionMode);
      } catch {
        throw new ControlError('Codex 已接收消息，但保存会话权限失败，请检查会话，勿重复发送。', true, 502);
      }
    }
    return observed ? { threadId, turnId: turn.id } : { threadId, turnCandidateId: turn.id };
  }

  private async nameNewSession(threadId: string, cwd: string, prompt: string, model?: string) {
    if (this.closed || this.titleJobs.has(threadId)) return;
    const job = new AbortController();
    this.titleJobs.set(threadId, job);
    try {
      const name = await (this.dependencies.generateTitle ?? generateSessionTitle)({
        codexHome: this.options.codexHome,
        cwd,
        prompt,
        model,
        signal: job.signal,
      });
      if (!name || this.closed || job.signal.aborted) return;
      await this.serial(threadId, async () => {
        // Check the saved name in the same lane as explicit Monitor renames.
        const { thread } = await this.native.request('thread/read', { threadId, includeTurns: false });
        if (this.closed || job.signal.aborted || thread?.id !== threadId || thread.name?.trim())
          return;
        await setSessionTitle(this.runtimes.get(threadId) ?? this.native, threadId, name);
      });
    } catch (error) {
      if (!this.closed && !job.signal.aborted)
        logger.warn(
          '自动生成会话标题失败：',
          threadId,
          error instanceof Error ? error.message : error,
        );
    } finally {
      this.titleJobs.delete(threadId);
    }
  }

  renameSession(threadId: string, title: string, authorize: () => Promise<void>) {
    return this.serial(threadId, async () => {
      await authorize();
      await setSessionTitle(this.runtimes.get(threadId) ?? this.native, threadId, title);
    });
  }

  async create(
    context: string,
    projectId: string,
    prompt: string,
    settings: NativeCreationSettings = {},
  ) {
    if (settings.channel === 'desktop') {
      if (this.closed) throw new ControlError('客户端正在停止，会话未创建。', false, 503);
      if (settings.permissionMode && settings.permissionMode !== 'inherit')
        throw new ControlError('桌面通道沿用 Codex 桌面端的权限设置。', false, 400);
      const project = (await this.projects(context)).find((project) => project.id === projectId);
      if (!project) throw new ControlError('项目不可用，请刷新项目列表。', false, 400);
      // Desktop logical project IDs differ from the app-server catalog IDs.
      const matches = (await this.desktop.projects(context)).filter(
        (candidate) => projectPathKey(candidate.path) === projectPathKey(project.path),
      );
      const named = matches.filter((candidate) => candidate.name === project.name);
      const target =
        matches.find((candidate) => candidate.id === projectId) ??
        (named.length === 1 ? named[0] : undefined) ??
        (matches.length === 1 ? matches[0] : undefined);
      if (!target)
        throw new ControlError(
          matches.length
            ? '桌面端有多个对应目录的项目，请核对项目名称后重试。'
            : 'Codex 桌面端未找到此项目目录，请先在桌面端添加该项目。',
          false,
          409,
        );
      if (this.closed) throw new ControlError('客户端正在停止，会话未创建。', false, 503);
      const result = await this.desktop.create(context, target.id, prompt, {
        ...(settings.model ? { model: settings.model } : {}),
        ...(settings.thinking ? { thinking: settings.thinking } : {}),
      });
      this.options.onCreated?.(result.threadId);
      return result;
    }
    const project = (await this.projects(context)).find((project) => project.id === projectId);
    if (!project) throw new ControlError('项目不可用，请刷新项目列表。', false, 400);
    const inherited = settings.inheritedPermissions;
    if (settings.persistPermission && !this.options.permissionDb)
      throw new ControlError('会话权限存储不可用，首轮消息未发送。', false, 503);
    const permissionMode = settings.permissionMode ?? 'inherit';
    const permissions = inherited
      ? inheritedThreadSettings(inherited, project.path)
      : permissionMode !== 'inherit' ? threadPermissionSettings(permissionMode) : undefined;
    const expectedPermissions = inherited ?? (settings.persistPermission ? {
      sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user',
    } as const : undefined);
    const prepared = await this.origins.prepare(this.native, project.path);
    const created = this.createRuntime();
    let thread: any;
    try {
      if (inherited) await this.verifyTargetNetwork(created.runtime);
      const result = await created.runtime.request('thread/start', {
        cwd: project.path,
        projectId,
        ...permissions,
        ...(prepared && { config: { ...permissions?.config, ...prepared.config } }),
        ...(settings.model ? { model: settings.model } : {}),
      });
      thread = result?.thread;
      if (expectedPermissions) verifyInheritedThread(
        result, project.path, expectedPermissions,
        permissions && 'permissions' in permissions ? permissions.permissions : undefined,
      );
      if (typeof thread?.id === 'string') this.origins.attach(created.runtime, thread.id, result, prepared);
    } catch (error) {
      await created.discard();
      throw error;
    }
    if (!thread?.id) {
      await created.discard();
      throw new ControlError('新建会话回执无效，请检查会话列表，勿重复创建。', true, 502);
    }
    if (inherited) {
      try {
        this.options.permissionDb?.prepare(`INSERT INTO monitor_session_permissions
          (thread_id, mode, effective_json) VALUES (?, 'inherit', ?)`)
          .run(thread.id, JSON.stringify({ cwd: project.path, permissions: inherited }));
      } catch {
        await created.discard();
        throw new ControlError('无法保存子会话的权限，首轮消息未发送。', false, 500);
      }
    } else if (settings.persistPermission) {
      try {
        this.savePermission(thread.id, settings.permissionMode);
      } catch {
        await created.discard();
        throw new ControlError('无法保存会话权限，首轮消息未发送。', false, 500);
      }
    }
    created.register(thread.id);
    this.options.onCreated?.(thread.id);
    let sent: TurnDispatch;
    try {
      sent = await this.send(context, thread.id, prompt, { model: settings.model, thinking: settings.thinking });
    } catch {
      throw new ControlError(
        `会话 ${thread.id} 已创建，但首条消息结果待确认，请打开此会话检查，勿重复创建。`,
        true,
        502,
      );
    }
    void this.nameNewSession(thread.id, project.path, prompt, settings.model);
    // A newly created runtime has no prior turn to steer.
    return { threadId: thread.id, turnId: sent.turnId ?? sent.turnCandidateId };
  }

  async goal(
    threadId: string,
    action: 'get' | 'set' | 'pause' | 'resume' | 'clear',
    objective?: string,
  ) {
    const runtime = this.runtimes.get(threadId);
    const rpc = runtime ?? this.native;
    if (action === 'get') return this.native.get(threadId);
    if (action === 'clear') {
      await rpc.clear(threadId);
      const turn = this.turns.get(threadId);
      if (turn && !turn.running) void this.releaseIdle(threadId, turn.turnId).catch(() => {});
      return null;
    }
    const result = await rpc.set(
      threadId,
      action === 'set'
        ? { objective, status: 'active' }
        : { status: action === 'pause' ? 'paused' : 'active' },
    );
    const turn = this.turns.get(threadId);
    if (action === 'pause' && turn && !turn.running)
      void this.releaseIdle(threadId, turn.turnId).catch(() => {});
    return result;
  }

  compact(threadId: string, options?: { desktopOwned?: boolean }) {
    return this.serial(threadId, () => this.compactNow(threadId, options?.desktopOwned));
  }

  private async compactNow(threadId: string, desktopOwned?: boolean) {
    let runtime = this.runtimes.get(threadId);
    if (!runtime) {
      try {
        await (this.dependencies.compactOwner ?? compactOwnedThread)(threadId, this.options.codexHome);
        return;
      } catch (error) {
        if (!noOwner(error)) throw error;
        if (desktopOwned)
          throw new ControlError(
            '此会话由 Codex 桌面端持有，Monitor 无法转发压缩。请在桌面端打开该会话并执行 /compact。',
            false,
            409,
          );
      }
      if (this.closed) throw new ControlError('客户端正在停止，压缩未提交。', false, 503);
      const created = this.createRuntime();
      try {
        await this.resume(created.runtime, threadId);
        created.register(threadId);
        runtime = created.runtime;
      } catch (error) {
        await created.discard();
        throw error;
      }
    }
    this.manualCompactions.set(threadId, null);
    try {
      await runtime.request('thread/compact/start', { threadId });
    } catch (error) {
      this.manualCompactions.delete(threadId);
      throw error;
    }
  }

  async interrupt(threadId: string, turnId: string) {
    const before = await this.native.get(threadId);
    let result: { interruptedTurnId: string | null; goalPauseError?: string };
    const runtime = this.runtimes.get(threadId);
    if (runtime) {
      const state = await this.state(threadId, threadId);
      if (state.turnId !== turnId)
        throw new ControlError('当前轮次已变化，请刷新后重试。', false, 409);
      if (state.status !== 'active') return { interruptedTurnId: null };
      await runtime.request('turn/interrupt', { threadId, turnId });
      result = { interruptedTurnId: turnId };
    } else result = await interruptOwnedThread(threadId, turnId, this.options.codexHome);
    if (result.interruptedTurnId && before?.status === 'active') {
      try {
        const current = await this.native.get(threadId);
        if (
          current?.status === 'active' &&
          current.objective === before.objective &&
          current.createdAt === before.createdAt
        ) {
          const latest = this.runtimes.has(threadId)
            ? this.turns.get(threadId)
            : this.options.activity(threadId);
          if (latest?.turnId !== turnId) throw new Error('停止后轮次已变化，未改动新的目标。');
          await (this.runtimes.get(threadId) ?? this.native).set(threadId, { status: 'paused' });
        }
        const confirmed = await this.native.get(threadId);
        if (confirmed?.status === 'active') throw new Error('目标仍在运行，请手动暂停目标。');
        delete result.goalPauseError;
      } catch {
        result.goalPauseError = '无法确认目标已暂停，请刷新目标状态。';
      }
    }
    if (result.interruptedTurnId) void this.releaseIdle(threadId, turnId).catch(() => {});
    return result;
  }

  close() {
    this.closed = true;
    for (const job of this.titleJobs.values()) job.abort();
    this.titleJobs.clear();
    this.approvals.close();
    this.desktop.close?.();
    this.fileChanges.clear();
    for (const runtime of new Set([
      this.native,
      ...this.runtimes.values(),
      ...this.pendingRuntimes,
    ])) {
      if (runtime.dispose) void runtime.dispose().catch(() => {});
      else runtime.close();
    }
    this.runtimes.clear();
    this.pendingRuntimes.clear();
    this.manualCompactions.clear();
  }
}
