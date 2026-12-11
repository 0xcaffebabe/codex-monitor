import assert from 'node:assert/strict';
import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { MonitorClient } from '../server/client/connection.js';
import { readRecentSessions } from '../server/client/recent-sessions.js';
import { requestGuard } from '../server/http/security.js';
import { createMonitorServer } from '../server/server-app.js';
import { CodexSource } from '../server/source.js';
import {
  PROTOCOL_VERSION, connectionProof, readFrame, sendFrame, startClientChannel, startServerChannel, type Frame,
} from '../server/transport/protocol.js';
import {
  RECENT_SESSION_BYTES, RECENT_SESSION_INTERVAL_MS, RECENT_SESSION_WINDOW_MS, jsonBytes,
} from '../server/transport/recent-sessions.js';
import { RecentSessionCache } from '../server/workspaces/recent-sessions.js';
import type { SessionPage } from '../src/types.js';
import { fixture, ids } from './fixture.js';

test('the recent SQLite projection preserves positions of hidden rows, live updates and byte-trimmed history', async () => {
  const data = fixture();
  const source = new CodexSource(data.home);
  try {
    const now = Date.now();
    const insert = data.hist.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
    const add = (ordinal: number, item: object, at = now) =>
      insert.run(ids.modern, 'turn-1', 'row-' + ordinal, ordinal, at, JSON.stringify(item), at, null);
    add(10, { type: 'agentMessage', text: 'outside the time window' }, now - RECENT_SESSION_WINDOW_MS - 1);
    add(11, { type: 'agentMessage', text: 'large'.repeat(11_000) });
    add(12, { type: 'agentMessage', text: 'recent answer' });
    add(13, { type: 'reasoning', summary: [] }); // A raw record without a display event.
    add(15, { type: 'agentMessage', text: 'latest saved answer' });
    data.hist.prepare('INSERT INTO thread_realtime_items VALUES(?,?,?,?,?)')
      .run(ids.modern, 'row-12', 12, now, JSON.stringify({ type: 'agentMessage', text: 'live answer' }));
    const snapshots = await readRecentSessions(source, () => undefined, false, now);
    assert.equal(snapshots.length, 1);
    assert.ok(jsonBytes(snapshots[0]) <= RECENT_SESSION_BYTES);
    assert.deepEqual(snapshots[0].rows.map(({ ordinal }) => ordinal), [12, 13, 15]);
    const cache = new RecentSessionCache();
    cache.replace('remote', snapshots, performance.now() + 1000);
    const head = cache.read('remote', ids.modern, undefined, 2)!;
    assert.equal(head.before, 13);
    assert.deepEqual(head.events.map(({ text }) => text), ['latest saved answer', 'live answer']);
    const within = cache.read('remote', ids.modern, head.before!, 1)!;
    assert.equal(within.events[0].text, 'recent answer');
    assert.equal(within.before, 12);
    assert.equal(cache.read('remote', ids.modern, head.before!, 2), undefined);
    assert.equal(cache.read('remote', ids.modern, within.before!, 40), undefined);
    const older = await source.detail(ids.modern, within.before!, 40);
    assert.deepEqual(older?.events.slice(-2).map(({ id }) => id), ['row-10', 'row-11']);
    assert.equal(older?.before, null);
    cache.expire(performance.now() + 1000);
    assert.equal(cache.read('remote', ids.modern, undefined, 40), undefined);

    add(16, { type: 'agentMessage', text: '![file](data:image/png;base64,AAAB)' });
    assert.deepEqual(await readRecentSessions(source, () => undefined, false, now), []);
  } finally {
    source.close();
    data.close();
    rmSync(data.root, { recursive: true, force: true });
  }
});

test('JSONL reports reuse the projected index and the normal route continues before it', async () => {
  const data = fixture();
  const source = new CodexSource(data.home);
  try {
    const now = Date.now();
    const recent = new Date(now).toISOString();
    const earlier = new Date(now - RECENT_SESSION_WINDOW_MS - 1000).toISOString();
    const file = path.join(data.home, 'sessions', `rollout-${ids.legacy}.jsonl`);
    const message = (id: string, timestamp: string) => ({
      type: 'response_item', timestamp,
      payload: { type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text: id }] },
    });
    writeFileSync(file, [
      { type: 'event_msg', timestamp: earlier, payload: { type: 'task_started', turn_id: 'legacy-active' } },
      message('older', earlier), message('newer', recent), message('latest', recent),
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
    const report = (await readRecentSessions(source, () => undefined, false, now))
      .find(({ page }) => page.session.id === ids.legacy)!;
    assert.ok(report);
    const cache = new RecentSessionCache();
    cache.replace('legacy', [report], performance.now() + 1000);
    const head = cache.read('legacy', ids.legacy, undefined, 40)!;
    assert.equal(head.before, 1);
    assert.deepEqual(head.events.map(({ id }) => id), ['newer', 'latest']);
    const older = await source.detail(ids.legacy, head.before!, 40);
    assert.deepEqual(older?.events.map(({ id }) => id), ['older']);
  } finally {
    source.close();
    data.close();
    rmSync(data.root, { recursive: true, force: true });
  }
});

async function eventually<T>(read: () => Promise<T>, matches: (value: T) => boolean) {
  const deadline = performance.now() + 10_000;
  for (;;) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(performance.now() < deadline, 'timed out waiting for recent session state');
    await delay(50);
  }
}

async function startServer(t: TestContext, data: ReturnType<typeof fixture>) {
  const service = createMonitorServer({ ...data.config, dataDir: path.join(data.root, 'center') });
  const server = createServer(service.app);
  service.gateway.attach(server, requestGuard(data.config));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await service.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const owner = await service.auth.setup('owner', 'recent-session-password');
  const { token } = service.auth.issue(owner, 'test-device');
  return { service, base, token };
}

test('periodic encrypted reports isolate identical thread IDs and retire interrupted, ended and disconnected sessions', async (t) => {
  const fast = fixture();
  const slow = fixture();
  const shutdown: MonitorClient[] = [];
  t.after(async () => {
    await Promise.all(shutdown.map((client) => client.close()));
    fast.close();
    slow.close();
  });
  const { service, base, token } = await startServer(t, fast);
  t.after(() => {
    for (const data of [fast, slow]) rmSync(data.root, { recursive: true, force: true });
  });
  const start = async (name: string, data: ReturnType<typeof fixture>) => {
    data.append(name);
    const { workspace, key } = service.gateway.store.create(name);
    const client = await MonitorClient.start({
      config: { ...data.config, desktopAutoStart: false }, serverUrl: base, workspaceId: workspace.id, key,
    });
    shutdown.push(client);
    return { workspace, client };
  };
  const a = await start('endpoint A', fast);
  const b = await start('endpoint B', slow);
  const route = (workspaceId: string, qs = '') => `${base}/api/workspaces/${workspaceId}/sessions/${ids.modern}${qs}`;
  const read = async (workspaceId: string, qs?: string) => {
    const response = await fetch(route(workspaceId, qs), { headers: { Authorization: `Bearer ${token}` } });
    return {
      status: response.status, recent: response.headers.get('x-codex-monitor-detail') === 'recent',
      page: response.ok ? await response.json() as SessionPage : undefined,
    };
  };
  const [pageA, pageB] = await Promise.all([
    eventually(() => read(a.workspace.id), (value) => value.recent),
    eventually(() => read(b.workspace.id), (value) => value.recent),
  ]);
  assert.equal(pageA.page?.events.at(-1)?.text, 'endpoint A');
  assert.equal(pageB.page?.events.at(-1)?.text, 'endpoint B');
  assert.equal((await fetch(route(a.workspace.id))).status, 401);
  assert.equal((await read(a.workspace.id, '?limit=not-an-integer')).status, 400);
  const exact = await read(a.workspace.id, '?turnId=turn-1');
  assert.equal(exact.recent, false);
  assert.equal(exact.page?.selectedTurn?.turnId, 'turn-1');

  slow.append('periodic update from B');
  const updated = await eventually(() => read(b.workspace.id), ({ recent, page }) =>
    recent && page?.events.at(-1)?.text === 'periodic update from B');
  assert.equal(updated.page?.session.status, 'running');
  const end = slow.hist.prepare('UPDATE thread_turns SET status=?,completed_at=? WHERE thread_id=? AND turn_id=?');
  const finish = (status: string, turn: string) => end.run(status, Math.floor(Date.now() / 1000), ids.modern, turn);
  finish('interrupted', 'turn-1');
  await eventually(() => read(b.workspace.id), ({ recent, page }) => !recent && page?.session.status === 'interrupted');
  assert.equal((await read(a.workspace.id)).recent, true);
  const now = Date.now();
  slow.hist.prepare('INSERT INTO thread_turns VALUES(?,?,2,?,?,NULL)')
    .run(ids.modern, 'turn-2', 'inProgress', Math.floor(now / 1000));
  slow.hist.prepare('INSERT INTO thread_items VALUES(?,?,?,200,?,?,?,NULL)')
    .run(ids.modern, 'turn-2', 'round-2', now, JSON.stringify({ type: 'agentMessage', text: 'new round' }), now);
  await eventually(() => read(b.workspace.id), ({ recent, page }) =>
    recent && page?.session.latestTurn === 'turn-2' && page.events.at(-1)?.id === 'round-2');
  finish('completed', 'turn-2');
  await eventually(() => read(b.workspace.id), ({ recent, page }) => !recent && page?.session.status === 'completed');
  await a.client.close();
  shutdown.splice(shutdown.indexOf(a.client), 1);
  await eventually(() => read(a.workspace.id), ({ recent, status }) => !recent && status === 503);
});

test('a delayed snapshot cannot revive a cleared session and older Client handshakes keep the passthrough', async (t) => {
  const data = fixture();
  const source = new CodexSource(data.home);
  const detail = (await readRecentSessions(source, () => undefined, false, Date.now()))[0];
  assert.ok(detail);
  const { service, base, token } = await startServer(t, data);
  t.after(() => {
    source.close();
    data.close();
    rmSync(data.root, { recursive: true, force: true });
  });
  const { events, ...page } = (await source.detail(ids.modern))!;
  const passthrough = Buffer.from(JSON.stringify({ ...page, events, session: { ...page.session, title: 'Client read' } }));
  async function connect(recentSessions?: true) {
    const { workspace, key } = service.gateway.store.create(recentSessions ? 'Current Client' : 'Older Client');
    const proof = connectionProof(key, workspace.id);
    const socket = new WebSocket(base.replace(/^http/, 'ws') + '/api/clients/connect?workspace=' + workspace.id,
      { headers: { Authorization: proof } });
    const welcome = new Promise<Extract<Frame, { type: 'welcome' }>>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('close', () => reject(new Error('Client disconnected before welcome')));
      socket.once('message', (raw) => {
        startClientChannel(socket, key, raw.toString(), proof);
        socket.on('message', (message) => {
          const frame = readFrame(socket, message);
          if (frame.type === 'welcome') resolve(frame);
          if (frame.type === 'notification-policy')
            void sendFrame(socket, { type: 'notification-policy-ack', revision: frame.policy.revision });
          if (frame.type === 'request') {
            const { id } = frame;
            void sendFrame(socket, { type: 'response', id, status: 200, headers: { 'content-type': 'application/json' } })
              .then(() => sendFrame(socket, { type: 'data', id, data: passthrough.toString('base64') }))
              .then(() => sendFrame(socket, { type: 'end', id }));
          }
        });
        void sendFrame(socket, {
          type: 'hello', version: PROTOCOL_VERSION, hostname: 'fixture', platform: 'darwin',
          capabilities: recentSessions ? { recentSessions } : {},
        }).catch(reject);
      });
    });
    const registration = await welcome;
    const read = async () => {
      const response = await fetch(`${base}/api/workspaces/${workspace.id}/sessions/${ids.modern}`, {
        headers: { Authorization: 'Bearer ' + token },
      });
      assert.equal(response.status, 200);
      return (await response.json() as SessionPage).session.title;
    };
    return { socket, registration, read, workspace };
  }
  const legacy = await connect();
  assert.equal(legacy.registration.capabilities?.recentSessions, undefined);
  assert.equal(await legacy.read(), 'Client read');
  const current = await connect(true);
  assert.equal(current.registration.capabilities?.recentSessions, true);
  await sendFrame(current.socket, { type: 'recent-sessions', sampledAfterMs: 10, sessions: [detail] });
  await eventually(current.read, (title) => title === detail.page.session.title);
  await sendFrame(current.socket, { type: 'recent-sessions', sampledAfterMs: 30, sessions: [] });
  await eventually(current.read, (title) => title === 'Client read');
  await sendFrame(current.socket, { type: 'recent-sessions', sampledAfterMs: 20, sessions: [detail] });
  // Ping and pong order the test after the preceding encrypted frame reached the server.
  const pong = once(current.socket, 'pong');
  current.socket.ping();
  await pong;
  assert.equal(await current.read(), 'Client read');
  assert.equal(await legacy.read(), 'Client read');
});

test('a new Client stays on the existing protocol with a Server that omits the welcome capability', async (t) => {
  const data = fixture();
  const key = Buffer.alloc(32, 17).toString('base64url');
  const workspaceId = ids.modern;
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer();
  const frames: Frame['type'][] = [];
  server.on('upgrade', (request, socket, head) => wss.handleUpgrade(request, socket, head, (peer) => {
    peer.on('message', (raw) => {
      const frame = readFrame(peer, raw);
      frames.push(frame.type);
      if (frame.type === 'hello') {
        assert.equal(frame.capabilities?.recentSessions, true);
        void sendFrame(peer, { type: 'welcome', workspaceId, version: PROTOCOL_VERSION, capabilities: {} });
      }
    });
    startServerChannel(peer, key, request.headers.authorization!);
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let client: MonitorClient | undefined;
  t.after(async () => {
    await client?.close();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    data.close();
    rmSync(data.root, { recursive: true, force: true });
  });
  client = await MonitorClient.start({
    config: { ...data.config, desktopAutoStart: false }, serverUrl: `http://127.0.0.1:${address.port}`, workspaceId, key,
  });
  await eventually(async () => client?.connected === true, Boolean);
  await delay(RECENT_SESSION_INTERVAL_MS + 100);
  assert.deepEqual(frames, ['hello']);
  assert.equal(client.connected, true);
});
