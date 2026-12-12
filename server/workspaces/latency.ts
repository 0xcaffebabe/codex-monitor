import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { z } from 'zod';
import type { WorkspaceAuth } from '../authorization.js';
import { fail } from '../http/access.js';
import {
  WORKSPACE_PING_LIMIT_MS, WORKSPACE_PING_TIMEOUT_MS,
  type WorkspaceLatency, type WorkspaceProbe,
} from '../../src/workspaces.js';

type ProbeResult = 'pong' | 'offline' | 'timeout' | 'failed' | 'cancel';
export type LatencyPeer = {
  connectionId: string;
  ready: boolean;
  socket: WebSocket;
  resources: { receivedAt: number; reporting?: WorkspaceProbe['reporting'] } | null;
  probes: Map<string, (result: ProbeResult) => void>;
};

function probe(
  peer: LatencyPeer, streaming: boolean, publish: (sample: WorkspaceProbe) => void,
) {
  const { socket, connectionId, probes } = peer;
  if (!peer.ready || socket.readyState !== WebSocket.OPEN) {
    publish({ connectionId, state: 'offline' });
    return;
  }
  if (probes.size >= 4) {
    publish({ connectionId, state: 'busy' });
    return;
  }
  const nonce = randomUUID();
  const bufferedBytes = socket.bufferedAmount;
  let writeMs: number | undefined;
  const limit = streaming ? WORKSPACE_PING_LIMIT_MS : WORKSPACE_PING_TIMEOUT_MS;
  const sample = (state: WorkspaceProbe['state'], elapsedMs: number) => publish({
    connectionId, state, elapsedMs, writeMs, bufferedBytes,
    resourceAgeMs: peer.resources ? Math.max(0, Date.now() - peer.resources.receivedAt) : undefined,
    reporting: peer.resources?.reporting,
  });
  const slow = streaming ? setTimeout(() => {
    sample('slow', performance.now() - started);
  }, WORKSPACE_PING_TIMEOUT_MS) : undefined;
  const deadline = setTimeout(() => finish('timeout'), limit);
  const finish = (result: ProbeResult) => {
    const elapsed = performance.now() - started;
    if (!probes.delete(nonce)) return;
    clearTimeout(slow);
    clearTimeout(deadline);
    if (result === 'cancel') return;
    if (!peer.ready || socket.readyState !== WebSocket.OPEN) return sample('offline', elapsed);
    sample(result === 'pong' && elapsed >= limit ? 'timeout' : result, elapsed);
  };
  probes.set(nonce, finish);
  const started = performance.now();
  try {
    socket.ping(nonce, false, (error) => {
      if (error) finish('failed');
      else writeMs = performance.now() - started;
    });
  } catch {
    finish('failed');
  }
  return () => finish('cancel');
}

function denied(auth: WorkspaceAuth, req: Request) {
  const identity = auth.authenticate(req.token!);
  return !identity ? 401 : identity.user.role !== 'admin' ? 403 : undefined;
}

export function measureLatency(req: Request, res: Response, auth: WorkspaceAuth, peer?: LatencyPeer) {
  if (!peer) return fail(res, 503, '工作空间已离线');
  const cancel = probe(peer, false, (sample) => {
    if (res.destroyed) return;
    const status = denied(auth, req);
    if (status) return fail(res, status, '登录或权限已失效');
    if (sample.state === 'offline') return fail(res, 503, '工作空间已断开');
    if (sample.state === 'busy') return fail(res, 429, '正在测量，请稍后重试');
    if (sample.state === 'timeout') return res.status(504).json({ error: '测量超时', state: 'ws-timeout' });
    if (sample.state !== 'pong') return fail(res, 502, '测量失败');
    res.json({ connectionId: peer.connectionId, rttMs: sample.elapsedMs! } satisfies WorkspaceLatency);
  });
  if (cancel) res.once('close', cancel);
}

const selection = z.string().max(1850).transform((value) => value.split(','))
  .pipe(z.array(z.uuid()).min(1).max(50));

export function streamLatency(req: Request, res: Response, auth: WorkspaceAuth, peers: Iterable<LatencyPeer>) {
  const parsed = selection.safeParse(req.query.connections);
  if (!parsed.success) return fail(res, 400, '测量连接无效');
  const targets = new Set(parsed.data);
  const online = new Map(Array.from(peers, (peer) => [peer.connectionId, peer]));
  const cancellations: Array<() => void> = [];
  res.once('close', () => {
    for (const cancel of cancellations) cancel();
  });
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
  res.write('event: ready\ndata: {}\n\n');
  let remaining = targets.size;
  const publish = (result: WorkspaceProbe) => {
    if (res.writableEnded || res.destroyed) return;
    const status = denied(auth, req);
    if (status) {
      res.end(`event: ${status === 401 ? 'unauthorized' : 'forbidden'}\ndata: {}\n\n`);
      return;
    }
    res.write(`event: probe\ndata: ${JSON.stringify(result)}\n\n`);
    if (result.state !== 'slow' && --remaining === 0) res.end();
  };
  for (const connectionId of targets) {
    if (res.writableEnded || res.destroyed) break;
    const peer = online.get(connectionId);
    if (!peer) publish({ connectionId, state: 'offline' });
    else {
      const cancel = probe(peer, true, publish);
      if (cancel) cancellations.push(cancel);
    }
  }
}
