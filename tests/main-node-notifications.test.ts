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
  let ownership = new MainNodeOwnership('main', []);
  const tasks = new MainNodeTasks(db, waits, { notificationBatches: () => [], notificationOrigin: () => undefined },
    (workspaceId, sessionId) => {
      const manager = ownership.managerOf(sessionId);
      if (workspaceId === ownership.workspaceId && manager !== sessionId)
        return { workspaceId, projectId: 'fixture', sessionId: manager };
    });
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
  const historical = { workspaceId: 'main', requestId: randomUUID() };
  waits.begin(historical, receiver);
  assert.ok(tasks.begin({ ...original, turnId: randomUUID() }, historical));
  assert.ok(waits.recordDelivery(historical.workspaceId, { ...historical, sessionId: receiver, state: 'succeeded' }));
  assert.equal(tasks.isChildSession(historical.workspaceId, receiver), true);
  ownership = new MainNodeOwnership('main', [{ sourceId: original.sessionId, recipientId: receiver }]);
  assert.equal(tasks.isChildSession(historical.workspaceId, receiver), false);
  assert.equal(tasks.isChildSession(child.workspaceId, child.sessionId), true);
  const managed = managedDispatches(ownership, tasks.overviewDispatches('main', [original.sessionId, observer.sessionId]));
  assert.deepEqual(managed.map(({ parentId, managing }) => [parentId, managing]), [[receiver, true], [observer.sessionId, false]]);
  const notices: Array<[string, boolean, number]> = [];
  const drain = () => tasks.drain(({ event, result }) => { notices.push([event.sessionId, result.failed, result.issueCount]); });
  drain();
  assert.deepEqual(notices, [[observer.sessionId, false, 0]]);
  assert.ok(waits.recordOutcome(child.workspaceId, { ...child, status: 'failed', finishedAt: now + 1000 }));
  drain();
  assert.deepEqual(notices, [[observer.sessionId, false, 0], [original.sessionId, true, 1]]);
});

test('only confirmed child session addresses suppress turn ends, including watched turns without an exact binding', async (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY);
    INSERT INTO monitor_workspaces VALUES ('main'), ('worker'), ('standalone');`);
  const waits = new TurnWaits(db, () => 'online');
  const tasks = new MainNodeTasks(db, waits, { notificationBatches: () => [], notificationOrigin: () => undefined });
  const cards: string[] = [];
  const service = new NotificationService(db, 60_000, async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.includes('/auth/'))
      return Response.json({ code: 0, tenant_access_token: 'fixture', expire: 7200 });
    assert.equal(pathname, '/open-apis/im/v1/messages');
    cards.push(JSON.parse(String(init?.body)).content);
    return Response.json({ code: 0, data: { message_id: 'om_' + cards.length, chat_id: 'oc_fixture' } });
  });
  service.turnWaits = waits;
  service.mainNodeTasks = tasks;
  t.after(async () => { await service.close(); waits.close(); db.close(); });
  await service.configure({
    enabled: true, completionMode: 'watched', appId: 'cli_fixture', appSecret: 'fixture',
    replyOpenIds: ['ou_fixture'], publicUrl: 'https://monitor.example.invalid/',
  });

  const worker = { id: 'worker', name: 'Execution workspace' };
  const standalone = { id: 'standalone', name: 'Independent workspace' };
  const sessionId = randomUUID();
  const origin = { workspaceId: 'main', sessionId, turnId: randomUUID() };
  const child = { workspaceId: worker.id, requestId: randomUUID() };
  const self = { ...child, workspaceId: standalone.id };
  waits.begin(child, sessionId);
  waits.begin(self, sessionId);
  assert.ok(tasks.begin(origin, child));
  assert.ok(tasks.begin({ ...origin, workspaceId: standalone.id }, self));
  const at = Date.now();
  for (const { id } of [worker, standalone]) service.store.watch(id, sessionId, true, at);
  const end = () => ({ sessionId, turnId: randomUUID(), title: 'Fixture', project: 'Fixture', occurredAt: at });
  const prior = { ...end(), kind: 'session.completed', summary: '排队时的独立轮次' } as const;
  const completed = { ...end(), kind: 'session.completed', summary: '已确认归属的成功轮次' } as const;
  const failed = { ...end(), kind: 'session.failed' } as const;
  const interrupted = { ...end(), kind: 'session.interrupted' } as const;
  const receive = (workspace: typeof worker, report: Partial<NotificationReport>) => {
    assert.ok(service.receive(workspace, {
      revision: service.policy().revision, events: [], monitorError: '', ...report,
    }));
  };
  const key = (workspace: typeof worker, event: BrowserTurnEnd) => `${workspace.id}:${event.sessionId}:${event.turnId}`;
  receive(worker, { events: [prior], turnWait: { receipts: [{ ...child, sessionId, state: 'queued' }] } });
  await service.poll();
  assert.ok(service.completions.pendingId(key(worker, prior)));
  assert.equal(cards.length, 1);
  assert.match(cards[0]!, /排队时的独立轮次/);

  receive(worker, { events: [completed], turnWait: { receipts: [{ ...child, sessionId, state: 'succeeded' }] } });
  assert.equal(waits.snapshot(child).sessionId, sessionId);
  assert.equal(waits.snapshot(child).turnId, undefined);
  const input: NotificationReport['events'][number] = {
    kind: 'session.input_required', sessionId, title: 'Fixture', project: 'Fixture', occurredAt: at,
    requestId: randomUUID(), questions: [{ title: '选择方案', options: ['方案 A', '方案 B'] }],
  };
  receive(worker, { completions: [failed, interrupted], events: [failed, input] });
  receive(worker, { events: [prior, completed, failed], completions: [interrupted] });
  await service.poll();
  assert.equal(cards.length, 2);
  assert.match(cards[1]!, /选择方案/);
  for (const [event, status] of [[completed, 'completed'], [failed, 'failed'], [interrupted, 'interrupted']] as const) {
    assert.equal(waits.outcome({ workspaceId: worker.id, sessionId, turnId: event.turnId })?.status, status);
    assert.equal(service.store.has(key(worker, event)), false);
    assert.equal(service.completions.pendingId(key(worker, event)), undefined);
  }

  // Another workspace can have the same session and turn IDs, including an actual self-dispatch.
  receive(standalone, { events: [completed, failed], turnWait: { receipts: [{
    ...self, sessionId, turnId: completed.turnId, state: 'succeeded',
  }] } });
  await service.poll();
  await service.poll();
  assert.ok(service.completions.pendingId(key(standalone, completed)));
  assert.ok(service.completions.pendingId(key(standalone, failed)));
  assert.equal(cards.length, 4);
});

test('a managed origin sends immediately and only the final continuation publishes a follow-up', async (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY); INSERT INTO monitor_workspaces VALUES ('main'), ('child')");
  const root = { workspaceId: 'main', sessionId: randomUUID(), turnId: randomUUID() };
  const resume = { workspaceId: 'main', sessionId: randomUUID(), turnId: randomUUID() };
  const blocked = { ...root, turnId: randomUUID() };
  const manager = { workspaceId: 'main', projectId: randomUUID(), sessionId: randomUUID() };
  const requestId = randomUUID();
  const blockedRequest = randomUUID();
  const work = { workspaceId: 'child', sessionId: randomUUID(), requestId: randomUUID(), turnId: randomUUID() };
  const workspace = { id: 'main', name: 'isolated Main Node' };
  const waits = new TurnWaits(db, () => 'online');
  const tasks = new MainNodeTasks(db, waits, {
    notificationBatches: ({ turnId }) => turnId === root.turnId ? [{
      state: 'ready', targets: [work],
      resumes: [
        { seq: 1, requestId: blockedRequest, reason: 'blocked', state: 'sent', sessionId: blocked.sessionId },
        { seq: 2, requestId, reason: 'all_terminal', state: 'unknown', sessionId: resume.sessionId },
      ],
    }] : [],
    notificationOrigin: (turn, id) =>
      (turn.sessionId === resume.sessionId && id === requestId) ||
      (turn.sessionId === blocked.sessionId && id === blockedRequest) ? root : undefined,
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
  const occurredAt = Date.now();
  service.store.watch(manager.workspaceId, manager.sessionId, true, occurredAt);
  const event = (turn: WorkspaceTurn, summary: string, at: number): TurnEndEvent => ({
    kind: 'session.completed', sessionId: turn.sessionId, turnId: turn.turnId,
    title: 'isolated turn', project: 'fixture', occurredAt: at, summary,
  });
  const notify = (events: TurnEndEvent[], receipts: TurnDelivery[] = []) => {
    assert.ok(service.receive(workspace, {
      revision: service.policy().revision, events, monitorError: '', turnWait: { receipts },
    }));
  };
  waits.begin(work, work.sessionId);
  waits.recordDelivery(work.workspaceId, { ...work, state: 'succeeded' });
  waits.begin({ workspaceId: 'main', requestId }, resume.sessionId);
  waits.begin({ workspaceId: 'main', requestId: blockedRequest }, blocked.sessionId);
  tasks.begin(root, work);
  const original = event(root, '原始主回复', occurredAt);
  const reminder = event(blocked, '仅供审批的续跑', occurredAt + 1000);
  const final = event(resume, '托管续跑最终回复', occurredAt + 3000);
  notify([original]);
  assert.ok(service.store.has(`main:${root.sessionId}:${root.turnId}`));
  await service.poll();
  assert.equal(service.completions.snapshot().notifications.length, 0);
  assert.equal(cards.length, 1);
  assert.match(cards[0]!, /原始主回复/);
  assert.ok(cards[0]!.includes('result=' + root.turnId));
  assert.ok(cards[0]!.includes('session=' + manager.sessionId));
  notify([reminder], [{ ...blocked, requestId: blockedRequest, state: 'succeeded' }]);
  await service.poll();
  assert.equal(service.completions.snapshot().notifications.length, 0);
  assert.equal(cards.length, 1);
  waits.recordOutcome(work.workspaceId, { ...work, status: 'completed', finishedAt: occurredAt + 2000 });
  notify([final], [{ ...resume, requestId, state: 'succeeded' }]);
  await service.poll();
  const notices = service.completions.snapshot().notifications;
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.sessionId, resume.sessionId);
  assert.deepEqual(notices[0]!.managingSession, manager);
  assert.equal(notices[0]!.mainNode?.turnId, resume.turnId);
  assert.deepEqual(notices[0]!.mainNode?.origin, { sessionId: root.sessionId, turnId: root.turnId });
  assert.equal(cards.length, 2);
  assert.match(cards[1]!, /托管续跑最终回复/);
  assert.ok(cards[1]!.includes('/main-node?workspace=main'));
  assert.ok(cards[1]!.includes('session=' + manager.sessionId));
  assert.ok(cards[1]!.includes('session=' + resume.sessionId));
  assert.ok(cards[1]!.includes('result=' + resume.turnId));
  assert.ok(cards[1]!.includes('session=' + root.sessionId));
  assert.ok(cards[1]!.includes('result=' + root.turnId));
  notify([final, original, reminder]);
  await service.poll();
  assert.equal(service.completions.snapshot().notifications.length, 1);
  assert.equal(cards.length, 2);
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
  service!.store.watch(main.id, parent.sessionId, true, occurredAt);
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
  const childKey = `${child.id}:${destination.sessionId}:${childEnd.turnId}`;
  const interrupted = {
    ...result(destination.sessionId, randomUUID()),
    kind: 'session.interrupted' as const,
  };
  delivery([], [childEnd]);
  assert.ok(service!.completions.pendingId(childKey));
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
  assert.equal(mainCards().length, 1);
  assert.equal(mainCards()[0]!.header.template, 'purple');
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
  assert.equal(mainCards().length, 1);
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
  send(child, { events: [childEnd] });
  assert.equal(service!.store.has(childKey), false);
  await service!.poll();
  assert.equal(summary().length, 1);
  const aggregate = summary()[0]!;
  assert.equal(aggregate.status, 'failed');
  assert.deepEqual(
    new Set(aggregate.mainNode?.issues.map(({ status }) => status)),
    new Set(['interrupted', 'cancelled']),
  );
  assert.equal(mainCards().length, 1);
  assert.equal(mainCards()[0]!.header.template, 'purple');
  assert.doesNotMatch(mainCards()[0]!.body.elements[0]!.content!, /中断|已取消/);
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

test('pre-upgrade origin reports enter Lark once using the original delivery identity and settings', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'monitor-main-node-lark-'));
  const file = path.join(dir, 'server.sqlite');
  const workspace = { id: 'main', name: 'Main Node' };
  const child = { workspaceId: 'child', sessionId: randomUUID(), turnId: randomUUID() };
  const otherChild = { ...child, sessionId: randomUUID(), turnId: randomUUID() };
  const cards: string[] = [];
  const managed = { notificationBatches: () => [], notificationOrigin: () => undefined };
  let db: DatabaseSync;
  let service: NotificationService;
  let waits: TurnWaits;
  let tasks: MainNodeTasks;
  const start = () => {
    db = new DatabaseSync(file);
    db.exec(`CREATE TABLE IF NOT EXISTS monitor_workspaces (id TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO monitor_workspaces VALUES ('main'), ('child');`);
    waits = new TurnWaits(db, () => 'online');
    tasks = new MainNodeTasks(db, waits, managed);
    service = new NotificationService(db, 60_000, async (url, init) => {
      if (new URL(String(url)).pathname.includes('/auth/'))
        return Response.json({ code: 0, tenant_access_token: 'fixture', expire: 7200 });
      cards.push(JSON.parse(String(init?.body)).content);
      return Response.json({ code: 0, data: { message_id: 'om_' + cards.length, chat_id: 'oc_fixture' } });
    });
    service.turnWaits = waits;
    service.mainNodeTasks = tasks;
  };
  const stop = async () => {
    await service.close();
    waits.close();
    db.close();
  };
  start();
  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await service!.configure({
    enabled: true, completionMode: 'watched', appId: 'cli_fixture', appSecret: 'fixture',
    replyOpenIds: ['ou_fixture'], publicUrl: 'https://monitor.example.invalid/',
  });
  const policy = service!.policy();
  const at = Date.now();
  const sessionId = randomUUID();
  const lateWatch = randomUUID();
  service!.store.watch(workspace.id, sessionId, true, policy.enabledAt);
  service!.store.watch(workspace.id, lateWatch, true, at + 1);
  const stage = (summary: string, options?: { at?: number; generation?: number; sessionId?: string }) => {
    const event = { kind: 'session.completed', title: '主会话', project: 'fixture', summary,
      turnId: randomUUID(), sessionId: options?.sessionId ?? sessionId, occurredAt: options?.at ?? at } as const;
    const request = { ...(event.sessionId === lateWatch ? otherChild : child), requestId: randomUUID() };
    waits!.begin(request, request.sessionId);
    tasks!.begin({ ...event, workspaceId: workspace.id }, request);
    waits!.recordDelivery(request.workspaceId, { ...request, state: 'succeeded' });
    waits!.recordOutcome(workspace.id, { ...event, status: 'completed', finishedAt: event.occurredAt });
    // Pre-upgrade rows carry both a browser event and a separate Lark payload.
    db!.prepare('INSERT INTO main_node_task_reports VALUES (?,?,?,?,?,?,?,?)').run(
      workspace.id, event.sessionId, event.turnId, event.turnId, workspace.name,
      JSON.stringify({ ...event, summary: '' }), JSON.stringify(event), options?.generation ?? policy.inputSince,
    );
    return event;
  };
  const fresh = stage('升级前暂存的原回复');
  const queued = stage('已进投递队列的回复');
  const sent = stage('已投递的回复');
  const uncertain = stage('上次发送结果待确认的回复');
  const linkedChild = stage('升级前暂存的子会话回复', { sessionId: randomUUID() });
  const link = { workspaceId: workspace.id, requestId: randomUUID() };
  waits!.begin(link, linkedChild.sessionId);
  tasks!.begin({ workspaceId: workspace.id, sessionId: randomUUID(), turnId: randomUUID() }, link);
  waits!.recordDelivery(workspace.id, { ...link, sessionId: linkedChild.sessionId, state: 'succeeded' });
  service!.store.watch(workspace.id, linkedChild.sessionId, true, policy.enabledAt);
  const stale = [
    stage('旧收件配置的回复', { generation: policy.inputSince - 1 }),
    stage('启用前的回复', { at: policy.enabledAt - 1 }),
    stage('关注前的回复', { sessionId: lateWatch }),
  ];
  const key = (event: TurnEndEvent) => `${workspace.id}:${event.sessionId}:${event.turnId}`;
  const queue = (event: typeof fresh) => service!.store.enqueue({
    ...event, key: key(event), workspaceId: workspace.id, workspaceName: workspace.name,
    message: event.summary,
  }, policy.revision)!;
  const queuedId = queue(queued);
  const sentId = queue(sent);
  const uncertainId = queue(uncertain);
  service!.store.start(sentId);
  service!.store.sent(sentId);
  service!.store.start(uncertainId);

  await stop();
  start();
  await service!.poll();
  await service!.poll();
  assert.equal(cards.length, 2);
  assert.ok(cards.some((card) => card.includes(fresh.summary) && card.includes('result=' + fresh.turnId)));
  assert.ok(cards.some((card) => card.includes(queued.summary)));
  assert.equal(service!.store.delivery(queuedId)?.status, 'sent');
  assert.equal(service!.store.delivery(queuedId)?.attempts, 1);
  assert.equal(service!.store.delivery(sentId)?.attempts, 1);
  assert.equal(service!.store.delivery(uncertainId)?.status, 'failed');
  assert.equal(service!.store.delivery(uncertainId)?.attempts, 1);
  assert.ok(stale.every((event) => !service!.store.has(key(event))));
  assert.equal(service!.store.has(key(linkedChild)), false);
  assert.ok(db!.prepare('SELECT 1 FROM main_node_task_results WHERE workspace_id=? AND session_id=? AND turn_id=?')
    .get(workspace.id, linkedChild.sessionId, linkedChild.turnId));
  assert.equal(service!.completions.snapshot().notifications.length, 0);
  assert.equal(db!.prepare('SELECT count(*) AS n FROM main_node_task_reports WHERE lark_event IS NOT NULL').get()?.n, 0);

  await stop();
  start();
  await service!.poll();
  waits!.recordOutcome(child.workspaceId, { ...child, status: 'completed', finishedAt: at + 1000 });
  assert.ok(service!.receive(workspace, {
    revision: policy.revision, events: [fresh, queued, sent, uncertain], monitorError: '',
  }));
  await service!.poll();
  assert.equal(cards.length, 2);
  assert.equal(service!.state().deliveries.length, 4);
  assert.ok(service!.completions.snapshot().notifications.some(({ mainNode }) => mainNode?.turnId === fresh.turnId));
});

test('a failed or interrupted linked origin queues its own failure while the execution is running', async (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY); INSERT INTO monitor_workspaces VALUES ('main'), ('child')");
  const waits = new TurnWaits(db, () => 'online');
  const tasks = new MainNodeTasks(db, waits, { notificationBatches: () => [], notificationOrigin: () => undefined });
  const service = new NotificationService(db, 60_000, async () => Response.json({ code: 0 }));
  service.turnWaits = waits;
  service.mainNodeTasks = tasks;
  t.after(async () => { await service.close(); waits.close(); db.close(); });
  await service.configure({
    enabled: true, completionMode: 'watched', appId: 'cli_fixture', appSecret: 'fixture',
    replyOpenIds: ['ou_fixture'], publicUrl: 'https://monitor.example.invalid/',
  });
  const workspace = { id: 'main', name: 'Fixture' };
  const origin = { workspaceId: workspace.id, sessionId: randomUUID() };
  const end = { title: '主会话', project: 'fixture', occurredAt: Date.now() };
  const failed = { ...end, sessionId: origin.sessionId, turnId: randomUUID(), kind: 'session.failed' } as const;
  const interrupted = { ...failed, turnId: randomUUID(), kind: 'session.interrupted' } as const;
  for (const { turnId } of [failed, interrupted]) {
    const target = { workspaceId: 'child', requestId: randomUUID() };
    waits.begin(target);
    tasks.begin({ ...origin, turnId }, target);
  }
  assert.ok(service.receive(workspace, {
    revision: service.policy().revision, events: [failed, failed],
    completions: [interrupted, { ...interrupted, sessionId: randomUUID(), turnId: randomUUID() }],
    monitorError: '',
  }));
  const deliveries = service.state().deliveries.map(({ id }) => service.store.delivery(id)!);
  assert.deepEqual(new Set(deliveries.map(({ turnId }) => turnId)), new Set([failed.turnId, interrupted.turnId]));
  assert.equal(deliveries.length, 2);
  for (const delivery of deliveries) {
    assert.equal(delivery.kind, 'session.failed');
    assert.equal(delivery.occurredAt, end.occurredAt);
    assert.match(delivery.message, /失败时间/);
    assert.ok(delivery.message.includes('result=' + delivery.turnId));
  }
  assert.equal(service.completions.snapshot().notifications.length, 0);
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
