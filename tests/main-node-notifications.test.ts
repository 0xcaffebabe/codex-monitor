import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { MainNodeCompletion } from '../src/types.js';
import { NotificationService } from '../server/notifications/service.js';
import { MainNodeTasks } from '../server/notifications/main-node-tasks.js';
import { MainNodeOwnership } from '../server/main-node-merge.js';
import { managedDispatches } from '../server/main-node-merge-executions.js';
import type {
  BrowserTurnEnd,
  NotificationReport,
  TurnEndEvent,
} from '../server/notifications/events.js';
import type { ManagedTurnWaits } from '../server/turn-waits/managed.js';
import type { TurnDelivery, TurnWaitTarget, WorkspaceTurn } from '../server/turn-waits/protocol.js';
import { TurnWaits } from '../server/turn-waits/service.js';

test('only the original parent summarizes a shared execution outcome, and takeover moves management', (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY); INSERT INTO monitor_workspaces VALUES ('main'), ('worker')");
  const waits = new TurnWaits(db, () => 'online');
  const tasks = new MainNodeTasks(db, waits, { notificationBatches: () => [], notificationOrigin: () => undefined });
  t.after(() => { waits.close(); db.close(); });
  const original = { workspaceId: 'main', sessionId: randomUUID(), turnId: randomUUID() };
  const observer = { ...original, sessionId: randomUUID(), turnId: randomUUID() };
  const child = { workspaceId: 'worker', sessionId: randomUUID(), turnId: randomUUID() };
  const now = Date.now();
  for (const parent of [original, observer]) {
    const request = { ...child, requestId: randomUUID() };
    waits.begin(request, child.sessionId);
    assert.ok(tasks.begin(parent, request));
    assert.ok(waits.recordDelivery(child.workspaceId, { ...request, state: 'succeeded' }));
    assert.ok(waits.recordOutcome(parent.workspaceId, { ...parent, status: 'completed', finishedAt: now }));
    assert.ok(tasks.defer({ id: 'main', name: 'Fixture' }, {
      ...parent, kind: 'session.completed', title: 'Fixture', project: 'main', occurredAt: now, summary: '',
    }));
  }
  const onePage = tasks.overviewDispatches('main', [observer.sessionId]);
  assert.equal(onePage[0]?.managing, false);
  assert.equal(onePage[0]?.owner?.sessionId, original.sessionId);
  const receiver = randomUUID();
  const transfers = new MainNodeOwnership('main', [{ sourceId: original.sessionId, recipientId: receiver }]);
  const managed = managedDispatches(transfers, tasks.overviewDispatches('main', [original.sessionId, observer.sessionId]));
  assert.deepEqual(managed.map(({ parentId, managing }) => [parentId, managing]), [[receiver, true], [observer.sessionId, false]]);
  const notices: Array<[string, boolean, number]> = [];
  const drain = () => tasks.drain(({ event, result }) => { notices.push([event.sessionId, result.failed, result.issueCount]); });
  drain();
  assert.deepEqual(notices, [[observer.sessionId, false, 0]]);
  assert.ok(waits.recordOutcome(child.workspaceId, { ...child, status: 'failed', finishedAt: now + 1000 }));
  drain();
  assert.deepEqual(notices, [[observer.sessionId, false, 0], [original.sessionId, true, 1]]);
});

test('a migrated final continuation publishes one completion with separate managed and original addresses', async (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY); INSERT INTO monitor_workspaces VALUES ('main'), ('child')");
  const root = { workspaceId: 'main', sessionId: randomUUID(), turnId: randomUUID() };
  const resume = { workspaceId: 'main', sessionId: randomUUID(), turnId: randomUUID() };
  const manager = { workspaceId: 'main', projectId: randomUUID(), sessionId: randomUUID() };
  const requestId = randomUUID();
  const work = { workspaceId: 'child', sessionId: randomUUID(), requestId: randomUUID(), turnId: randomUUID() };
  const workspace = { id: 'main', name: 'isolated Main Node' };
  const waits = new TurnWaits(db, () => 'online');
  const tasks = new MainNodeTasks(db, waits, {
    notificationBatches: ({ turnId }) => turnId === root.turnId ? [{
      state: 'ready', targets: [work],
      resumes: [{ seq: 1, requestId, reason: 'all_terminal', state: 'unknown', sessionId: resume.sessionId }],
    }] : [],
    notificationOrigin: (turn, id) => turn.sessionId === resume.sessionId && id === requestId ? root : undefined,
  }, (_workspaceId, originId) => originId === root.sessionId ? manager : undefined);
  const cards: string[] = [];
  const service = new NotificationService(db, 60_000, async (url, init) => {
    if (new URL(String(url)).pathname.includes('/auth/'))
      return Response.json({ code: 0, tenant_access_token: 'isolated', expire: 7200 });
    cards.push(JSON.parse(String(init?.body)).content);
    return Response.json({ code: 0, data: { message_id: 'om_test', chat_id: 'oc_test' } });
  });
  service.turnWaits = waits;
  service.mainNodeTasks = tasks;
  service.completions.findManagingSession = tasks.managementAddress.bind(tasks);
  t.after(async () => { waits.close(); await service.close(); db.close(); });

  await service.configure({
    enabled: true, completionMode: 'watched', appId: 'cli_fixture', appSecret: 'fixture',
    replyOpenIds: ['ou_fixture'], publicUrl: 'https://monitor.example.invalid/',
  });
  service.store.watch(manager.workspaceId, manager.sessionId, true);
  const occurredAt = Date.now();
  const event = (turn: WorkspaceTurn): TurnEndEvent => ({
    kind: 'session.completed', sessionId: turn.sessionId, turnId: turn.turnId,
    title: 'isolated turn', project: 'fixture', occurredAt, summary: 'fixture only',
  });
  const notify = (events: TurnEndEvent[], receipts: TurnDelivery[] = []) => {
    assert.ok(service.receive(workspace, {
      revision: service.policy().revision, events, monitorError: '', turnWait: { receipts },
    }));
  };
  waits.begin(work, work.sessionId);
  waits.recordDelivery(work.workspaceId, { ...work, state: 'succeeded' });
  waits.begin({ workspaceId: 'main', requestId }, resume.sessionId);
  tasks.begin(root, work);
  notify([event(root)]);
  await service.poll();
  assert.equal(service.completions.snapshot().notifications.length, 0);
  waits.recordOutcome(work.workspaceId, { ...work, status: 'completed', finishedAt: occurredAt });
  notify([], [{ requestId, sessionId: resume.sessionId, state: 'unknown' }]);
  await service.poll();
  assert.equal(service.completions.snapshot().notifications.length, 0);
  assert.equal(cards.length, 0);
  notify([event(resume)], [{ ...resume, requestId, state: 'succeeded' }]);
  await service.poll();
  const notices = service.completions.snapshot().notifications;
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.sessionId, resume.sessionId);
  assert.deepEqual(notices[0]!.managingSession, manager);
  assert.equal(notices[0]!.mainNode?.turnId, resume.turnId);
  assert.deepEqual(notices[0]!.mainNode?.origin, { sessionId: root.sessionId, turnId: root.turnId });
  assert.equal(cards.length, 1);
  assert.ok(cards[0]!.includes('/main-node?workspace=main'));
  assert.ok(cards[0]!.includes('session=' + manager.sessionId));
  assert.ok(cards[0]!.includes('session=' + resume.sessionId));
  assert.ok(cards[0]!.includes('result=' + resume.turnId));
  assert.ok(cards[0]!.includes('session=' + root.sessionId));
  assert.ok(cards[0]!.includes('result=' + root.turnId));
  notify([event(resume), event(root)]);
  await service.poll();
  assert.equal(service.completions.snapshot().notifications.length, 1);
  assert.equal(cards.length, 1);
});

test('a staged Main Node result survives restart and out-of-order exact outcomes, interruptions and cancellation', async (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY);
    INSERT INTO monitor_workspaces VALUES ('main'), ('child');`);
  const online = new Set(['main', 'child']);
  const main = { id: 'main', name: 'Main Node' };
  const child = { id: 'child', name: 'Execution workspace' };
  const parent = { workspaceId: main.id, sessionId: randomUUID(), turnId: randomUUID() };
  const destination = { workspaceId: child.id, sessionId: randomUUID() };
  const cards: { header: { template: string }; body: { elements: { content?: string }[] } }[] = [];
  let service: NotificationService;
  let waits: TurnWaits;
  let tasks: MainNodeTasks;
  const start = () => {
    waits = new TurnWaits(db, (id) => (online.has(id) ? 'online' : 'offline'));
    tasks = new MainNodeTasks(db, waits, {
      notificationBatches: () => [],
      notificationOrigin: () => undefined,
    });
    service = new NotificationService(db, 60_000, async (url, init) => {
      if (new URL(String(url)).pathname.includes('/auth/'))
        return Response.json({ code: 0, tenant_access_token: 'test', expire: 7200 });
      cards.push(JSON.parse(JSON.parse(String(init?.body)).content));
      return Response.json({
        code: 0,
        data: { message_id: 'om_' + cards.length, chat_id: 'oc_fixture' },
      });
    });
    service.turnWaits = waits;
    service.mainNodeTasks = tasks;
  };
  const stop = async () => {
    waits.close();
    await service.close();
  };
  start();
  t.after(async () => {
    await stop();
    db.close();
  });
  const settings = {
    enabled: true,
    completionMode: 'watched' as const,
    appId: 'cli_fixture',
    appSecret: 'fixture',
    replyOpenIds: ['ou_fixture'],
    publicUrl: 'https://monitor.example.invalid/',
  };
  await service!.configure(settings);
  const occurredAt = Date.now();
  const result = (
    sessionId: string,
    turnId: string,
  ): Extract<TurnEndEvent, { kind: 'session.completed' }> => ({
    kind: 'session.completed',
    sessionId,
    turnId,
    title: sessionId === parent.sessionId ? '主会话' : '子会话',
    project: 'fixture',
    occurredAt,
    summary: 'fixture only',
  });
  const send = (workspace: typeof main, payload: Partial<NotificationReport>) => {
    assert.ok(
      service.receive(workspace, {
        revision: service.policy().revision,
        events: [],
        monitorError: '',
        ...payload,
      }),
    );
  };
  const children = [randomUUID(), randomUUID(), randomUUID()].map((requestId) => ({
    ...destination,
    requestId,
  }));
  for (const target of children) {
    waits!.begin(target, target.sessionId);
    tasks!.begin(parent, target);
  }
  const delivery = (receipts: TurnDelivery[], completions: BrowserTurnEnd[] = []) => {
    send(child, { completions, turnWait: { receipts } });
  };
  const parentEnd = result(parent.sessionId, parent.turnId);
  const childEnd = result(destination.sessionId, randomUUID());
  const interrupted = {
    ...result(destination.sessionId, randomUUID()),
    kind: 'session.interrupted' as const,
  };
  delivery([], [childEnd]);
  const independent = result(parent.sessionId, randomUUID());
  send(main, { completions: [independent], events: [parentEnd] });
  const summary = () =>
    service.completions.snapshot().notifications.filter(({ mainNode }) => mainNode);
  const mainCards = () =>
    cards.filter(({ body }) => body.elements[0]?.content?.includes('result=' + parent.turnId));
  await service!.poll();
  assert.equal(summary().length, 0);
  assert.ok(
    service!.completions.pendingId(main.id + ':' + parent.sessionId + ':' + independent.turnId),
  );
  assert.equal(mainCards().length, 0);
  delivery([
    { ...children[0]!, state: 'succeeded', turnCandidateId: childEnd.turnId },
    { ...children[1]!, state: 'unknown' },
    { ...children[2]!, state: 'queued' },
  ]);
  online.delete(child.id);
  await stop();
  start();
  await service!.poll();
  assert.equal(summary().length, 0);
  assert.equal(mainCards().length, 0);
  online.add(child.id);
  delivery(
    [
      { ...children[1]!, state: 'succeeded', turnCandidateId: interrupted.turnId },
      { ...children[2]!, state: 'cancelled' },
    ],
    [interrupted],
  );
  // Replayed observations and stale queue receipts must never downgrade the exact result.
  delivery([{ ...children[2]!, state: 'queued' }], [childEnd]);
  await service!.poll();
  assert.equal(summary().length, 1);
  const aggregate = summary()[0]!;
  assert.equal(aggregate.status, 'failed');
  assert.deepEqual(
    new Set(aggregate.mainNode?.issues.map(({ status }) => status)),
    new Set(['interrupted', 'cancelled']),
  );
  assert.equal(mainCards().length, 1);
  assert.equal(mainCards()[0]!.header.template, 'red');
  assert.match(mainCards()[0]!.body.elements[0]!.content!, /中断.*子会话/s);
  assert.match(mainCards()[0]!.body.elements[0]!.content!, /已取消/);
  await stop();
  start();
  assert.deepEqual(summary(), [aggregate]);
  const { generation } = service!.completions.snapshot();
  service!.completions.dismiss(generation, [aggregate.id]);
  send(main, { events: [parentEnd] });
  await service!.poll();
  assert.equal(summary().length, 0);
  assert.equal(mainCards().length, 1);
  await stop();
  start();
  assert.equal(summary().length, 0);
});

test('append retry evidence survives restart and late reports while retaining independent rejections', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'monitor-append-retries-'));
  const file = path.join(dir, 'server.sqlite');
  let db = new DatabaseSync(file);
  db.exec(`CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY);
    INSERT INTO monitor_workspaces VALUES ('main'), ('child');`);
  const managed = { notificationBatches: () => [], notificationOrigin: () => undefined };
  let waits = new TurnWaits(db, () => 'online');
  let tasks = new MainNodeTasks(db, waits, managed);
  t.after(() => {
    waits.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const parent = { workspaceId: 'main', sessionId: randomUUID(), turnId: randomUUID() };
  const other = { ...parent, turnId: randomUUID() };
  const workspaceId = 'child',
    sessionId = randomUUID(),
    turnId = randomUUID();
  const register = (digest?: string, origin = parent) => {
    const target = { workspaceId, requestId: randomUUID() };
    waits.begin(target, sessionId);
    assert.ok(
      tasks.begin(
        origin,
        target,
        digest ? { sessionId, messageDigest: digest.repeat(64) } : undefined,
      ),
    );
    return target;
  };
  const reject = ({ requestId }: { requestId: string }) =>
    waits.recordDelivery(workspaceId, {
      requestId,
      sessionId,
      state: 'failed',
    });
  const accept = ({ requestId }: { requestId: string }) =>
    waits.recordDelivery(workspaceId, {
      requestId,
      sessionId,
      turnCandidateId: turnId,
      state: 'succeeded',
    });
  const original = register('a');
  // A definitive reply was persisted before the Client's failed receipt arrived.
  tasks.reject(parent, original);
  const rejectedRetry = register('a');
  reject(rejectedRetry);
  const confirmedRetry = register('a');
  const legacy = register();
  reject(legacy);
  const concurrentFailure = register('b');
  const concurrentSuccess = register('b');
  const differentParent = register('c');
  reject(differentParent);
  const successElsewhere = register('c', other);
  const finishedAt = Date.now();
  waits.recordOutcome(workspaceId, { sessionId, turnId, status: 'completed', finishedAt });
  accept(concurrentSuccess);
  accept(successElsewhere);
  reject(concurrentFailure);
  waits.recordOutcome('main', { ...parent, status: 'completed', finishedAt });
  assert.ok(
    tasks.defer(
      { id: 'main', name: 'Fixture Main Node' },
      {
        sessionId: parent.sessionId,
        turnId: parent.turnId,
        title: 'Fixture Main Node',
        project: 'fixture',
        summary: '',
        occurredAt: finishedAt,
        kind: 'session.completed',
      },
    ),
  );
  const summaries: (MainNodeCompletion & { failed: boolean })[] = [];
  const drain = () =>
    tasks.drain(({ result }) => {
      summaries.push(result);
    });
  drain();
  assert.equal(summaries.length, 0);

  waits.close();
  db.close();
  db = new DatabaseSync(file);
  waits = new TurnWaits(db, () => 'online');
  tasks = new MainNodeTasks(db, waits, managed);
  accept(confirmedRetry);
  reject(original);
  accept(confirmedRetry);
  drain();
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]?.failed, true);
  assert.deepEqual(
    new Set(summaries[0]?.issues.map(({ requestId, status }) => [requestId, status])),
    new Set(
      [legacy, concurrentFailure, differentParent].map(({ requestId }) => [
        requestId,
        'delivery_failed',
      ]),
    ),
  );
  assert.equal(waits.snapshot(original).status, 'delivery_failed');
  assert.equal(waits.snapshot(rejectedRetry).status, 'delivery_failed');
  assert.equal(waits.snapshot(confirmedRetry).status, 'completed');
});

test('managed summaries retain failures selected across batches and exact executions started in a resume', (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY);
    INSERT INTO monitor_workspaces VALUES ('main'), ('child'), ('other');`);
  const waits = new TurnWaits(db, () => 'online');
  t.after(() => {
    waits.close();
    db.close();
  });
  const root = { workspaceId: 'main', sessionId: randomUUID(), turnId: randomUUID() };
  const resume = { ...root, turnId: randomUUID() };
  const final = { ...root, turnId: randomUUID() };
  const origins = new Map<string, WorkspaceTurn>();
  const batches = new Map<string, ReturnType<ManagedTurnWaits['notificationBatches']>>();
  const tasks = new MainNodeTasks(db, waits, {
    notificationBatches: ({ turnId }) => batches.get(turnId) ?? [],
    notificationOrigin: (_turn, requestId) => origins.get(requestId),
  });
  const oldSessionId = randomUUID();
  const begin = (origin: WorkspaceTurn, workspaceId: string, append = false) => {
    const target = { workspaceId, requestId: randomUUID() };
    waits.begin(target, append ? oldSessionId : undefined);
    tasks.begin(
      origin,
      target,
      append ? { sessionId: oldSessionId, messageDigest: 'a'.repeat(64) } : undefined,
    );
    return target;
  };
  const reject = (target: TurnWaitTarget) =>
    waits.recordDelivery(target.workspaceId, { requestId: target.requestId, state: 'failed' });
  const rejectedAppend = (origin: WorkspaceTurn, workspaceId = 'child') => {
    const target = begin(origin, workspaceId, true);
    reject(target);
    return target;
  };
  const displaced = rejectedAppend(root);
  const selectedOnRoot = rejectedAppend(root);
  const selectedOnResume = rejectedAppend(root);
  const otherWorkspace = rejectedAppend(root, 'other');
  const failedCreate = begin(root, 'child');
  reject(failedCreate);
  const created = begin(root, 'child');
  const laterAppend = rejectedAppend(root);
  const fromResume = rejectedAppend(resume);
  const execution = begin(resume, 'child');
  const createdTurn = { sessionId: randomUUID(), turnId: randomUUID() };
  const executedTurn = { sessionId: randomUUID(), turnId: randomUUID() };
  const finishedAt = Date.now();
  waits.recordDelivery('child', { ...created, ...createdTurn, state: 'succeeded' });
  waits.recordOutcome('child', { ...createdTurn, status: 'completed', finishedAt });
  waits.recordDelivery('child', { ...execution, ...executedTurn, state: 'succeeded' });

  const continuation = (origin: WorkspaceTurn, seq: number, next?: WorkspaceTurn) => {
    const requestId = randomUUID();
    waits.begin({ workspaceId: origin.workspaceId, requestId }, origin.sessionId);
    waits.recordDelivery(origin.workspaceId, {
      requestId,
      sessionId: origin.sessionId,
      turnId: next?.turnId,
      state: next ? 'succeeded' : 'failed',
    });
    origins.set(requestId, origin);
    return { seq, requestId, sessionId: origin.sessionId, reason: 'all_terminal', state: next ? 'sent' : 'failed' } as const;
  };
  batches.set(root.turnId, [
    { state: 'ready', targets: [created], resumes: [continuation(root, 1, resume)] },
    { state: 'ready', targets: [selectedOnRoot], resumes: [continuation(root, 2)] },
  ]);
  batches.set(resume.turnId, [
    {
      state: 'ready',
      targets: [selectedOnResume],
      resumes: [continuation(resume, 3, final)],
    },
  ]);
  for (const turn of [root, resume, final]) {
    waits.recordOutcome(turn.workspaceId, { ...turn, status: 'completed', finishedAt });
    assert.ok(
      tasks.defer(
        { id: turn.workspaceId, name: 'Main Node' },
        {
          ...turn,
          title: 'Main Node',
          project: 'fixture',
          summary: '',
          occurredAt: finishedAt,
          kind: 'session.completed',
        },
      ),
    );
  }
  const summaries: (MainNodeCompletion & { failed: boolean })[] = [];
  const drain = () =>
    tasks.drain(({ result }) => {
      summaries.push(result);
    });
  drain();
  assert.equal(summaries.length, 0);
  waits.recordOutcome('child', { ...executedTurn, status: 'failed', finishedAt });
  drain();
  assert.equal(summaries.length, 1);
  const [summary] = summaries;
  assert.equal(summary?.turnId, final.turnId);
  assert.equal(summary.failed, true);
  assert.equal(summary.resumeFailed, true);
  assert.equal(summary.issueCount, 7);
  assert.deepEqual(
    new Map(summary.issues.map(({ requestId, status }) => [requestId, status])),
    new Map([
      ...[
        selectedOnRoot,
        selectedOnResume,
        otherWorkspace,
        failedCreate,
        laterAppend,
        fromResume,
      ].map(({ requestId }) => [requestId, 'delivery_failed'] as const),
      [execution.requestId, 'failed'],
    ]),
  );
  assert.equal(
    summary.issues.find(({ requestId }) => requestId === execution.requestId)?.turnId,
    executedTurn.turnId,
  );
  assert.equal(waits.snapshot(displaced).status, 'delivery_failed');
});
