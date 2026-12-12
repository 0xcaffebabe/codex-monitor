import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import type { MainNodeMergeCandidate, MainNodeMergeReceipt, MainNodeTarget } from '../src/control-types.js';
import { AuthStore } from '../server/auth.js';
import { configFromEnv } from '../server/config.js';
import { installAccountApi } from '../server/http/account-api.js';
import { installMainNodeMergeRoutes } from '../server/http/main-node-merge-routes.js';
import { MainNodeHandoffs } from '../server/main-node-merge-delivery.js';
import { MainNodeMerges, MainNodeOwnership } from '../server/main-node-merge.js';
import { managedBindings, managedDispatches, managedExecutionLinks } from '../server/main-node-merge-executions.js';
import type { WorkspaceGateway } from '../server/workspaces/gateway.js';
import { ManagedTurnWaits } from '../server/turn-waits/managed.js';
import { TurnWaits } from '../server/turn-waits/service.js';
import type { MainNodeResumeInput } from '../server/turn-waits/managed-protocol.js';

const target: MainNodeTarget = {
  workspaceId: 'dispatch', projectId: randomUUID(), projectName: 'fixture',
  projectPath: '/fixture/main', revision: randomUUID(),
};
const response = (status: number, body: unknown = {}) => ({ status, body });

async function eventually<T>(check: () => T | undefined) {
  const deadline = Date.now() + 6500;
  do {
    const value = check();
    if (value !== undefined) return value;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail('timed out waiting for the isolated fixture');
}

test('merge API verifies the active device, routes, scope and racing requests, then recovers the same queue receipt', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'main-node-merge-api-'));
  const config = configFromEnv({ HOST: '127.0.0.1', MONITOR_DATA_DIR: root });
  const auth = new AuthStore(root);
  const user = await auth.setup('merge-fixture', randomUUID());
  const actor = auth.issue(user, 'isolated owner');
  const otherDevice = auth.issue(user, 'isolated second device');
  const viewerId = randomUUID();
  auth.db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run(viewerId, 'reader', 'unused', 'viewer', Date.now());
  const viewer = auth.issue({ id: viewerId, username: 'reader', role: 'viewer' }, 'fixture');
  const candidate = (title: string, fields: Partial<MainNodeMergeCandidate> = {}): MainNodeMergeCandidate => ({
    id: randomUUID(), title, cwd: target.projectPath, project: target.projectName, preview: 'fixture goal',
    status: 'running', updatedAt: Date.now(), archived: false, ...fields,
  });
  const receiver = candidate('接收会话');
  const another = candidate('接收备选');
  const source = candidate('来源进行中');
  const archived = candidate('来源归档', { archived: true });
  const outside = candidate('来源其他项目', { cwd: '/fixture/other' });
  const sub = candidate('来源内部子代理', { parentId: source.id });
  const sessions = [receiver, another, source, archived, outside, sub];
  let active = target;
  let exportUnavailable = false;
  let revokeOnUpload = false;
  let workersOnline = false;
  let handoffPostCount = 0;
  const attachments = new Map<string, string>();
  const clientReceipts = new Map<string, { requestId: string; threadId: string; state: string }>();
  const gateway: Pick<WorkspaceGateway, 'requestJson' | 'readChunk' | 'uploadAttachment' | 'supportsAttachmentRequests'> = {
    supportsAttachmentRequests: () => true,
    async requestJson(id, grant, method, route, body) {
      assert.equal(id, target.workspaceId);
      if (!grant()) return response(401);
      const url = new URL(route, 'http://fixture.invalid');
      if (route === '/api/control') return response(200, {
        available: true, projects: [{ id: active.projectId, name: active.projectName, path: active.projectPath }],
      });
      if (url.pathname === '/api/sessions') {
        assert.equal(url.searchParams.get('project'), target.projectPath);
        assert.equal(url.searchParams.get('subagents'), 'false');
        const q = url.searchParams.get('q') ?? '';
        return response(200, { hasMore: false, sessions: sessions.filter(({ id, title }) => id === q || title.includes(q)) });
      }
      if (route.startsWith('/api/control/requests/')) {
        if (!workersOnline) return response(503);
        const found = clientReceipts.get(route.split('/').at(-1)!);
        return found ? response(200, found) : response(404);
      }
      if (method === 'DELETE') {
        attachments.delete(route.split('/').at(-1)!);
        return response(204);
      }
      if (method === 'POST' && route === '/api/sessions/' + receiver.id + '/messages') {
        const input = body as { requestId: string; attachments: string[]; prompt: string; nextTurn: boolean };
        assert.equal(input.nextTurn, true);
        assert.match(input.prompt, /目标.*约束.*已完成.*下一步/);
        assert.match(attachments.get(input.attachments[0]!)!, /fixture milestone/);
        handoffPostCount++;
        clientReceipts.set(input.requestId, { requestId: input.requestId, threadId: receiver.id, state: 'queued' });
        return response(503); // lost acknowledgement after the durable Client receipt
      }
      const session = sessions.find(({ id }) => url.pathname === '/api/sessions/' + id);
      assert.ok(session, route);
      return response(200, { session });
    },
    async readChunk(workspace, grant, route) {
      assert.equal(workspace, target.workspaceId);
      assert.ok(grant());
      assert.ok(route.endsWith('/export'));
      if (exportUnavailable) return { error: response(503) };
      return { response: { status: 200, bytes: Buffer.from('# fixture milestone'), headers: {} } };
    },
    async uploadAttachment(_workspace, grant, { bytes }) {
      const identity = grant()!;
      const id = randomUUID();
      attachments.set(id, bytes.toString('utf8'));
      if (revokeOnUpload) auth.revoke(identity.user.id, identity.sessionId);
      return response(201, { id });
    },
  };
  const merges = new MainNodeMerges(auth.db);
  let worker: MainNodeHandoffs | undefined;
  const app = express();
  installAccountApi(app, auth, config);
  installMainNodeMergeRoutes(app, {
    auth, target: () => active, gateway, merges, checkResumes() {}, wake: () => worker?.wake(),
  });
  const http = createServer(app);
  http.listen(0, config.host);
  await once(http, 'listening');
  t.after(async () => {
    await worker?.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    auth.close();
    await rm(root, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + (http.address() as AddressInfo).port + '/api/main-node';
  const route = (id = receiver.id, revision = active.revision) => base + '/' + revision + '/sessions/' + id;
  const call = (url: string, body?: object, token = actor.token) => fetch(url, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
  });
  const input = (sourceId: string) => ({ requestId: randomUUID(), sourceId });
  assert.equal((await call(route() + '/merge-candidates', undefined, viewer.token)).status, 403);
  assert.equal((await call(route(receiver.id, randomUUID()) + '/merges', input(source.id))).status, 409);
  const found = await (await call(route() + '/merge-candidates?q=' + encodeURIComponent('来源'))).json();
  assert.deepEqual(found.candidates.map(({ id }: { id: string }) => id), [source.id, archived.id]);
  assert.equal((await call(route() + '/merges', { ...input(source.id), workspaceId: 'other' })).status, 400);
  assert.equal((await call(route() + '/merges', input(receiver.id))).status, 400);
  assert.equal((await call(route() + '/merges', input(sub.id))).status, 409);
  assert.equal((await call(route() + '/merges', input(outside.id))).status, 409);
  assert.equal((await call(route(archived.id) + '/merges', input(source.id))).status, 409);
  exportUnavailable = true;
  assert.equal((await call(route() + '/merges', input(source.id))).status, 503);
  assert.equal(merges.ownership(target).managerOf(source.id), source.id);
  exportUnavailable = false;
  revokeOnUpload = true;
  assert.equal((await call(route() + '/merges', input(source.id), otherDevice.token)).status, 403);
  assert.equal(merges.ownership(target).managerOf(source.id), source.id);
  revokeOnUpload = false;
  const merge = input(source.id);
  // Both requests are started. The selected source has only one managing session after the race.
  const first = call(route() + '/merges', merge);
  await eventually(() => attachments.size >= 2 ? true : undefined);
  const [accepted, conflict] = await Promise.all([first, call(route(another.id) + '/merges', input(source.id))]);
  assert.equal(accepted.status, 200);
  assert.equal(conflict.status, 409);
  const original = await accepted.json() as MainNodeMergeReceipt;
  assert.equal(original.delivery.state, 'pending');
  assert.equal(original.managerId, receiver.id);
  assert.deepEqual(await (await call(route() + '/merges', merge)).json(), original);
  assert.equal((await call(route() + '/merges', { ...merge, sourceId: archived.id })).status, 409);
  assert.equal((await call(route(source.id) + '/merges', input(receiver.id))).status, 409);
  assert.equal((await call(route(another.id) + '/merges', input(receiver.id))).status, 409);
  assert.equal(Number(auth.db.prepare("SELECT count(*) AS n FROM audit WHERE action='main_node_session_merged'").get()!.n), 1);

  workersOnline = true;
  worker = new MainNodeHandoffs(merges, () => active, gateway, 25);
  await eventually(() => clientReceipts.get(original.delivery.requestId));
  await worker.close();
  const restartedAuth = new AuthStore(root);
  try {
    const restarted = new MainNodeMerges(restartedAuth.db);
    active = { ...active, revision: randomUUID() };
    assert.equal(restarted.ownership(active).managerOf(source.id), receiver.id);
    assert.equal(restarted.ownership({ ...active, projectId: randomUUID() }).managerOf(source.id), source.id);
    worker = new MainNodeHandoffs(restarted, () => active, gateway, 25);
    const read = () => restarted.find(active, merge.requestId, actor.user.id)!;
    await eventually(() => read().deliveryState === 'queued' ? true : undefined);
    clientReceipts.get(original.delivery.requestId)!.state = 'succeeded';
    await eventually(() => read().deliveryState === 'succeeded' ? true : undefined);
    assert.equal(handoffPostCount, 1);
  } finally {
    await worker?.close();
    restartedAuth.close();
  }
});

test('projected children are deduplicated while original requests, addresses and turns remain independently queryable', () => {
  const [sourceId, recipientId, childId, requestId, originTurnId, childTurnId] = Array.from({ length: 6 }, () => randomUUID()) as
    [string, string, string, string, string, string];
  const ownership = new MainNodeOwnership(target.workspaceId, [{ sourceId, recipientId }]);
  const link = { workspaceId: 'runner', sessionId: childId, originTurnId, dispatchedAt: 1, dispatchCount: 1,
    dispatches: [{ requestId, originTurnId, dispatchedAt: 1 }] };
  const echo = { ...link, workspaceId: target.workspaceId, sessionId: sourceId };
  const verified = managedDispatches(ownership, [{
    parentId: sourceId, originTurnId,
    result: { workspaceId: 'runner', requestId, sessionId: childId, turnId: childTurnId, status: 'running', deliveryState: 'succeeded' },
  }]);
  assert.equal(verified[0]!.originSessionId, sourceId);
  const records = managedExecutionLinks(ownership, recipientId, new Map([
    [sourceId, [link, { ...link, workspaceId: 'replica' }]],
    [recipientId, [echo]],
  ]), verified);
  assert.deepEqual(records.map(({ workspaceId }) => workspaceId), ['runner', 'replica']);
  assert.equal(records[0]!.dispatchCount, 1);
  assert.deepEqual(records[0]!.dispatches, [{ requestId, originSessionId: sourceId, originTurnId, dispatchedAt: 1, turnId: childTurnId }]);
  assert.deepEqual(managedExecutionLinks(ownership, sourceId, new Map([[sourceId, [link]]]), []), []);
  const bindings = managedBindings(ownership, [sourceId, recipientId], {
    state: 'available', unresolved: {},
    counts: { [sourceId]: { count: 1, limited: false }, [recipientId]: { count: 2, limited: false } },
    targets: { [sourceId]: [['runner', childId]], [recipientId]: [['runner', childId], [target.workspaceId, sourceId]] },
  }, verified);
  assert.deepEqual(bindings.counts, {
    [sourceId]: { count: 0, limited: false }, [recipientId]: { count: 1, limited: false },
  });
});

test('an unresolved managed batch follows the new manager and an admitted continuation stays at its exact address', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'main-node-merge-managed-'));
  const auth = new AuthStore(root);
  const actor = auth.issue(await auth.setup('fixture', randomUUID()), 'fixture');
  const { db } = auth;
  db.exec("CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY); INSERT INTO monitor_workspaces VALUES ('dispatch'),('runner')");
  const merges = new MainNodeMerges(db);
  const waits = new TurnWaits(db, () => 'online');
  const sourceId = randomUUID(), recipientId = randomUUID(), nextId = randomUUID();
  const origin = { ...target, sessionId: sourceId, turnId: randomUUID(), credentialId: randomUUID() };
  const child = { workspaceId: 'runner', requestId: randomUUID(), sessionId: randomUUID(), turnId: randomUUID() };
  waits.begin(child, child.sessionId);
  waits.recordDelivery(child.workspaceId, { ...child, state: 'succeeded' });
  let response: 'retry' | 'queued' | 'sent' = 'retry';
  const submissions: MainNodeResumeInput[] = [];
  const managed = new ManagedTurnWaits(db, waits, {
    target: () => target,
    manager: (target, id) => merges.ownership(target).managerOf(id),
    identity: () => actor,
    reserve: () => true,
    deliver: async (_workspace, input) => { submissions.push(input); return { state: response }; },
  }, 500);
  t.after(async () => { await managed.close(); waits.close(); auth.close(); await rm(root, { recursive: true, force: true }); });
  const batchId = randomUUID();
  const batch = managed.register({ batchId, requests: [{ workspaceId: child.workspaceId, requestId: child.requestId }], condition: 'all' }, origin);
  assert.ok('state' in batch && batch.state === 'waiting');
  const transfer = (sourceId: string, recipientId: string) =>
    merges.commit(target, { sourceId, recipientId, requestId: randomUUID() },
      { identity: actor, ip: '' }, randomUUID(), (origins) => managed.assertMergeReady(target, origins));
  const handoff = transfer(sourceId, recipientId);
  merges.record(handoff, 'succeeded');
  waits.publish('runner', [{ ...child, kind: 'approval', id: 'fixture-approval' }]);
  await eventually(() => submissions[0]);
  const first = submissions[0]!;
  assert.equal(first.sessionId, recipientId);
  assert.equal(managed.status(batchId)!.origin.sessionId, sourceId);
  assert.equal(managed.status(batchId)!.origin.turnId, origin.turnId);
  assert.equal(managed.authorizeResume(target.workspaceId, sourceId, first.requestId, actor.user.id), false);
  assert.equal(managed.authorizeResume(target.workspaceId, recipientId, first.requestId, actor.user.id), true);
  assert.throws(() => transfer(recipientId, nextId), /正在核对投递/);
  response = 'queued';
  await eventually(() => managed.status(batchId)!.resumes.find(({ state }) => state === 'queued'));
  assert.throws(() => transfer(recipientId, nextId), /已排队/);
  waits.recordDelivery(target.workspaceId, {
    requestId: first.requestId, sessionId: recipientId, turnId: randomUUID(), state: 'succeeded',
  });
  transfer(recipientId, nextId);
  managed.stop({ ...origin, sessionId: recipientId });
  assert.equal(managed.status(batchId)?.state, 'waiting');
  const blockerRetries = submissions.length;
  response = 'sent';
  waits.recordOutcome(child.workspaceId, { ...child, status: 'completed', finishedAt: Date.now() });
  waits.publish(child.workspaceId, []);
  const final = await eventually(() => submissions.find(({ requestId }) => requestId !== first.requestId));
  assert.equal(final.sessionId, nextId);
  assert.equal(submissions.filter(({ requestId }) => requestId === first.requestId).length, blockerRetries);
  const transferred = randomUUID();
  managed.register({ batchId: transferred, requests: [{ workspaceId: child.workspaceId, requestId: child.requestId }], condition: 'all' }, origin);
  managed.stop({ ...origin, sessionId: recipientId });
  assert.equal(managed.status(transferred)?.state, 'ready');
  managed.stop({ ...origin, sessionId: nextId });
  assert.equal(managed.status(transferred)?.error, 'user_stopped');
  assert.equal(managed.status(batchId)?.resumes.at(-1)?.state, 'sent');
  assert.deepEqual(managed.status(batchId)!.results.map(({ sessionId, turnId, status }) => ({ sessionId, turnId, status })),
    [{ sessionId: child.sessionId, turnId: child.turnId, status: 'completed' }]);
});
