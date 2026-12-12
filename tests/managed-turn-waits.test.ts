import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ManagedTurnWaits } from '../server/turn-waits/managed.js';
import {
  mainNodeResumeRoute,
  type MainNodeResumeInput,
} from '../server/turn-waits/managed-protocol.js';
import { createResumeDelivery } from '../server/turn-waits/resume-delivery.js';
import { TurnWaits } from '../server/turn-waits/service.js';

async function until<T>(read: () => T | undefined) {
  const deadline = Date.now() + 7000;
  do {
    const value = read();
    if (value !== undefined) return value;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail('managed wait fixture timed out');
}

function fixture(t: TestContext, ownsTarget?: ConstructorParameters<typeof ManagedTurnWaits>[2]['ownsTarget']) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY);
    INSERT INTO monitor_workspaces VALUES ('main'), ('left'), ('right');`);
  const main = {
    workspaceId: 'main',
    projectId: randomUUID(),
    projectName: 'main',
    projectPath: '/test',
    revision: randomUUID(),
  };
  const origin = {
    ...main,
    sessionId: randomUUID(),
    turnId: randomUUID(),
    credentialId: randomUUID(),
  };
  const identity = {
    user: { id: randomUUID(), role: 'admin' as const, username: '#MCP' },
    sessionId: origin.credentialId,
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
  const children = ['left', 'right'].map((workspaceId) => ({
    workspaceId,
    requestId: randomUUID(),
    sessionId: randomUUID(),
    turnId: randomUUID(),
  }));
  const requests = children.map(({ workspaceId, requestId }) => ({ workspaceId, requestId }));
  const input = { batchId: randomUUID(), requests, condition: 'all' as const };
  const receipts = new Map<string, { requestId: string; threadId: string; state: string }>();
  const submissions: MainNodeResumeInput[] = [];
  const applied = new Map<string, MainNodeResumeInput>();
  const network = {
    online: true,
    lookup: undefined as (() => Promise<void>) | undefined,
    release: undefined as Promise<void> | undefined,
    response: 'sent' as 'sent' | 'queued' | 'lost_before' | 'lost_after' | 'unknown' | 'failed',
  };
  let revoked = false;
  const connection = (id: string) => (id === 'main' && !network.online ? 'offline' : 'online');
  let waits = new TurnWaits(db, connection);
  let managed: ManagedTurnWaits;
  const start = () => {
    managed = new ManagedTurnWaits(
      db,
      waits,
      {
        target: () => main,
        ownsTarget,
        identity: (id) => (!revoked && id === identity.sessionId ? identity : null),
        reserve: () => true,
        deliver: createResumeDelivery({
          turnWaitConnection: connection,
          async requestJson(_workspaceId, authorize, method, route, json) {
            const status = (code: number, body: unknown = null) => ({
              status: code,
              body,
              headers: {},
            });
            if (!authorize()) return status(401);
            if (method === 'GET') {
              await network.lookup?.();
              const receipt = receipts.get(route.split('/').at(-1)!);
              return receipt ? status(200, receipt) : status(404);
            }
            assert.equal(route, mainNodeResumeRoute);
            const request = json as MainNodeResumeInput;
            submissions.push(request);
            assert.equal(request.nextTurn, true);
            assert.equal(request.sessionId, origin.sessionId);
            assert.equal(
              managed.authorizeResume(
                'main',
                request.sessionId,
                request.requestId,
                identity.user.id,
              ),
              true,
            );
            assert.equal(
              managed.authorizeResume(
                'right',
                request.sessionId,
                request.requestId,
                identity.user.id,
              ),
              false,
            );
            assert.equal(
              managed.authorizeResume('main', randomUUID(), request.requestId, identity.user.id),
              false,
            );
            if (network.response === 'lost_before') return status(503);
            const state =
              network.response === 'sent'
                ? 'succeeded'
                : network.response === 'lost_after'
                  ? 'queued'
                  : network.response;
            applied.set(request.requestId, request);
            const receipt = { requestId: request.requestId, threadId: request.sessionId, state };
            receipts.set(request.requestId, receipt);
            await network.release;
            return network.response === 'lost_after' ? status(503) : status(200, receipt);
          },
        }),
      },
      500,
    );
  };
  start();
  const stop = async () => {
    await managed.close();
    waits.close();
  };
  t.after(async () => {
    await stop();
    db.close();
  });
  for (const child of children) {
    waits.begin(child);
    waits.recordDelivery(child.workspaceId, { ...child, state: 'succeeded' });
  }
  const event = (i: number, status: 'completed' | 'failed' | 'interrupted' = 'completed') => {
    const child = children[i]!;
    waits.recordOutcome(child.workspaceId, { ...child, status, finishedAt: Date.now() });
    waits.publish(child.workspaceId);
  };
  const block = (id?: string, kind: 'approval' | 'input' = 'approval') => {
    const child = children[0]!;
    waits.publish(child.workspaceId, id ? [{ ...child, kind, id }] : []);
  };
  const register = (update: Partial<typeof input> = {}) =>
    managed.register({ ...input, ...update }, origin);
  const snapshot = () => managed.status(input.batchId)!;
  return {
    input,
    origin,
    children,
    network,
    submissions,
    applied,
    receipts,
    register,
    snapshot,
    event,
    block,
    main,
    status: (id: string) => managed.status(id),
    interrupt: (turn = origin) => managed.stop(turn),
    permits: (id: string) => managed.authorizeResume('main', origin.sessionId, id, identity.user.id),
    report: (requestId: string, state: 'succeeded' | 'cancelled') => {
      waits.recordDelivery('main', { requestId, sessionId: origin.sessionId, state,
        ...(state === 'succeeded' && { turnId: randomUUID() }) });
      waits.publish('main');
    },
    revoke: () => {
      revoked = true;
    },
    restart: async () => {
      await stop();
      waits = new TurnWaits(db, connection);
      start();
    },
  };
}

test('stop retires queued blockers and a pending final in one batch, including after restart', async (t) => {
  const state = fixture(t);
  state.network.response = 'queued';
  state.register();
  state.block('approval');
  const blocker = await until(() => state.snapshot().resumes.find(({ state }) => state === 'queued'));
  state.block('question', 'input');
  state.event(0);
  state.event(1);
  assert.deepEqual(state.snapshot().resumes.map(({ state }) => state), ['queued', 'superseded', 'pending']);
  state.interrupt({ ...state.origin, workspaceId: 'left' });
  state.interrupt({ ...state.origin, sessionId: randomUUID() });
  assert.ok(state.permits(blocker.requestId));
  state.interrupt();
  assert.equal(state.permits(blocker.requestId), false);
  state.report(blocker.requestId, 'cancelled');
  assert.equal(state.snapshot().resumes[0]?.error, 'user_stopped');
  assert.equal(state.snapshot().error, 'user_stopped');
  assert.ok(state.snapshot().resumes.every(({ state }) => state === 'superseded'));
  await state.restart();
  assert.deepEqual(state.register(), state.snapshot());
  const late = state.register({ batchId: randomUUID() });
  assert.equal('code' in late && late.code, 'CONFLICT');
  state.origin.turnId = randomUUID();
  state.network.response = 'sent';
  const fresh = randomUUID();
  state.register({ batchId: fresh });
  await until(() => state.status(fresh)?.resumes.find(({ state }) => state === 'sent'));
  assert.equal(state.submissions.length, 2);
});

test('stop wins over late delivery responses and waiting origins from earlier turns', async (t) => {
  const state = fixture(t);
  const waiting = randomUUID();
  state.register({ batchId: waiting, requests: [state.input.requests[1]!] });
  state.origin.turnId = randomUUID();
  state.register({ requests: [state.input.requests[0]!] });
  let release!: () => void;
  state.network.release = new Promise<void>((resolve) => { release = resolve; });
  state.network.response = 'queued';
  state.event(0);
  const request = await until(() => state.submissions[0]);
  try {
    assert.ok(state.permits(request.requestId));
    state.interrupt();
    assert.equal(state.permits(request.requestId), false);
  } finally {
    release();
  }
  await delay(0);
  state.event(1);
  await state.restart();
  assert.equal(state.snapshot().resumes[0]?.state, 'superseded');
  assert.equal(state.status(waiting)?.state, 'cancelled');
  assert.deepEqual(state.status(waiting)?.resumes, []);
  assert.equal(state.submissions.length, 1);
  state.report(request.requestId, 'succeeded');
  assert.equal(state.snapshot().resumes[0]?.state, 'sent');
  assert.equal(state.snapshot().state, 'cancelled');
  assert.equal(state.permits(request.requestId), false);
});

test('stop preserves a confirmed final delivery before the next queue poll', async (t) => {
  const state = fixture(t);
  state.network.response = 'queued';
  state.event(0);
  state.event(1);
  state.register();
  const final = await until(() => state.snapshot().resumes.find(({ state }) => state === 'queued'));
  state.report(final.requestId, 'succeeded');
  state.interrupt({ ...state.origin, turnId: randomUUID() });
  assert.equal(state.snapshot().state, 'ready');
  assert.equal(state.snapshot().resumes[0]?.state, 'sent');
  assert.equal(state.permits(final.requestId), false);
});

test('stop during receipt lookup prevents a late 404 from triggering a resume POST', async (t) => {
  const state = fixture(t);
  state.event(0);
  state.event(1);
  let release: (() => void) | undefined;
  state.network.lookup = () => new Promise<void>((resolve) => { release = resolve; });
  state.register();
  const finishLookup = await until(() => release);
  state.interrupt();
  finishLookup();
  await delay(0);
  assert.equal(state.submissions.length, 0);
  assert.equal(state.snapshot().error, 'user_stopped');
});

test('managed waiting follows the current owner of a confirmed child turn', async (t) => {
  let owned = false;
  const state = fixture(t, () => owned);
  assert.deepEqual(state.register(), {
    code: 'INVALID_ARGUMENT',
    message: '该执行轮次由发起派发的主会话负责，当前会话可查看轮次。',
  });
  owned = true;
  assert.equal('state' in state.register(), true);
  state.block('owned-approval');
  await until(() => state.submissions[0]);
  owned = false;
  state.event(0);
  assert.equal(state.snapshot().error, 'not_execution_owner');
  assert.equal(state.submissions.length, 1);
});

test('managed batches latch an all-terminal result once and retry registration with the same targets in any order', async (t) => {
  const f = fixture(t);
  f.event(1, 'failed');
  assert.equal('state' in f.register() && f.snapshot().state, 'waiting');
  assert.equal(f.submissions.length, 0);
  f.event(0);
  const resumed = await until(() => f.snapshot().resumes.find(({ state }) => state === 'sent'));
  assert.equal(resumed.reason, 'all_terminal');
  assert.deepEqual(
    f.snapshot().results.map(({ status }) => status),
    ['completed', 'failed'],
  );
  const payload = JSON.parse(f.submissions[0]!.prompt.split('\n')[0]!);
  assert.deepEqual(payload.requests, f.input.requests);
  assert.equal(payload.requestId, resumed.requestId);
  f.event(0);
  assert.deepEqual(f.register({ requests: [...f.input.requests].reverse() }), f.snapshot());
  const conflicting = f.register({ requests: f.input.requests.slice(1) });
  assert.equal('code' in conflicting && conflicting.code, 'REQUEST_ID_CONFLICT');
  assert.equal(f.submissions.length, 1);
});

test('approval and input wake a waiting batch once per blocker, followed by one terminal summary', async (t) => {
  const f = fixture(t);
  f.register();
  f.block('same-approval');
  await until(() => f.snapshot().resumes.find(({ state }) => state === 'sent'));
  assert.equal(f.snapshot().state, 'waiting');
  assert.deepEqual(f.snapshot().results.map(({ status }) => status), ['blocked', 'running']);
  const [notice, instructions] = f.submissions[0]!.prompt.split('\n');
  assert.equal(JSON.parse(notice!).reason, 'blocked');
  assert.match(instructions!, /codex_monitor_get_turn_wait/);
  assert.match(instructions!, /sessionId、turnId 和 blocker\.kind 核对具体阻塞/);
  assert.match(instructions!, /分工、共享资源或交接冲突.*已有授权.*codex_monitor_append_message 分别通知.*逐一确认投递回执.*codex_monitor_get_request_receipt/);
  assert.match(instructions!, /确需用户审批或补充信息时.*原执行记录打开该会话/);
  assert.match(instructions!, /codex_monitor_read_turn.*汇总已完成结果.*独立完成.*原批次仍由 Server 托管/);
  assert.doesNotMatch(instructions!, /codex_monitor_wait_for_turns/);
  f.block();
  assert.deepEqual(f.snapshot().results.map(({ status }) => status), ['running', 'running']);
  assert.equal(f.snapshot().resumes.length, 1);
  await f.restart();
  f.block('same-approval');
  f.block('same-approval');
  assert.equal(f.snapshot().resumes.length, 1);
  f.block('new-question', 'input');
  await until(() => (f.snapshot().resumes[1]?.state === 'sent' ? true : undefined));
  f.block('new-question', 'input');
  f.event(0, 'interrupted');
  f.block('late-stale-blocker');
  assert.equal(f.snapshot().resumes.length, 2);
  f.event(1);
  await until(() =>
    f.snapshot().resumes.find(({ state, reason }) => state === 'sent' && reason === 'all_terminal'),
  );
  assert.deepEqual(
    f.snapshot().resumes.map(({ reason }) => reason),
    ['blocked', 'blocked', 'all_terminal'],
  );
  assert.equal(f.applied.size, 3);
});

test('already complete registration and offline parent survive a lost response and restart with the same resume ID', async (t) => {
  const f = fixture(t);
  f.event(0);
  f.event(1);
  f.network.online = false;
  assert.ok('state' in f.register() && f.snapshot().state === 'ready');
  const resumed = f.snapshot().resumes[0]!;
  await f.restart();
  assert.equal(f.snapshot().resumes[0]?.requestId, resumed.requestId);
  f.network.online = true;
  f.network.response = 'lost_before';
  await until(() => f.submissions[0]);
  assert.equal(f.applied.size, 0);
  f.network.response = 'lost_after';
  await f.restart();
  await until(() => f.applied.get(resumed.requestId));
  const accepted = f.applied.get(resumed.requestId)!;
  assert.deepEqual(f.submissions, [accepted, accepted]);
  f.network.online = false;
  await f.restart();
  f.network.online = true;
  const receipt = f.receipts.get(resumed.requestId)!;
  receipt.state = 'succeeded';
  assert.equal(
    (await until(() => f.snapshot().resumes.find(({ state }) => state === 'sent'))).requestId,
    resumed.requestId,
  );
  assert.equal(f.submissions.length, 2);
});

test('uncertain delivery is retained and a changed Main Node selection or revoked credential stops queued work', async (t) => {
  const f = fixture(t);
  f.event(0);
  f.event(1);
  f.network.response = 'unknown';
  f.register();
  await until(() => f.snapshot().resumes.find(({ state }) => state === 'unknown'));
  await f.restart();
  assert.equal(f.snapshot().resumes[0]?.error, 'delivery_unknown');
  assert.equal(f.applied.size, 1);

  f.network.online = false;
  const moved = randomUUID();
  assert.ok('state' in f.register({ batchId: moved }));
  f.main.revision = randomUUID();
  f.network.online = true;
  await until(() => (f.status(moved)?.error === 'main_node_changed' ? true : undefined));
  assert.equal(f.status(moved)?.state, 'cancelled');
  assert.equal(f.applied.size, 1);
  f.main.revision = f.origin.revision;
  f.network.online = false;
  const revoked = randomUUID();
  assert.ok('state' in f.register({ batchId: revoked }));
  f.revoke();
  await f.restart();
  await until(() => (f.status(revoked)?.error === 'credential_revoked' ? true : undefined));
  assert.equal(f.status(revoked)?.state, 'cancelled');
  assert.equal(f.applied.size, 1);
});
