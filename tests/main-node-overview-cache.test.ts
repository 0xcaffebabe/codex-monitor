import assert from 'node:assert/strict';
import test from 'node:test';
import { OverviewProgressCache } from '../server/workspaces/overview-progress.js';

test('overview progress is scoped, monotonic, bounded and not refreshed by placeholders', () => {
  const cache = new OverviewProgressCache();
  const earlier = cache.begin('device', 'node');
  const later = cache.begin('device', 'node');
  const latest = { text: '有效进展', occurredAt: 100 };
  assert.equal(earlier.read('thread'), undefined);
  assert.equal(earlier.update('thread', { text: '会话仍在执行', occurredAt: 200 }), undefined);
  assert.deepEqual(later.update('thread', latest), latest);
  assert.equal(cache.begin('viewer', 'node').read('thread'), undefined);
  assert.equal(cache.begin('device', 'other').read('thread'), undefined);
  assert.equal(earlier.read('other'), undefined);
  for (const invalid of [undefined, { text: ' ', occurredAt: 150 }, { text: '会话仍在执行', occurredAt: 200 },
    { text: '旧消息', occurredAt: 90 }]) {
    assert.deepEqual(cache.begin('device', 'node').update('thread', invalid), latest);
  }
  assert.deepEqual(earlier.update('thread', { text: '迟到的同一时刻', occurredAt: 100 }), latest);
  assert.deepEqual(earlier.update('thread', { text: '迟到且时钟超前', occurredAt: 150 }), latest);
  const changed = { text: '更新进展', occurredAt: 101 };
  assert.deepEqual(cache.begin('device', 'node').update('thread', changed), changed);
  earlier.forget('thread');
  assert.deepEqual(later.read('thread'), changed);
  for (let index = 0; index < 256; index++) later.update(String(index), latest);
  assert.equal(later.read('thread'), undefined);
  assert.ok(later.read('255'));
  cache.expire(performance.now() + 600001);
  assert.equal(later.read('255'), undefined);
  later.update('thread', latest);
  cache.forgetWorkspace('node');
  assert.equal(later.read('thread'), undefined);
});
