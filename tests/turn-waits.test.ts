import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { TurnWaits } from '../server/turn-waits/service.js';

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY);
    INSERT INTO monitor_workspaces VALUES ('a'), ('b');`);
  const sessionId = randomUUID();
  const a = { workspaceId: 'a', requestId: randomUUID() };
  const b = { workspaceId: 'b', requestId: randomUUID() };
  const online = new Set(['a', 'b']);
  const createWaits = () => new TurnWaits(db, (id) => (online.has(id) ? 'online' : 'offline'));
  const waits = createWaits();
  waits.begin(a, sessionId);
  waits.begin(b);
  return { a, b, sessionId, waits, online, db, createWaits };
}

test('waits for exact turns across nodes and preserves results across restart and duplicate reports', async () => {
  const { a, b, sessionId, waits, db, createWaits } = setup();
  try {
    const previous = {
      sessionId,
      turnId: 'turn-one',
      status: 'completed',
      finishedAt: 10,
    } as const;
    assert.equal(waits.recordOutcome('a', previous), true);
    assert.equal(waits.recordOutcome('a', { ...previous, status: 'failed' }), false);
    waits.recordDelivery('a', { ...a, sessionId, state: 'queued' });
    waits.recordDelivery('b', { ...b, sessionId, turnId: 'turn-one', state: 'succeeded' });
    assert.equal(waits.snapshot(a).status, 'pending_delivery');
    assert.equal(waits.snapshot(b).status, 'running');
    const signal = new AbortController().signal;
    const any = waits.wait({ requests: [a, b], mode: 'any' }, signal)!;
    const all = waits.wait({ requests: [a, b] }, signal)!;
    // A turn can finish and reach Server before the queued request's delivery receipt.
    waits.recordOutcome('a', { ...previous, turnId: 'turn-two' });
    waits.publish('a');
    assert.equal(waits.snapshot(a).status, 'pending_delivery');
    waits.recordDelivery('a', { ...a, sessionId, turnId: 'turn-two', state: 'succeeded' });
    waits.publish('a');
    assert.deepEqual(
      (await any).results.map((result) => result.status),
      ['completed', 'running'],
    );
    assert.equal(
      waits.recordDelivery('a', { ...a, sessionId, turnId: 'turn-one', state: 'succeeded' }),
      false,
    );
    waits.recordOutcome('b', { ...previous, status: 'interrupted' });
    waits.publish('b');
    assert.deepEqual(
      (await all).results.map((result) => result.status),
      ['completed', 'interrupted'],
    );
    waits.close();
    const restarted = createWaits();
    const result = await restarted.wait({ requests: [a, b] }, signal)!;
    assert.equal(result.reason, 'condition_met');
    assert.deepEqual(
      result.results.map((item) => item.turnId),
      ['turn-two', 'turn-one'],
    );
    restarted.close();
  } finally {
    waits.close();
    db.close();
  }
});

test('distinguishes deadline, missing turn proof, failed delivery, blocked turns and offline nodes', async () => {
  const { a, b, sessionId, waits, online, db } = setup();
  try {
    const signal = new AbortController().signal;
    waits.recordDelivery('a', { ...a, sessionId, state: 'succeeded' });
    waits.recordDelivery('b', { ...b, sessionId, turnId: 'turn-two', state: 'succeeded' });
    waits.publish('b', [{ sessionId, turnId: 'turn-one', kind: 'approval', id: 'old-block' }]);
    const timeout = await waits.wait({ requests: [a, b], timeoutMs: 5 }, signal)!;
    assert.equal(timeout.reason, 'timed_out');
    assert.deepEqual(
      timeout.results.map((item) => item.status),
      ['delivery_unconfirmed', 'running'],
    );
    const blocked = waits.wait({ requests: [a, b] }, signal)!;
    waits.publish('b', [{ sessionId, turnId: 'turn-two', kind: 'input', id: 'question' }]);
    assert.deepEqual((await blocked).results[1]?.blocker, { kind: 'input', id: 'question' });
    waits.publish('b', []);
    const offline = waits.wait({ requests: [a, b] }, signal)!;
    online.delete('b');
    waits.disconnected('b');
    assert.equal((await offline).results[1]?.status, 'offline');
    const failed = { ...a, requestId: randomUUID() };
    const cancelled = { ...a, requestId: randomUUID() };
    waits.begin(failed);
    waits.begin(cancelled);
    waits.recordDelivery('a', { ...failed, state: 'failed' });
    waits.recordDelivery('a', { ...cancelled, state: 'cancelled' });
    const result = await waits.wait({ requests: [failed, cancelled] }, signal)!;
    assert.deepEqual(
      result.results.map((item) => item.status),
      ['delivery_failed', 'cancelled'],
    );
  } finally {
    waits.close();
    db.close();
  }
});

test('an exact blocker interrupts an all wait with the whole batch, including running and completed turns', async () => {
  const { a, b, sessionId, waits, db } = setup();
  try {
    const signal = new AbortController().signal;
    const child = { sessionId: randomUUID(), turnId: 'child-turn' };
    const completed = { ...a, requestId: randomUUID() };
    waits.begin(completed, sessionId);
    waits.recordDelivery('a', { ...a, sessionId, turnId: 'other-turn', state: 'succeeded' });
    waits.recordDelivery('a', {
      ...completed, sessionId, turnId: 'finished-turn', state: 'succeeded',
    });
    waits.recordOutcome('a', { sessionId, turnId: 'finished-turn', status: 'completed', finishedAt: 10 });
    waits.recordDelivery('b', { ...b, ...child, state: 'succeeded' });
    const input = { requests: [a, b, completed], mode: 'all' as const, timeoutMs: 100 };
    const pending = waits.wait(input, signal)!;
    waits.publish('b', [{ ...child, turnId: 'previous-turn', kind: 'approval', id: 'old' }]);
    waits.publish('b', [{ ...child, kind: 'approval', id: 'approve' }]);
    const assertBlocked = async (waiting: typeof pending, kind: 'approval' | 'input', id: string) => {
      const { reason, results } = await waiting;
      assert.equal(reason, 'condition_met');
      assert.deepEqual(results.map(({ status }) => status), ['running', 'blocked', 'completed']);
      assert.deepEqual(results[1], {
        ...b, ...child, status: 'blocked', deliveryState: 'succeeded', blocker: { kind, id },
      });
    };
    await assertBlocked(pending, 'approval', 'approve');

    waits.publish('b', [{ ...child, kind: 'input', id: 'question' }]);
    await assertBlocked(waits.wait(input, signal)!, 'input', 'question');

    waits.publish('b', []);
    const allFinished = waits.wait(input, signal)!;
    waits.recordOutcome('b', { ...child, status: 'completed', finishedAt: 20 });
    waits.publish('b');
    waits.recordOutcome('a', { sessionId, turnId: 'other-turn', status: 'completed', finishedAt: 30 });
    waits.publish('a');
    assert.deepEqual((await allFinished).results.map(({ status }) => status), [
      'completed', 'completed', 'completed',
    ]);
  } finally {
    waits.close();
    db.close();
  }
});

test('aborting a caller releases its subscription, capacity and recovery signal', async () => {
  const { a, waits, db } = setup();
  try {
    const abort = new AbortController();
    const signals: AbortSignal[] = [];
    const calls = Array.from({ length: 64 }, () =>
      waits
        .wait({ requests: [a] }, abort.signal, async (_result, signal) => {
          signals.push(signal);
        })!
        .catch((error: Error) => error.name),
    );
    assert.equal(waits.wait({ requests: [a] }, abort.signal), undefined);
    await Promise.resolve();
    abort.abort();
    assert.deepEqual(new Set(await Promise.all(calls)), new Set(['AbortError']));
    assert.equal(signals.length, 64);
    assert.ok(signals.every((signal) => signal.aborted));
    const deadline = await waits.wait(
      { requests: [a], timeoutMs: 1 },
      new AbortController().signal,
    )!;
    assert.equal(deadline.reason, 'timed_out');
  } finally {
    waits.close();
    db.close();
  }
});
