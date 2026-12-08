import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { NotificationService } from '../server/notifications/service.js';
import { MainNodeTasks } from '../server/notifications/main-node-tasks.js';
import type {
  BrowserTurnEnd,
  NotificationReport,
  TurnEndEvent,
} from '../server/notifications/events.js';
import { TurnWaits } from '../server/turn-waits/service.js';
import type { TurnDelivery } from '../server/turn-waits/protocol.js';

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
