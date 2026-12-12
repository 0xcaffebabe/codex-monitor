import { mainNodeInternalRoute } from '../main-node-permissions.js';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Express, Request, Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type { AuthStore } from '../auth.js';
import type { Identity } from '../authorization.js';
import type { ServerMaintenance } from '../maintenance/routes.js';
import { buildCommitAt } from '../build-info.js';
import { admin, fail } from '../http/access.js';
import { sessionDetailQuery } from '../http/session-detail-query.js';
import { OperationError, sendOperation, type OperationActor } from '../http/operation.js';
import {
  CHUNK_BYTES,
  MAX_BODY,
  MAX_FRAME,
  MAX_JSON_BODY,
  MAX_REQUESTS,
  PROTOCOL_VERSION,
  readFrame,
  sendFrame,
  startServerChannel,
  workspacePath,
  type Frame,
} from '../transport/protocol.js';
import { WorkspaceStore } from './store.js';
import { validId } from '../source/session.js';
import { RecentSessionCache } from './recent-sessions.js';
import { RECENT_SESSION_TTL_MS } from '../transport/recent-sessions.js';
import type { NotificationService } from '../notifications/service.js';
import type { NotificationPolicy } from '../notifications/events.js';
import type { NotificationAttachmentRef, NotificationAttachmentResult } from '../notifications/attachments.js';
import { LarkDeliveryError } from '../notifications/lark.js';
import { larkRequestId, type LarkReplyResult, type LarkReplySubmission, type LarkStartResult, type LarkStartSubmission } from '../notifications/lark-replies.js';
import type { HelpSnapshot } from '../notifications/help-snapshot.js';
import {
  approvalSnapshot, larkApprovalResult, larkApprovalsPath, isLarkApprovalsPath,
  type LarkApprovalAnswer,
} from '../notifications/approval-snapshot.js';
import type { LarkNowRead, LarkNowResult } from '../../src/types.js';
import {
  CLIENT_UPDATE_TIMEOUT_MS,
  WORKSPACE_PING_TIMEOUT_MS,
  clientUpdateInProgress,
  type ClientUpdateStatus,
  type HostResourceSample,
  type WorkspaceLatency,
} from '../../src/workspaces.js';

type Grant = () => Identity | null;
type WorkspaceRequest = Pick<Extract<Frame, { type: 'request' }>, 'method' | 'path' | 'headers'>;
type WorkspaceResponse = {
  status: number;
  headers: Record<string, string>;
  bytes: Buffer;
  error?: string;
  nextOffset?: number;
};
type ResponseSink = {
  start: (status: number, headers: Record<string, string>) => void;
  write: (chunk: Buffer) => boolean;
  finish: (status?: number, error?: string) => void;
  unauthorized?: () => void;
};
type Pending = {
  sink: ResponseSink;
  authorize: Grant;
  timer: ReturnType<typeof setTimeout>;
  started: boolean;
  changedSession?: string;
  waiting: boolean;
  bodyAck?: { resolve: () => void; reject: (error: Error) => void };
  drainAck?: () => void;
};
type PendingLarkReply = {
  finish: (result?: LarkStartResult) => void;
  bodyAck?: (acknowledged: boolean) => void;
};
type ProbeResult = 'pong' | 'offline' | 'timeout' | 'failed' | 'cancel';
type Peer = {
  workspaceId: string;
  connectionId: string;
  probes: Map<string, (result: ProbeResult) => void>;
  socket: WebSocket;
  ready: boolean;
  alive: boolean;
  completionNotifications: boolean;
  turnWait: boolean;
  notificationAttachments: boolean;
  notificationMarkRead: boolean;
  notificationReplies: boolean;
  notificationReplyFiles: boolean;
  notificationReplyStatus: boolean;
  notificationReplyErrors: boolean;
  notificationReplyDesktopChannel: boolean;
  attachmentRequests: boolean;
  replyChannelReads: Map<string, (desktop?: boolean) => void>;
  notificationStarts: boolean;
  notificationNamedStarts: boolean;
  larkHelp: boolean;
  helpReads: Map<string, (snapshot?: HelpSnapshot) => void>;
  larkNow: boolean;
  approvalStatus: boolean;
  nowReads: Map<string, (result?: LarkNowResult) => void>;
  replies: Map<string, PendingLarkReply>;
  workspaceProcessCleanup: boolean;
  clientUpdate: boolean;
  attachments: Map<string, (frame: Frame) => void>;
  resources: (HostResourceSample & { receivedAt: number }) | null;
  recentSessions?: {
    welcomedAt: number;
    lastSample: number;
    mutations: Map<string, { at: number; version?: string }>;
  };
  pending: Map<string, Pending>;
  grants: Map<string, Grant>;
  notificationPolicies: Map<
    number,
    {
      timer: ReturnType<typeof setTimeout>;
      done: () => void;
      promise: Promise<void>;
    }
  >;
};
export const workspaceName = z.string().trim().min(1).max(80);
const nameSchema = z.strictObject({ name: workspaceName });

function mayAccessRoute(identity: Identity, method: string, route: string) {
  return identity.user.role === 'admin' || (
    method === 'GET' &&
    !/^\/api\/(?:control|uploads)(?:[/?]|$)/.test(route) &&
    !/^\/api\/sessions\/(?:process-cleanup|[A-Za-z0-9_-]+\/(?:file-preview|processes))(?:[/?]|$)/i.test(route)
  );
}

/** One authenticated, outbound client connection per registered workspace. */
export class WorkspaceGateway {
  readonly store: WorkspaceStore;
  onWorkspaceDisconnected?: (workspaceId: string) => void;
  authorizeManagedResume?: (workspaceId: string, sessionId: string, requestId: string, userId: string) => boolean;
  stopManaged?: (workspaceId: string, sessionId: string, turnId: string) => void;
  private peers = new Map<string, Peer>();
  private recentSessions = new RecentSessionCache();
  private clientUpdates = new Map<string, { id: string; startedAt: number; status: ClientUpdateStatus }>();
  private wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME,
    perMessageDeflate: false,
  });
  private timer: ReturnType<typeof setInterval>;
  private authorizationTimer: ReturnType<typeof setInterval>;
  private uploadCount = 0;
  private userUploads = new Map<string, number>();
  private closed = false;
  constructor(
    private auth: AuthStore,
    private notifications: NotificationService,
  ) {
    this.store = new WorkspaceStore(auth.db);
    this.timer = setInterval(() => {
      for (const [id, peer] of this.peers) {
        if (!peer.alive) {
          peer.socket.terminate();
          continue;
        }
        peer.alive = false;
        peer.socket.ping();
        if (peer.ready) this.store.seen(id);
      }
    }, 15000);
    this.timer.unref();
    this.authorizationTimer = setInterval(() => {
      this.recentSessions.expire(performance.now());
      for (const peer of this.peers.values())
        for (const [id, request] of peer.pending)
          if (!request.authorize()) this.unauthorized(peer, id, request);
    }, 1000);
    this.authorizationTimer.unref();
  }
  private clientUpdate(workspaceId: string) {
    const update = this.clientUpdates.get(workspaceId);
    if (update && clientUpdateInProgress(update.status) && Date.now() - update.startedAt > CLIENT_UPDATE_TIMEOUT_MS)
      update.status = { phase: 'failed', message: '更新超时，请查看客户端日志和在线状态。' };
    return update;
  }
  list(includeUpdates = true) {
    const now = Date.now();
    return this.store.list().map((workspace) => {
      const peer = this.peers.get(workspace.id);
      const resources = peer?.ready ? peer.resources : null;
      return {
        ...workspace,
        online: !!peer?.ready,
        ...(includeUpdates && peer?.ready && { connectionId: peer.connectionId }),
        ...(peer?.ready && peer.workspaceProcessCleanup && { workspaceProcessCleanup: true }),
        ...(peer?.ready && peer.approvalStatus && { approvalStatus: true }),
        ...(includeUpdates && workspace.id !== 'local' && {
          clientUpdateSupported: !!(peer?.ready && peer.clientUpdate),
          clientUpdate: this.clientUpdate(workspace.id)?.status,
        }),
        resources: resources
          ? {
              sampledAt: resources.sampledAt,
              cpuPercent: resources.cpuPercent,
              memory: resources.memory,
              uptimeSeconds: resources.uptimeSeconds,
              ageMs: Math.max(0, now - resources.receivedAt),
            }
          : null,
      };
    });
  }
  disconnect(id: string) {
    this.recentSessions.forget(id);
    const peer = this.peers.get(id);
    if (peer) {
      peer.ready = false;
      peer.socket.terminate();
    }
  }
  turnWaitConnection(workspaceId: string) {
    const peer = this.peers.get(workspaceId);
    if (peer?.ready) return peer.turnWait ? 'online' : 'legacy';
    return this.store.get(workspaceId) ? 'offline' : 'missing';
  }
  configureNotifications(policy: NotificationPolicy, baseline: boolean) {
    return Promise.allSettled(
      [...this.peers.values()]
        .filter((peer) => peer.ready)
        .map((peer) => this.sendNotificationPolicy(peer, policy, baseline)),
    ).then(() => {});
  }
  private sendNotificationPolicy(peer: Peer, policy: NotificationPolicy, baseline: boolean) {
    const pending = peer.notificationPolicies.get(policy.revision);
    if (pending) return pending.promise;
    if (!peer.completionNotifications) {
      const { completionSince: _completionSince, ...legacy } = policy;
      policy = legacy;
    }
    let resolve!: () => void;
    const promise = new Promise<void>((complete) => {
      resolve = complete;
    });
    const done = () => {
      clearTimeout(timer);
      peer.notificationPolicies.delete(policy.revision);
      resolve();
    };
    const timer = setTimeout(done, 5000);
    peer.notificationPolicies.set(policy.revision, { timer, done, promise });
    void sendFrame(peer.socket, { type: 'notification-policy', policy, baseline }).catch(() => {
      done();
      peer.socket.terminate();
    });
    return promise;
  }
  attach(server: Server, allowed: (req: IncomingMessage) => boolean) {
    const upgrade = (req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
      // Until ws accepts the upgrade, this raw socket has no WebSocket error handler.
      // A client or proxy resetting a rejected handshake must not crash Server.
      const onError = () => socket.destroy();
      socket.on('error', onError);
      const reject = (status: number) => {
        socket.end(
          `HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\nDate: ${new Date().toUTCString()}\r\nX-Codex-Monitor-Protocol: ${PROTOCOL_VERSION}\r\n\r\n`,
        );
      };
      if (this.closed || !allowed(req)) return reject(403);
      let url: URL;
      try {
        url = new URL(req.url || '', 'http://localhost');
      } catch {
        return reject(400);
      }
      if (
        url.pathname !== '/api/clients/connect' ||
        [...url.searchParams.keys()].some((key) => key !== 'workspace')
      )
        return reject(404);
      const id = url.searchParams.get('workspace') || '';
      const header = req.headers.authorization || '';
      const key = this.store.authenticate(id, header);
      if (!key) return reject(401);
      if (this.peers.has(id)) return reject(409);
      this.wss.handleUpgrade(req, socket, head, (websocket) => {
        socket.off('error', onError);
        this.accept(id, websocket, key, header);
      });
    };
    server.on('upgrade', upgrade);
    return () => server.off('upgrade', upgrade);
  }
  private accept(id: string, socket: WebSocket, key: string, proof: string) {
    const peer: Peer = {
      workspaceId: id,
      connectionId: randomUUID(),
      probes: new Map(),
      socket,
      ready: false,
      alive: true,
      completionNotifications: false,
      turnWait: false,
      notificationAttachments: false,
      notificationMarkRead: false,
      notificationReplies: false,
      notificationReplyFiles: false,
      notificationReplyStatus: false,
      notificationReplyErrors: false,
      notificationReplyDesktopChannel: false,
      attachmentRequests: false,
      replyChannelReads: new Map(),
      notificationStarts: false,
      notificationNamedStarts: false,
      larkHelp: false,
      helpReads: new Map(),
      larkNow: false,
      approvalStatus: false,
      nowReads: new Map(),
      replies: new Map(),
      workspaceProcessCleanup: false,
      clientUpdate: false,
      attachments: new Map(),
      resources: null,
      pending: new Map(),
      grants: new Map(),
      notificationPolicies: new Map(),
    };
    this.peers.set(id, peer);
    const handshake = setTimeout(() => {
      if (!peer.ready) socket.terminate();
    }, 5000);
    handshake.unref();
    socket.on('pong', (payload) => {
      if (!payload.length) peer.alive = true;
      else peer.probes.get(payload.toString())?.('pong');
    });
    socket.on('message', (raw, binary) => {
      try {
        if (binary) throw new Error('Text frames required');
        const frame = readFrame(socket, raw);
        if (!peer.ready) {
          if (frame.type !== 'hello' || frame.version !== PROTOCOL_VERSION)
            throw new Error('Unsupported protocol');
          this.store.recordConnection(
            id,
            frame.hostname,
            frame.platform,
            frame.buildCommitAt ?? null,
          );
          peer.ready = true;
          peer.completionNotifications = !!frame.capabilities?.completionNotifications;
          peer.turnWait = !!frame.capabilities?.turnWait && peer.completionNotifications;
          peer.notificationAttachments = !!frame.capabilities?.notificationAttachments;
          peer.notificationMarkRead = !!frame.capabilities?.notificationMarkRead;
          peer.notificationReplies = !!frame.capabilities?.notificationReplies;
          peer.notificationReplyFiles = !!frame.capabilities?.notificationReplyFiles;
          peer.notificationReplyStatus = !!frame.capabilities?.notificationReplyStatus;
          peer.notificationReplyErrors = !!frame.capabilities?.notificationReplyErrors;
          peer.notificationReplyDesktopChannel = !!frame.capabilities?.notificationReplyDesktopChannel;
          peer.attachmentRequests = !!frame.capabilities?.attachmentRequests;
          peer.notificationStarts = !!frame.capabilities?.notificationStarts;
          peer.notificationNamedStarts = !!frame.capabilities?.notificationNamedStarts;
          peer.larkHelp = !!frame.capabilities?.larkHelp;
          peer.larkNow = !!frame.capabilities?.larkNow;
          peer.approvalStatus = !!frame.capabilities?.approvalStatus;
          peer.workspaceProcessCleanup =
            (frame.platform === 'win32' || frame.platform === 'darwin') &&
            !!frame.capabilities?.workspaceProcessCleanup;
          peer.clientUpdate = id !== 'local' && !!frame.capabilities?.clientUpdate;
          if (frame.capabilities?.recentSessions)
            peer.recentSessions = { welcomedAt: performance.now(), lastSample: -1, mutations: new Map() };
          clearTimeout(handshake);
          void sendFrame(socket, {
            type: 'welcome',
            version: PROTOCOL_VERSION,
            workspaceId: id,
            capabilities: {
              hostResources: true,
              hostUptime: true,
              completionProjectPath: true,
              longCompletionReplies: true,
              failureNotifications: true,
              ...(peer.turnWait && { turnWait: true }),
              ...(peer.turnWait && this.authorizeManagedResume && { managedTurnWaits: true }),
              ...(peer.turnWait && this.stopManaged && { managedStop: true }),
              clientUpdate: true,
              ...(peer.recentSessions && { recentSessions: true }),
            },
          })
            .then(() => this.sendNotificationPolicy(peer, this.notifications.policy(), false))
            .catch(() => socket.terminate());
          return;
        }
        this.receive(peer, frame);
      } catch {
        socket.close(1008, 'Invalid protocol');
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(handshake);
      for (const finish of peer.probes.values()) finish('offline');
      if (this.peers.get(id) === peer) {
        this.peers.delete(id);
        this.recentSessions.forget(id);
        this.onWorkspaceDisconnected?.(id);
      }
      for (const [requestId, request] of peer.pending)
        this.finish(
          peer,
          requestId,
          request,
          503,
          '工作空间已离线；操作可能已提交，请重新连接后查询原请求回执。',
        );
      peer.grants.clear();
      for (const reply of peer.replies.values()) reply.finish();
      for (const finish of peer.replyChannelReads.values()) finish();
      for (const finish of peer.helpReads.values()) finish();
      for (const finish of peer.nowReads.values()) finish();
      for (const policy of peer.notificationPolicies.values()) policy.done();
    });
    startServerChannel(socket, key, proof);
  }
  private receive(peer: Peer, frame: Frame) {
    if (frame.type === 'recent-sessions') {
      if (this.closed || !peer.ready || this.peers.get(peer.workspaceId) !== peer || !this.store.get(peer.workspaceId)) return;
      const report = peer.recentSessions;
      if (!report || frame.sampledAfterMs <= report.lastSample) return;
      const now = performance.now();
      // Compare elapsed time since the same handshake on both peers, independent of wall clock skew.
      const sampledAt = report.welcomedAt + frame.sampledAfterMs;
      if (sampledAt > now + RECENT_SESSION_TTL_MS || sampledAt + RECENT_SESSION_TTL_MS <= now) return;
      report.lastSample = frame.sampledAfterMs;
      for (const [id, mutation] of report.mutations) {
        if (now - mutation.at >= RECENT_SESSION_TTL_MS) report.mutations.delete(id);
      }
      const sessions = frame.sessions.filter(({ page: { session, version } }) => {
        const mutation = report.mutations.get(session.id);
        if (!mutation) return true;
        if (sampledAt <= mutation.at || version === mutation.version) return false;
        report.mutations.delete(session.id);
        return true;
      });
      this.recentSessions.replace(peer.workspaceId, sessions, Math.min(sampledAt, now) + RECENT_SESSION_TTL_MS);
      return;
    }
    if (frame.type === 'client-update-status') {
      const update = this.clientUpdate(peer.workspaceId);
      if (peer.clientUpdate && this.peers.get(peer.workspaceId) === peer &&
          update?.id === frame.id && clientUpdateInProgress(update.status)) {
        update.status = { phase: frame.phase, message: frame.message };
      }
      return;
    }
    if (frame.type === 'notification-reply-result') {
      peer.replies.get(frame.id)?.finish(frame);
      return;
    }
    if (frame.type === 'notification-reply-channel-result') {
      peer.replyChannelReads.get(frame.id)?.(frame.desktop);
      return;
    }
    if (frame.type === 'lark-help-result') {
      peer.helpReads.get(frame.id)?.(frame.snapshot);
      return;
    }
    if (frame.type === 'lark-now-result') {
      peer.nowReads.get(frame.id)?.(frame.result);
      return;
    }
    if (frame.type === 'body-ack' || frame.type === 'error') {
      const reply = peer.replies.get(frame.id);
      if (reply) {
        if (frame.type === 'body-ack') reply.bodyAck?.(true);
        else reply.finish({ result: 'busy' });
        return;
      }
    }
    if (frame.type === 'host-resources') {
      if (!peer.ready || this.peers.get(peer.workspaceId) !== peer) return;
      const now = Date.now();
      if (!peer.resources || now - peer.resources.receivedAt >= 1000)
        peer.resources = { ...frame.sample, receivedAt: now };
      return;
    }
    if (frame.type === 'notification-policy-ack') {
      peer.notificationPolicies.get(frame.revision)?.done();
      return;
    }
    if (frame.type === 'notification-report') {
      const workspace = this.store.get(peer.workspaceId);
      if (!workspace || this.peers.get(peer.workspaceId) !== peer || !peer.ready)
        throw new Error('Workspace registration revoked');
      if (!peer.turnWait && (
        frame.report.turnWait ||
        frame.report.completions?.some((event) => event.kind === 'session.interrupted' || 'waitOnly' in event)
      )) throw new Error('Unsupported turn observation');
      const accepted = this.notifications.receive(workspace, frame.report);
      void sendFrame(peer.socket, { type: 'notification-report-ack', id: frame.id, accepted })
        .then(() =>
          accepted
            ? undefined
            : this.sendNotificationPolicy(peer, this.notifications.policy(), false),
        )
        .catch(() => peer.socket.terminate());
      return;
    }
    if (frame.type === 'authorize') {
      if (frame.managedStop) {
        const { grantId, sessionId, turnId } = frame.managedStop;
        const identity = peer.grants.get(grantId)?.();
        const allowed = this.peers.get(peer.workspaceId) === peer && peer.ready && peer.turnWait &&
          !!this.stopManaged && identity?.user.role === 'admin' && !identity.purpose;
        if (allowed) this.stopManaged!(peer.workspaceId, sessionId, turnId);
        void sendFrame(peer.socket, { type: 'authorized', id: frame.id, result: allowed }).catch(() =>
          peer.socket.terminate(),
        );
        return;
      }
      const resume = frame.managedResume;
      const result = resume
        ? this.peers.get(peer.workspaceId) === peer && peer.ready && !!this.authorizeManagedResume?.(
            peer.workspaceId, resume.sessionId, resume.requestId, resume.userId,
          )
        : frame.grantId
        ? peer.grants.get(frame.grantId)?.() ?? null
        : !!(
            frame.userId &&
            this.auth.db
              .prepare("SELECT 1 FROM users WHERE id=? AND role='admin'")
              .get(frame.userId)
          );
      void sendFrame(peer.socket, { type: 'authorized', id: frame.id, result }).catch(() =>
        peer.socket.terminate(),
      );
      return;
    }
    if (!['response', 'data', 'end', 'error', 'body-ack'].includes(frame.type))
      throw new Error('Unexpected message');
    if (!('id' in frame)) return;
    const attachment = peer.attachments.get(frame.id);
    if (attachment) {
      attachment(frame);
      return;
    }
    const request = peer.pending.get(frame.id);
    if (!request) return; // A canceled browser may still have one chunk in flight.
    if (!request.authorize()) return this.unauthorized(peer, frame.id, request);
    if (frame.type === 'body-ack') {
      if (!request.bodyAck) throw new Error('Unexpected body acknowledgement');
      const ack = request.bodyAck;
      request.bodyAck = undefined;
      request.timer.refresh();
      ack.resolve();
    } else if (frame.type === 'response') {
      if (request.started) throw new Error('Duplicate response');
      request.started = true;
      if (request.changedSession && peer.recentSessions && frame.status >= 200 && frame.status < 300) {
        const id = request.changedSession;
        const version = this.recentSessions.forgetSession(peer.workspaceId, id);
        const { mutations } = peer.recentSessions;
        const previous = mutations.get(id);
        mutations.delete(id);
        if (mutations.size >= 32) {
          const oldest = mutations.keys().next().value;
          if (oldest !== undefined) mutations.delete(oldest);
        }
        mutations.set(id, { at: performance.now(), version: version ?? previous?.version });
      }
      request.sink.start(frame.status, frame.headers);
    } else if (frame.type === 'data') {
      if (!request.started || request.waiting) throw new Error('Invalid chunk sequence');
      const buffer = Buffer.from(frame.data, 'base64');
      if (buffer.length > CHUNK_BYTES) throw new Error('Chunk too large');
      request.waiting = true;
      const ack = () => {
        request.waiting = false;
        if (peer.pending.has(frame.id))
          void sendFrame(peer.socket, { type: 'ack', id: frame.id }).catch(() =>
            peer.socket.terminate(),
          );
      };
      if (request.sink.write(buffer)) ack();
      else request.drainAck = ack;
      request.timer.refresh();
    } else if (frame.type === 'end') {
      this.finish(peer, frame.id, request);
    } else if (frame.type === 'error') {
      this.finish(peer, frame.id, request, 502, frame.message);
    }
  }
  async markCompletionRead(workspaceId: string, sessionId: string) {
    const peer = this.peers.get(workspaceId);
    if (peer?.ready && peer.notificationMarkRead)
      await sendFrame(peer.socket, { type: 'notification-mark-read', sessionId });
  }
  supportsAttachmentRequests(workspaceId: string) {
    const peer = this.peers.get(workspaceId);
    return !!(peer?.ready && peer.attachmentRequests);
  }
  larkHelpWorkspaces() {
    return this.store.list().map(({ id, name }) => {
      const peer = this.peers.get(id);
      return { id, name, online: !!peer?.ready, readable: !!peer?.ready && peer.larkHelp };
    });
  }
  larkHelpSnapshot(workspaceId: string, details: boolean, signal: AbortSignal) {
    const peer = this.peers.get(workspaceId);
    if (this.closed || signal.aborted || !peer?.ready || !peer.larkHelp || peer.helpReads.size >= 2)
      return Promise.resolve(undefined);
    const id = randomUUID();
    return new Promise<HelpSnapshot | undefined>((resolve) => {
      const finish = (snapshot?: HelpSnapshot) => {
        if (!peer.helpReads.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve(snapshot);
      };
      const abort = () => finish();
      const timer = setTimeout(abort, 1400);
      timer.unref();
      signal.addEventListener('abort', abort, { once: true });
      peer.helpReads.set(id, finish);
      void sendFrame(peer.socket, { type: 'lark-help-read', id, details }).catch(abort);
    });
  }
  larkNowWorkspaces() {
    return this.store.list().map(({ id, name }) => {
      const peer = this.peers.get(id);
      return { id, name, online: !!peer?.ready, readable: !!peer?.ready && peer.larkNow };
    });
  }
  larkNowSnapshot(workspaceId: string, request: LarkNowRead, signal: AbortSignal) {
    const peer = this.peers.get(workspaceId);
    if (this.closed || signal.aborted || !peer?.ready || !peer.larkNow || peer.nowReads.size >= 2)
      return Promise.resolve(undefined);
    const id = randomUUID();
    return new Promise<LarkNowResult | undefined>((resolve) => {
      const finish = (result?: LarkNowResult) => {
        if (!peer.nowReads.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve(result?.kind === request.kind || (request.kind === 'detail' && result?.kind === 'missing')
          ? result : undefined);
      };
      const abort = () => finish();
      const timer = setTimeout(abort, 2500);
      timer.unref();
      signal.addEventListener('abort', abort, { once: true });
      peer.nowReads.set(id, finish);
      void sendFrame(peer.socket, { type: 'lark-now-read', id, request }).catch(abort);
    });
  }
  async submitLarkReply(input: LarkReplySubmission, signal: AbortSignal): Promise<LarkReplyResult> {
    return this.submitLarkMessage(input, signal);
  }
  larkReplyDesktopChannel(workspaceId: string, sessionId: string, signal: AbortSignal) {
    const peer = this.peers.get(workspaceId);
    if (this.closed || signal.aborted || !peer?.ready || !peer.notificationReplyDesktopChannel ||
        peer.replyChannelReads.size >= 2) return Promise.resolve(false);
    const id = randomUUID();
    return new Promise<boolean>((resolve) => {
      const finish = (desktop = false) => {
        if (!peer.replyChannelReads.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve(desktop);
      };
      const abort = () => finish();
      const timer = setTimeout(abort, 2500);
      timer.unref();
      signal.addEventListener('abort', abort, { once: true });
      peer.replyChannelReads.set(id, finish);
      void sendFrame(peer.socket, { type: 'notification-reply-channel-read', id, sessionId }).catch(abort);
    });
  }
  async startLarkSession(input: LarkStartSubmission, signal: AbortSignal): Promise<LarkStartResult> {
    const response = await this.submitLarkMessage(input, signal);
    return response.result === 'sent' && !response.sessionId ? { result: 'unknown' } : response;
  }
  async readLarkApprovals(workspaceId: string, userId: string, allowed: () => boolean, signal: AbortSignal) {
    const response = await this.larkApprovalRequest(workspaceId, userId, allowed, signal);
    if (response.status === 200) return approvalSnapshot.safeParse(response.body).data;
  }

  async answerLarkApproval(workspaceId: string, userId: string, allowed: () => boolean, signal: AbortSignal,
    approval: { threadId: string; id: string }, answer: LarkApprovalAnswer) {
    const response = await this.larkApprovalRequest(workspaceId, userId, allowed, signal, { approval, answer });
    return {
      status: response.status,
      result: response.status === 200 ? larkApprovalResult.safeParse(response.body).data : undefined,
    };
  }

  private async larkApprovalRequest(workspaceId: string, userId: string, allowed: () => boolean,
    signal: AbortSignal, action?: { approval: { threadId: string; id: string }; answer: LarkApprovalAnswer }):
      Promise<{ status: number; body?: unknown }> {
    const peer = this.peers.get(workspaceId);
    if (!this.store.get(workspaceId)) return { status: 404 };
    if (!peer?.ready) return { status: 503 };
    if (!peer.approvalStatus) return { status: 409 };
    const timeout = action ? 2300 : 5000;
    const expiresAt = Date.now() + timeout;
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const sessionId = randomUUID();
    const authorize: Grant = () => {
      if (this.closed || requestSignal.aborted || Date.now() >= expiresAt ||
          !peer.ready || this.peers.get(workspaceId) !== peer || !allowed()) return null;
      const actor = this.auth.db.prepare("SELECT username FROM users WHERE id=? AND role='admin'").get(userId);
      return actor ? {
        user: { id: userId, username: String(actor.username), role: 'admin' },
        // The request deadline is enforced here. Leave room for Client clock skew in its loopback lease.
        sessionId, expiresAt: expiresAt + 60_000, purpose: 'lark-approval',
      } : null;
    };
    const route = action ? `${larkApprovalsPath}/${action.approval.threadId}/${action.approval.id}` : larkApprovalsPath;
    try {
      return await this.requestJson(workspaceId, authorize, action ? 'POST' : 'GET', route, action?.answer, requestSignal);
    } finally {
      peer.grants.delete(sessionId);
    }
  }

  readLarkStartProjects(workspaceId: string, userId: string, signal: AbortSignal) {
    const timeout = 8000;
    const expiresAt = Date.now() + timeout;
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const sessionId = larkRequestId('project-catalog', userId);
    const admin = this.auth.db.prepare("SELECT username FROM users WHERE id=? AND role='admin'");
    // Issue a bounded gateway grant for the catalog read without creating a Server login.
    const authorize: Grant = () => {
      if (readSignal.aborted || Date.now() >= expiresAt) return null;
      const actor = admin.get(userId);
      return actor ? {
        user: { id: userId, username: String(actor.username), role: 'admin' },
        sessionId,
        expiresAt,
      } : null;
    };
    return this.requestJson(workspaceId, authorize, 'GET', '/api/control', undefined, readSignal);
  }
  private async submitLarkMessage(input: LarkReplySubmission | LarkStartSubmission, signal: AbortSignal): Promise<LarkStartResult> {
    const { workspaceId, userId, requestId, prompt, attachments } = input;
    const creating = !('sessionId' in input);
    const peer = this.peers.get(workspaceId);
    if (signal.aborted || this.closed) return { result: 'failed' };
    if (!this.store.get(workspaceId)) return { result: 'unavailable' };
    if (!peer?.ready) return { result: 'offline' };
    if (creating ? !peer.notificationStarts : !peer.notificationReplies) return { result: 'upgrade' };
    if (!creating && input.requireNextTurn && !peer.notificationReplyFiles) return { result: 'upgrade' };
    if (!creating && input.channel && !peer.notificationReplyDesktopChannel) return { result: 'upgrade' };
    if (creating && input.projectName && !peer.notificationNamedStarts) return { result: 'upgrade' };
    const hasFiles = attachments.some(({ name }) => !!name);
    if (hasFiles && !peer.notificationReplyFiles) return { result: 'upgrade' };
    if (peer.replies.size >= MAX_REQUESTS) return { result: 'busy' };
    const actor = this.auth.db.prepare("SELECT username FROM users WHERE id=? AND role='admin'").get(userId);
    if (!actor) return { result: 'failed' };
    const result = await this.requestLarkReply(peer, signal, creating ? 90000 : attachments.length ? 30000 : 2000,
      async (id, reply) => {
        await sendFrame(peer.socket, {
          type: 'notification-reply', id, requestId, prompt,
          ...(creating
            ? input.projectId ? { projectId: input.projectId } : { projectName: input.projectName }
            : { sessionId: input.sessionId }),
          user: { id: userId, username: String(actor.username), role: 'admin' },
          ...(hasFiles
            ? { attachments: attachments.map(({ data, name }) => ({ size: data.length, name })) }
            : attachments.length
              ? { imageSizes: attachments.map(({ data }) => data.length) }
              : {}),
          ...(!creating && input.nextTurn && peer.notificationReplyFiles && { nextTurn: true }),
          ...(!creating && input.channel && { channel: input.channel }),
          ...(!creating && peer.notificationReplyErrors && { includeError: true }),
        });
        for (const { data } of attachments) {
          for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) {
            if (!peer.replies.has(id)) return;
            const acknowledged = new Promise<boolean>((done) => { reply.bodyAck = done; });
            await sendFrame(peer.socket, {
              type: 'body', id, data: data.subarray(offset, offset + CHUNK_BYTES).toString('base64'),
            });
            if (!await acknowledged) return;
          }
        }
        if (attachments.length && peer.replies.has(id))
          await sendFrame(peer.socket, { type: 'body-end', id });
      });
    return result ?? { result: 'unknown' };
  }
  async larkReplyStatus(workspaceId: string, userId: string, requestId: string, signal: AbortSignal) {
    if (signal.aborted || this.closed) return;
    const peer = this.peers.get(workspaceId);
    if (!peer && !this.store.get(workspaceId)) return { result: 'unavailable' as const };
    if (!peer?.ready || !peer.notificationReplyStatus ||
        peer.replies.size >= MAX_REQUESTS) return;
    const response = await this.requestLarkReply(peer, signal, 2000, (id) =>
      sendFrame(peer.socket, { type: 'notification-reply-status', id, userId, requestId,
        ...(peer.notificationReplyErrors && { includeError: true }) }));
    const result = response?.result;
    if (result === 'sent' || result === 'failed' || result === 'unknown' || result === 'unavailable')
      return response;
  }
  private requestLarkReply(
    peer: Peer,
    signal: AbortSignal,
    timeout: number,
    send: (id: string, reply: PendingLarkReply) => Promise<void>,
  ) {
    const id = randomUUID();
    return new Promise<LarkStartResult | undefined>((resolve) => {
      const reply: PendingLarkReply = { finish: (result) => {
        if (!peer.replies.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        reply.bodyAck?.(false);
        resolve(result);
      } };
      const abort = () => {
        reply.finish();
        void sendFrame(peer.socket, { type: 'cancel', id }).catch(() => {});
      };
      const timer = setTimeout(abort, timeout);
      timer.unref();
      signal.addEventListener('abort', abort, { once: true });
      peer.replies.set(id, reply);
      void send(id, reply).catch(abort);
    });
  }
  readNotificationAttachment(workspaceId: string, ref: NotificationAttachmentRef, signal: AbortSignal) {
    signal.throwIfAborted();
    const peer = this.peers.get(workspaceId);
    const disconnected = () => new LarkDeliveryError('工作空间连接已中断，暂无法读取通知附件', true);
    if (!peer?.ready) throw disconnected();
    if (!peer.notificationAttachments) return Promise.resolve(null);
    const id = randomUUID();
    return new Promise<NotificationAttachmentResult>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let status: number | undefined;
      let name = '';
      let mime = '';
      let sourceId: string | undefined;
      const finish = () => {
        if (!peer.attachments.delete(id)) return false;
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        peer.socket.off('close', close);
        return true;
      };
      const close = () => {
        if (finish()) reject(disconnected());
      };
      const cancel = () => {
        if (!finish()) return;
        void sendFrame(peer.socket, { type: 'cancel', id }).catch(() => {});
        reject(disconnected());
      };
      const timer = setTimeout(cancel, 30000);
      timer.unref();
      signal.addEventListener('abort', cancel, { once: true });
      peer.socket.once('close', close);
      peer.attachments.set(id, (frame) => {
        if (frame.type === 'response' && status === undefined) {
          status = frame.status;
          if (status !== 200) return;
          try {
            name = decodeURIComponent(frame.headers['x-attachment-name']);
            if (!name || name === '.' || name === '..' || /[\\/\x00-\x1f\x7f]/.test(name))
              return cancel();
            mime = frame.headers['content-type'] || 'application/octet-stream';
            if (!/^(image\/[a-z]+|application\/octet-stream)$/.test(mime)) return cancel();
            const source = frame.headers['x-attachment-source-id'];
            if (/^[a-f0-9]{64}$/.test(source ?? '')) sourceId = source;
          } catch {
            cancel();
          }
        } else if (frame.type === 'data' && status === 200) {
          const chunk = Buffer.from(frame.data, 'base64');
          size += chunk.length;
          if (!chunk.length || chunk.length > CHUNK_BYTES || size > MAX_BODY) return cancel();
          chunks.push(chunk);
          void sendFrame(peer.socket, { type: 'ack', id }).catch(close);
        } else if (frame.type === 'end' && status !== undefined) {
          if (finish()) {
            if (status === 404) resolve(null);
            else if (status === 422) resolve('unavailable');
            else if (status === 200 && size > 0) resolve({ name, mime, data: Buffer.concat(chunks, size), sourceId });
            else reject(disconnected());
          }
        } else cancel();
      });
      void sendFrame(peer.socket, { type: 'notification-attachment', id, ...ref }).catch(close);
    });
  }
  private unauthorized(peer: Peer, id: string, request: Pending) {
    if (request.started) request.sink.unauthorized?.();
    this.finish(peer, id, request, 401, '登录已过期，请重新登录');
    void sendFrame(peer.socket, { type: 'cancel', id }).catch(() => {});
  }
  private finish(peer: Peer, id: string, request: Pending, status?: number, error?: string) {
    if (peer.pending.get(id) !== request) return;
    clearTimeout(request.timer);
    peer.pending.delete(id);
    request.bodyAck?.reject(new Error('Request finished'));
    request.bodyAck = undefined;
    request.drainAck = undefined;
    request.sink.finish(status, error);
  }

  private openRequest(peer: Peer, authorize: Grant, sink: ResponseSink, timeout: number) {
    const identity = authorize();
    if (!identity) {
      sink.finish(401, '登录已过期，请重新登录');
      return;
    }
    if (this.closed || this.peers.get(peer.workspaceId) !== peer || !peer.ready) {
      sink.finish(503, '工作空间连接已中断');
      return;
    }
    if (peer.pending.size >= MAX_REQUESTS) {
      sink.finish(429, '工作空间请求过多，请稍后重试');
      return;
    }
    const grantId = identity.sessionId;
    if (peer.grants.size >= 500 && !peer.grants.has(grantId)) {
      for (const [key, grant] of peer.grants) if (!grant()) peer.grants.delete(key);
      if (peer.grants.size >= 500) {
        sink.finish(429, '连接设备过多');
        return;
      }
    }
    const id = randomUUID();
    const cancel = (status?: number, error?: string) => {
      if (peer.pending.get(id) !== request) return;
      this.finish(peer, id, request, status, error);
      void sendFrame(peer.socket, { type: 'cancel', id }).catch(() => {});
    };
    const request: Pending = {
      sink, authorize, started: false, waiting: false,
      timer: setTimeout(() => cancel(504, '工作空间响应超时，请查询原操作回执'), timeout),
    };
    request.timer.unref();
    peer.pending.set(id, request);
    // The client receives an opaque device ID. Its authority stays on this server.
    peer.grants.set(grantId, authorize);
    return { id, grantId, request, cancel };
  }

  private acquireUpload(userId: string) {
    const active = this.userUploads.get(userId) ?? 0;
    if (this.uploadCount >= 4 || active >= 2) return;
    this.uploadCount++;
    this.userUploads.set(userId, active + 1);
    return () => {
      this.uploadCount--;
      const remaining = (this.userUploads.get(userId) ?? 1) - 1;
      if (remaining) this.userUploads.set(userId, remaining);
      else this.userUploads.delete(userId);
    };
  }

  private async sendRequest(
    peer: Peer,
    { id, grantId, request }: NonNullable<ReturnType<WorkspaceGateway['openRequest']>>,
    input: WorkspaceRequest,
    body: Buffer,
    binary = false,
  ) {
    const pathname = input.path.split('?')[0];
    if (input.method === 'POST') request.changedSession = /^\/api\/sessions\/([^/]+)\/(?:messages|commands)$/.exec(pathname)?.[1];
    if (input.method === 'PUT') request.changedSession = /^\/api\/sessions\/([^/]+)\/title$/.exec(pathname)?.[1];
    try {
      await sendFrame(peer.socket, {
        type: 'request', id, grantId, ...input,
        body: binary ? '' : body.toString('base64'),
        ...(binary && { bodySize: body.length }),
      });
      if (!binary) return;
      for (let offset = 0; offset < body.length; offset += CHUNK_BYTES) {
        if (peer.pending.get(id) !== request) return;
        await new Promise<void>((resolve, reject) => {
          request.bodyAck = { resolve, reject };
          void sendFrame(peer.socket, {
            type: 'body', id,
            data: body.subarray(offset, offset + CHUNK_BYTES).toString('base64'),
          }).catch(reject);
        });
      }
      if (peer.pending.get(id) === request)
        await sendFrame(peer.socket, { type: 'body-end', id });
    } catch {
      this.finish(peer, id, request, 503, '工作空间连接已中断，请查询原操作回执');
    }
  }

  /** Use the same routes and grants as the browser, with bounded programmatic results. */
  private async collectResponse(
    workspaceId: string,
    authorize: Grant,
    input: WorkspaceRequest,
    body: Buffer,
    signal: AbortSignal,
    options?: { binary: true } | { offset: number; length: number },
  ): Promise<WorkspaceResponse> {
    signal.throwIfAborted();
    const failure = (status: number, error: string): WorkspaceResponse =>
      ({ status, error, headers: {}, bytes: Buffer.alloc(0) });
    if (!this.store.get(workspaceId)) return failure(404, '找不到工作空间');
    const peer = this.peers.get(workspaceId);
    if (!peer?.ready) return failure(503, '工作空间已离线');
    if (!workspacePath(input.method, input.path)) return failure(404, '工作空间接口不存在');
    const identity = authorize();
    if (!identity) return failure(401, '登录已过期，请重新登录');
    if (!mayAccessRoute(identity, input.method, input.path))
      return failure(403, '此操作需要管理员权限');
    const binary = !!(options && 'binary' in options);
    if (body.length > (binary ? MAX_BODY : MAX_JSON_BODY))
      return failure(413, '工作空间请求内容过大');
    const release = binary ? this.acquireUpload(identity.user.id) : undefined;
    if (binary && !release) return failure(429, '同时上传的附件过多');
    const range = options && 'offset' in options ? options : undefined;
    try {
      return await new Promise<WorkspaceResponse>((resolve) => {
        const chunks: Buffer[] = [];
        let received = 0;
        let status = 502;
        let headers: Record<string, string> = {};
        let ranged = false;
        let nextOffset: number | undefined;
        let connection: ReturnType<WorkspaceGateway['openRequest']>;
        const abort = () => connection?.cancel(503, '工作空间请求已结束');
        const sink: ResponseSink = {
          start: (responseStatus, responseHeaders) => {
            status = responseStatus;
            headers = responseHeaders;
            ranged = !!range && status >= 200 && status < 300;
          },
          write: (chunk) => {
            const start = received;
            received += chunk.length;
            if (ranged && range) {
              const end = range.offset + range.length;
              if (received > range.offset && start < end)
                chunks.push(chunk.subarray(Math.max(0, range.offset - start), end - start));
              if (received > end) {
                nextOffset = end;
                connection?.cancel();
              }
            } else if (received > 4 * 1024 * 1024) {
              connection?.cancel(413, '工作空间响应超出大小限制');
            } else {
              chunks.push(chunk);
            }
            return true;
          },
          finish: (failedStatus, error) => {
            signal.removeEventListener('abort', abort);
            if (failedStatus) return resolve(failure(failedStatus, error!));
            if (ranged && range && received < range.offset)
              return resolve(failure(416, '读取位置超出文件长度'));
            resolve({ status, headers, bytes: Buffer.concat(chunks), nextOffset });
          },
        };
        connection = this.openRequest(peer, authorize, sink, binary ? 120000 : 30000);
        if (!connection) return;
        signal.addEventListener('abort', abort, { once: true });
        void this.sendRequest(peer, connection, input, body, binary);
      });
    } finally {
      release?.();
    }
  }

  private jsonResponse({ status, bytes, error }: WorkspaceResponse) {
    if (error) return { status, body: { error } };
    try {
      return { status, body: bytes.length ? JSON.parse(bytes.toString('utf8')) as unknown : undefined };
    } catch {
      return { status: 502, body: { error: '工作空间返回了无效的 JSON' } };
    }
  }

  async requestJson(
    workspaceId: string, authorize: Grant, method: WorkspaceRequest['method'], route: string,
    input: object | undefined, signal: AbortSignal,
  ) {
    return this.jsonResponse(await this.collectResponse(
      workspaceId, authorize,
      { method, path: route, headers: input === undefined ? {} : { 'content-type': 'application/json' } },
      input === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(input)), signal,
    ));
  }

  async uploadAttachment(
    workspaceId: string, authorize: Grant,
    input: { name: string; type: string; requestId: string; bytes: Buffer }, signal: AbortSignal,
  ) {
    const query = new URLSearchParams({ name: input.name, requestId: input.requestId });
    return this.jsonResponse(await this.collectResponse(
      workspaceId, authorize,
      { method: 'POST', path: '/api/uploads?' + query,
        headers: { 'content-type': 'application/octet-stream', 'x-upload-type': input.type } },
      input.bytes, signal, { binary: true },
    ));
  }

  async readChunk(
    workspaceId: string, authorize: Grant, route: string, offset: number, length: number, signal: AbortSignal,
  ) {
    const response = await this.collectResponse(
      workspaceId, authorize, { method: 'GET', path: route, headers: {} },
      Buffer.alloc(0), signal, { offset, length },
    );
    if (response.status < 200 || response.status >= 300)
      return { error: this.jsonResponse(response) };
    return { response };
  }

  renameWorkspace(workspaceId: string, name: string) {
    if (!this.store.rename(workspaceId, name))
      throw new OperationError('找不到工作空间', 404);
    return { ok: true };
  }

  async requestClientUpdate(id: string, actor: OperationActor) {
    if (!this.store.get(id)) throw new OperationError('找不到工作空间', 404);
    if (id === 'local') throw new OperationError('在线更新仅支持独立客户端', 409);
    const peer = this.peers.get(id);
    if (!peer?.ready) throw new OperationError('工作空间已离线，请等待客户端重新连接', 503);
    if (!peer.clientUpdate) throw new OperationError('此客户端暂不支持在线更新', 409);
    if (clientUpdateInProgress(this.clientUpdate(id)?.status))
      throw new OperationError('客户端正在更新', 409);
    const update = { id: randomUUID(), startedAt: Date.now(), status: { phase: 'requested' } as ClientUpdateStatus };
    this.clientUpdates.set(id, update);
    try {
      await sendFrame(peer.socket, { type: 'client-update', id: update.id });
    } catch {
      // Delivery can be uncertain on disconnect. A reconnect can still report this job.
      throw new OperationError('无法确认客户端已收到更新请求', 503);
    }
    this.auth.log('workspace-update', actor.identity.user.username, actor.ip);
    return { ok: true };
  }

  private measureLatency(req: Request, res: Response) {
    const id = String(req.params.workspace);
    const peer = this.peers.get(id);
    if (!this.store.get(id)) return fail(res, 404, '工作空间不存在');
    if (this.closed || !peer?.ready || peer.socket.readyState !== WebSocket.OPEN)
      return fail(res, 503, '工作空间已离线');
    if (peer.probes.size >= 4) return fail(res, 429, '正在测量，请稍后重试');

    const nonce = randomUUID();
    const cancel = () => finish('cancel');
    const timer = setTimeout(() => finish('timeout'), WORKSPACE_PING_TIMEOUT_MS);
    const finish = (result: ProbeResult) => {
      const rttMs = performance.now() - started;
      if (!peer.probes.delete(nonce)) return;
      clearTimeout(timer);
      res.off('close', cancel);
      if (result === 'cancel' || res.destroyed) return;
      if (this.closed) return fail(res, 503, '服务正在停止');
      const identity = this.auth.authenticate(req.token!);
      if (!identity) return fail(res, 401, '登录已过期，请重新登录');
      if (identity.user.role !== 'admin') return fail(res, 403, '此操作需要管理员权限');
      if (result === 'offline' || !peer.ready || this.peers.get(id) !== peer || peer.socket.readyState !== WebSocket.OPEN)
        return fail(res, 503, '工作空间已断开');
      if (result === 'failed') return fail(res, 502, '测量失败');
      if (result === 'timeout' || rttMs >= WORKSPACE_PING_TIMEOUT_MS) return fail(res, 504, '测量超时');
      res.json({ connectionId: peer.connectionId, rttMs } satisfies WorkspaceLatency);
    };
    peer.probes.set(nonce, finish);
    res.once('close', cancel);
    const started = performance.now();
    try {
      peer.socket.ping(nonce, false, (error) => {
        if (error) finish('failed');
      });
    } catch {
      finish('failed');
    }
  }
  install(app: Express, maintenance?: ServerMaintenance['snapshot']) {
    app.get('/api/workspaces', (req, res) =>
      res.json({
        workspaces: this.list(req.identity?.user.role === 'admin'),
        serverBuildCommitAt: buildCommitAt,
        ...(req.identity?.user.role === 'admin' && maintenance?.()),
      }),
    );
    app.post('/api/workspaces', admin, (req, res) => {
      const parsed = nameSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, '请输入 1–80 字符的工作空间名称');
      try {
        res.status(201).json(this.store.create(parsed.data.name));
      } catch (error) {
        fail(res, 409, (error as Error).message);
      }
    });
    app.patch('/api/workspaces/:workspace', admin, sendOperation((req) => {
      const parsed = nameSchema.safeParse(req.body);
      if (!parsed.success) throw new OperationError('工作空间名称无效', 400);
      return this.renameWorkspace(String(req.params.workspace), parsed.data.name);
    }));
    app.get('/api/workspaces/:workspace/connection-key', admin, (req, res) => {
      const id = String(req.params.workspace);
      if (id === 'local') return fail(res, 409, '本机工作空间密钥由一体启动配置管理');
      const key = this.store.key(id);
      if (!key) return fail(res, 404, '找不到工作空间');
      res.json({ key });
    });
    app.post('/api/workspaces/:workspace/rotate-key', admin, (req, res) => {
      const id = String(req.params.workspace);
      if (id === 'local') return fail(res, 409, '本机工作空间密钥由一体启动配置管理');
      const key = this.store.rotate(id);
      if (!key) return fail(res, 404, '找不到工作空间');
      this.disconnect(id);
      res.json({ key });
    });
    app.post('/api/workspaces/:workspace/update', admin, sendOperation((req) =>
      this.requestClientUpdate(String(req.params.workspace), { identity: req.identity!, ip: req.ip || '' }),
      202,
    ));
    app.delete('/api/workspaces/:workspace', admin, (req, res) => {
      const id = String(req.params.workspace);
      if (id === 'local') return fail(res, 409, '本机工作空间由一体启动配置管理');
      if (!this.store.remove(id)) return fail(res, 404, '找不到工作空间');
      this.clientUpdates.delete(id);
      this.notifications.forgetWorkspace(id);
      this.disconnect(id);
      res.status(204).end();
    });
    app.get('/api/workspaces/:workspace/latency', admin, (req, res) => this.measureLatency(req, res));
    app.use('/api/workspaces/:workspace', (req, res) => {
      void this.proxy(req, res);
    });
  }
  private async proxy(req: Request, res: Response) {
    const id = String(req.params.workspace),
      peer = this.peers.get(id);
    if (!this.store.get(id)) return fail(res, 404, '找不到工作空间');
    if (!peer?.ready) return fail(res, 503, '工作空间已离线，等待 client 重新连接');
    const route = '/api' + req.url;
    const pathname = route.split('?')[0];
    if (
      !workspacePath(req.method, route) ||
      isLarkApprovalsPath(pathname) ||
      mainNodeInternalRoute(pathname) ||
      /^\/api\/sessions\/(?:main-node\/execution-(?:counts|targets|turns)|[A-Za-z0-9_-]+\/(?:main-node-(?:executions|execution-target)|turns\/[A-Za-z0-9_-]+))$/i.test(pathname)
    )
      return fail(res, 404, '工作空间接口不存在');
    if (!mayAccessRoute(req.identity!, req.method, route))
      return fail(res, 403, '此操作需要管理员权限');
    const upload = req.method === 'POST' && pathname === '/api/uploads';
    const binary = !!req.is('application/octet-stream');
    if (binary && !upload) return fail(res, 415, '二进制内容仅支持附件上传');
    const threadId = req.method === 'GET' && /^\/api\/sessions\/([^/]+)$/.exec(pathname)?.[1];
    if (threadId && validId(threadId)) {
      const query = sessionDetailQuery.safeParse(req.query);
      if (query.success && !query.data.turnId) {
        const page = this.recentSessions.read(id, threadId, query.data.before, query.data.limit ?? 70);
        if (page) {
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('X-Codex-Monitor-Detail', 'recent');
          return res.json(page);
        }
      }
    }
    if (peer.pending.size >= MAX_REQUESTS) return fail(res, 429, '工作空间请求过多，请稍后重试');
    const userId = req.identity!.user.id;
    if (upload) {
      const release = this.acquireUpload(userId);
      if (!release) return fail(res, 429, '同时上传的附件过多');
      // Capacity covers buffering, tunnel delivery and the client's response.
      res.once('close', release);
    }
    try {
      let body = Buffer.alloc(0);
      if (binary) {
        const chunks: Buffer[] = [];
        let size = 0;
        if (Number(req.headers['content-length']) > MAX_BODY)
          return fail(res, 413, `单个附件不能超过 ${MAX_BODY / 1024 ** 2} MB`);
        req.setTimeout(120000, () => req.destroy());
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_BODY) return fail(res, 413, `单个附件不能超过 ${MAX_BODY / 1024 ** 2} MB`);
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      } else if (req.body !== undefined) body = Buffer.from(JSON.stringify(req.body));
      if (res.destroyed) return;
      const stream = route.split('?')[0] === '/api/stream';
      const sink: ResponseSink = {
        start: (status, headers) => {
          res.status(status);
          for (const name of ['content-type', 'content-disposition', 'retry-after'])
            if (headers[name]) res.setHeader(name, headers[name]);
          if (stream) res.setHeader('X-Accel-Buffering', 'no');
          res.flushHeaders();
        },
        write: (chunk) => res.write(chunk),
        finish: (status, error) => {
          if (res.destroyed) return;
          if (status && !res.headersSent) fail(res, status, error!);
          else if (status && !stream) res.destroy();
          else res.end();
        },
        unauthorized: stream ? () => res.write('event: unauthorized\ndata: {}\n\n') : undefined,
      };
      const token = req.token!;
      const connection = this.openRequest(peer, () => this.auth.authenticate(token), sink, 120000);
      if (!connection) return;
      const { request, cancel } = connection;
      // compression forwards drain listeners to Gzip; res.once cannot remove them there.
      // One listener per response also prevents repeated chunks retaining old callbacks.
      res.on('drain', () => {
        const ack = request.drainAck;
        request.drainAck = undefined;
        ack?.();
      });
      res.on('close', () => cancel());
      const headers: Record<string, string> = {};
      for (const name of ['content-type', 'x-upload-type'])
        if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
      await this.sendRequest(peer, connection, {
        method: req.method as WorkspaceRequest['method'], path: route, headers,
      }, body, binary);
    } catch {
      if (!res.headersSent && !res.destroyed)
        fail(res, 400, '请求传输失败，请重新连接后查询原操作回执');
    }
  }
  close() {
    this.closed = true;
    this.recentSessions.clear();
    clearInterval(this.timer);
    clearInterval(this.authorizationTimer);
    for (const peer of this.peers.values()) {
      for (const finish of peer.probes.values()) finish('offline');
      for (const policy of peer.notificationPolicies.values()) policy.done();
      peer.socket.terminate();
    }
    this.wss.close();
  }
}
