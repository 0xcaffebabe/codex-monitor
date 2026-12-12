import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { createMonitorServer } from '../server/server-app.js';
import {
  connectionProof,
  PROTOCOL_VERSION,
  MAX_BODY,
  readFrame,
  sendFrame,
  startClientChannel,
  type Frame,
} from '../server/transport/protocol.js';

async function gatewayFixture(platform = 'test', capabilities?: Extract<Frame, { type: 'hello' }>['capabilities'], autoPong = true) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-gateway-'));
  const service = createMonitorServer({
    dataDir: root,
    codexHome: path.join(root, 'absent'),
    host: '127.0.0.1',
    port: 0,
    origins: [],
    sessionDays: 1,
    pollMs: 500,
    secure: false,
  });
  const server = createServer(service.app);
  service.gateway.attach(server, () => true);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const owner = await service.auth.setup('owner', 'gateway-test-password!');
  const headers = { Authorization: `Bearer ${service.auth.issue(owner, 'test').token}` };
  const workspace = service.gateway.store.create('test');
  const proof = connectionProof(workspace.key, workspace.workspace.id);
  const socket = new WebSocket(
    base.replace('http:', 'ws:') + '/api/clients/connect?workspace=' + workspace.workspace.id,
    { headers: { Authorization: proof }, autoPong },
  );
  const requests: Extract<Frame, { type: 'request' }>[] = [];
  const notificationReplies: Extract<Frame, { type: 'notification-reply' }>[] = [];
  let encrypted = false;
  let ready!: () => void;
  const connected = new Promise<void>((resolve, reject) => {
    ready = resolve;
    socket.once('close', () => reject(new Error('Client disconnected before welcome')));
  });
  socket.on('error', () => {});
  socket.on('message', (raw) => {
    if (!encrypted) {
      startClientChannel(socket, workspace.key, raw.toString(), proof);
      encrypted = true;
      void sendFrame(socket, {
        type: 'hello',
        version: PROTOCOL_VERSION,
        hostname: 'test',
        platform,
        capabilities,
      });
      return;
    }
    const frame = readFrame(socket, raw);
    if (frame.type === 'welcome') ready();
    if (frame.type === 'request') requests.push(frame);
    if (frame.type === 'notification-reply') {
      notificationReplies.push(frame);
      void sendFrame(socket, { type: 'notification-reply-result', id: frame.id, result: 'sent' });
    }
  });
  const fixture = {
    url: base + '/api/workspaces/' + workspace.workspace.id,
    headers,
    service,
    workspaceId: workspace.workspace.id,
    ownerId: owner.id,
    requests,
    notificationReplies,
    socket,
    async untilRequests(count: number) {
      const deadline = Date.now() + 3000;
      while (requests.length < count) {
        if (Date.now() > deadline) throw new Error('Missing tunneled request');
        await delay(10);
      }
    },
    async close() {
      if (socket.readyState !== WebSocket.CLOSED) {
        const closed = once(socket, 'close');
        socket.terminate();
        await closed;
      }
      await service.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
  try {
    await connected;
    return fixture;
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

test('workspace latency isolates concurrent pongs from heartbeats and rechecks access after waiting', async () => {
  const fixture = await gatewayFixture('legacy', undefined, false);
  const { service, url, socket, headers, ownerId } = fixture;
  const probe = () => fetch(url + '/latency', { headers, signal: AbortSignal.timeout(8000) });
  try {
    assert.equal((await fetch(url + '/latency')).status, 401);
    const [workspace] = service.gateway.list();
    assert.ok(workspace.connectionId);
    const next = async () => {
      const ping = once(socket, 'ping', { signal: AbortSignal.timeout(3000) });
      const response = probe();
      const [nonce] = await ping;
      return { nonce, response };
    };
    const first = await next();
    const second = await next();
    assert.notDeepEqual(first.nonce, second.nonce);
    socket.pong();
    socket.pong('unrelated');
    socket.pong(second.nonce);
    const result = await second.response;
    assert.equal(result.status, 200);
    const sample = await result.json();
    assert.equal(sample.connectionId, workspace.connectionId);
    assert.ok(Number.isFinite(sample.rttMs) && sample.rttMs >= 0);
    await delay(60);
    socket.pong(first.nonce);
    assert.ok((await (await first.response).json()).rttMs >= 50);
    const revoked = await next();
    service.auth.db.prepare("UPDATE users SET role='viewer' WHERE id=?").run(ownerId);
    socket.pong(revoked.nonce);
    assert.equal((await revoked.response).status, 403);
    assert.equal((await probe()).status, 403);
    assert.deepEqual(fixture.requests, []);
  } finally {
    await fixture.close();
  }
});

test('workspace latency bounds concurrent probes and frees slots on HTTP cancellation', async () => {
  const fixture = await gatewayFixture('legacy', undefined, false);
  const { url, socket, headers } = fixture;
  const controller = new AbortController();
  const probe = () => fetch(url + '/latency', { headers, signal: controller.signal });
  try {
    const pending = [];
    for (let index = 0; index < 4; index++) {
      const ping = once(socket, 'ping', { signal: AbortSignal.timeout(3000) });
      pending.push(assert.rejects(probe(), { name: 'AbortError' }));
      await ping;
    }
    assert.equal((await probe()).status, 429);
    controller.abort();
    await Promise.all(pending);
    socket.on('ping', (nonce) => socket.pong(nonce));
    const signal = AbortSignal.timeout(2000);
    let response: Response;
    do {
      await delay(20);
      response = await fetch(url + '/latency', { headers, signal });
    } while (response.status === 429);
    assert.equal(response.status, 200);
  } finally {
    controller.abort();
    await fixture.close();
  }
});

test('workspace probe stream distinguishes delayed matching pongs, missing pongs and revoked access', async () => {
  const fixture = await gatewayFixture('legacy', undefined, false);
  const { socket, service, url, headers } = fixture;
  const connection = service.gateway.list()[0].connectionId;
  const endpoint = new URL('/api/workspaces/latency/stream?connections=', url).href;
  const signal = AbortSignal.timeout(16000);
  const read = () => fetch(endpoint + connection, { headers, signal }).then((response) => response.text());
  try {
    assert.equal((await fetch(endpoint + connection)).status, 401);
    assert.equal((await fetch(endpoint + 'invalid', { headers })).status, 400);
    const ping = once(socket, 'ping', { signal });
    const delayed = read();
    const [nonce] = await ping;
    const missing = read();
    socket.pong();
    socket.pong('unrelated');
    await delay(5200);
    socket.pong(nonce);
    const response = await delayed;
    assert.match(response, /event: ready.*"state":"slow".*"state":"pong"/s);
    const sample = JSON.parse(response.trim().split('data: ').at(-1)!);
    assert.equal(sample.connectionId, connection);
    assert.ok(sample.elapsedMs >= 5100 && sample.writeMs < sample.elapsedMs);
    const timeout = await missing;
    assert.match(timeout, /"state":"slow".*"state":"timeout"/s);
    assert.doesNotMatch(timeout, /"state":"pong"/);
    const revoked = once(socket, 'ping', { signal });
    const pending = read();
    const [rejected] = await revoked;
    service.auth.db.prepare("UPDATE users SET role='viewer' WHERE id=?").run(fixture.ownerId);
    socket.pong(rejected);
    assert.match(await pending, /event: forbidden/);
    assert.deepEqual(fixture.requests, []);
  } finally {
    await fixture.close();
  }
});

test('gateway shutdown settles both streaming and legacy probes before closing the auth store', async () => {
  const fixture = await gatewayFixture('legacy', undefined, false);
  const { socket, service, url, headers } = fixture;
  const signal = AbortSignal.timeout(3000);
  try {
    const first = once(socket, 'ping', { signal });
    const legacy = fetch(url + '/latency', { headers, signal });
    await first;
    const second = once(socket, 'ping', { signal });
    const connection = service.gateway.list()[0].connectionId;
    const endpoint = new URL('/api/workspaces/latency/stream?connections=' + connection, url);
    const batch = fetch(endpoint, { headers, signal }).then((response) => response.text());
    await second;
    await service.close();
    assert.equal((await legacy).status, 503);
    assert.match(await batch, /"state":"offline"/);
  } finally {
    await fixture.close();
  }
});

test('workspace latency times out without closing the socket and discards late pongs after retry', async () => {
  const fixture = await gatewayFixture('legacy', undefined, false);
  const { url, socket, headers, service } = fixture;
  const probe = () => fetch(url + '/latency', { headers, signal: AbortSignal.timeout(8000) });
  try {
    const ping = once(socket, 'ping', { signal: AbortSignal.timeout(3000) });
    const initial = probe();
    const [late] = await ping;
    assert.equal((await initial).status, 504);
    const retryPing = once(socket, 'ping', { signal: AbortSignal.timeout(3000) });
    const retry = probe();
    await retryPing;
    socket.pong(late);
    socket.close();
    assert.equal((await retry).status, 503);
    assert.equal((await probe()).status, 503);
    assert.equal(service.gateway.list()[0].connectionId, undefined);
    assert.deepEqual(fixture.requests, []);
  } finally {
    await fixture.close();
  }
});

test('older Windows clients can connect after privacy work is removed', async () => {
  const capabilities = { clientUpdate: true, privacyWork: true };
  const f = await gatewayFixture('win32', capabilities);
  try {
    const [workspace] = f.service.gateway.list();
    assert.equal(workspace.online, true);
    assert.equal(workspace.clientUpdateSupported, true);
    assert.equal('privacyWorkEnabled' in workspace, false);
    assert.equal('privacyWorkSupported' in workspace, false);

    const response = await fetch(f.url + '/privacy-work', {
      method: 'PATCH',
      headers: { ...f.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 404);
  } finally {
    await f.close();
  }
});

test('older clients can receive default Lark replies but require an upgrade for desktop selection', async () => {
  const f = await gatewayFixture('test', { notificationReplies: true, notificationReplyFiles: true });
  try {
    const signal = AbortSignal.timeout(3000);
    const input = {
      workspaceId: f.workspaceId, sessionId: randomUUID(), userId: f.ownerId, requestId: randomUUID(),
      prompt: '继续会话', attachments: [], nextTurn: true, requireNextTurn: true as const,
    };
    assert.equal(await f.service.gateway.larkReplyDesktopChannel(f.workspaceId, input.sessionId, signal), false);
    assert.equal((await f.service.gateway.submitLarkReply({ ...input, channel: 'desktop' }, signal)).result, 'upgrade');
    assert.deepEqual(f.notificationReplies, []);
    assert.equal((await f.service.gateway.submitLarkReply(input, signal)).result, 'sent');
    assert.deepEqual(f.notificationReplies.map(({ channel, nextTurn }) => ({ channel, nextTurn })), [
      { channel: undefined, nextTurn: true },
    ]);
  } finally {
    await f.close();
  }
});

test('gateway rejects binary bodies outside uploads before forwarding or buffering them', async () => {
  const f = await gatewayFixture();
  try {
    for (const route of ['/sessions/example/messages', '/overview', '/uploads/example']) {
      const response = await fetch(f.url + route, {
        method: 'POST',
        headers: { ...f.headers, 'Content-Type': 'application/octet-stream' },
        body: Buffer.from('binary'),
        signal: AbortSignal.timeout(1000),
      });
      assert.equal(response.status, 415, route);
    }
    assert.equal(f.requests.length, 0);
  } finally {
    await f.close();
  }
});

test('gateway holds upload capacity until the client response finishes and releases it on cancel', async () => {
  const f = await gatewayFixture();
  const abort = new AbortController();
  const post = (name: string) =>
    fetch(f.url + '/uploads?name=' + name, {
      method: 'POST',
      headers: { ...f.headers, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('upload'),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
    });
  const pending: Promise<unknown>[] = [];
  try {
    pending.push(
      post('one').catch(() => {}),
      post('two').catch(() => {}),
    );
    await f.untilRequests(2);
    const third = await post('three');
    assert.equal(third.status, 429);
    await third.arrayBuffer();
    const id = f.requests[0].id;
    await sendFrame(f.socket, { type: 'response', id, status: 201, headers: {} });
    await sendFrame(f.socket, { type: 'end', id });
    await pending[0];
    pending.push(post('replacement').catch(() => {}));
    await f.untilRequests(3);
  } finally {
    abort.abort();
    await Promise.all(pending);
    await f.close();
  }
});

test('oversized chunked uploads receive a JSON 413 instead of a connection reset', async () => {
  const f = await gatewayFixture();
  try {
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = httpRequest(
        f.url + '/uploads?name=large',
        {
          method: 'POST',
          headers: { ...f.headers, 'Content-Type': 'application/octet-stream' },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode!, body }));
        },
      );
      request.on('error', reject);
      request.end(Buffer.alloc(MAX_BODY + 1));
    });
    assert.equal(response.status, 413);
    assert.match(JSON.parse(response.body).error, /20 MB/);
    assert.equal(f.requests.length, 0);
  } finally {
    await f.close();
  }
});
