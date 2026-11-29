import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import type { LarkNowSession } from '../src/types.js';
import { LarkNow } from '../server/notifications/lark-now.js';

type CardElement = {
  text?: { content: string };
  behaviors?: { value: object }[];
};
type Card = { header: { title: { content: string } }; body: { elements: CardElement[] } };

test('Lark now merges pages, pauses for drafts and backs off after offline or rate-limit errors', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const now = new LarkNow();
  const authorization = new AbortController();
  let visible!: Card;
  let patches = 0, reads = 0, patchAttempts = 0;
  let online = true, throttle = false, authorized = true, activity = '最新动态';
  const session = (rank: number): LarkNowSession => ({
    id: randomUUID(), title: '会话 ' + rank, project: '项目', status: 'running', updatedAt: 90_000 - rank,
  });
  const workspaces = [Array.from({ length: 6 }, (_, i) => session(i * 2 + 1)),
    Array.from({ length: 4 }, (_, i) => session(i * 2 + 2))];
  const button = (label: string) =>
    visible.body.elements.find(({ text }) => text?.content === label)?.behaviors?.[0].value;
  const titles = () => visible.body.elements.flatMap(({ text }) =>
    text?.content.startsWith('会话 ') ? [text.content.split('\n')[0]] : []);
  const click = async (label: string) => {
    const value = button(label);
    assert.ok(value, label);
    await now.handle({
      action: { tag: 'button', value }, messageId: 'om_card', eventId: randomUUID(),
      chatId: 'oc_private', openId: 'ou_owner',
    });
    await setImmediate();
  };
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  try {
    await now.open({ messageId: 'om_now', chatId: 'oc_private', senderId: 'ou_owner' }, {
      workspaces: () => workspaces.map((_sessions, id) => ({ id: String(id), name: 'PC ' + id, online, readable: online })),
      read: async (id, request) => {
        const sessions = workspaces[Number(id)];
        if (request.kind === 'list')
          return { kind: 'list', sessions: sessions.slice(request.offset, request.offset + 6), total: sessions.length };
        reads++;
        return { kind: 'detail', session: sessions.find(({ id }) => id === request.sessionId)!,
          activity: [{ kind: 'assistant', timestamp: 100_000, text: activity }] };
      },
      update: async (id, payload) => {
        assert.equal(id, 'om_card');
        patchAttempts++;
        if (throttle) throw new Error('429');
        visible = payload as Card;
        patches++;
      },
      submit: async () => { throw new Error('unexpected submission'); },
      authorized: () => authorized, publicUrl: '', signal: authorization.signal,
    }, async (payload) => {
      visible = payload as Card;
      return 'om_card';
    });
    assert.deepEqual(titles(), ['会话 1', '会话 2', '会话 3', '会话 4', '会话 5', '会话 6']);
    await click('下一页');
    assert.deepEqual(titles(), ['会话 7', '会话 8', '会话 9', '会话 11']);
    await click('上一页');
    assert.equal(titles()[0], '会话 1');
    await click('详情');
    assert.equal(visible.header.title.content, '会话 1');
    online = false;
    await tick(5000);
    assert.match(JSON.stringify(visible), /已离线.*最新动态/);
    online = true;
    await tick(9999);
    assert.equal(reads, 1);
    await tick(1);
    assert.equal(reads, 2);
    assert.doesNotMatch(JSON.stringify(visible), /已离线/);
    const stable = patches;
    await tick(5000);
    assert.equal(patches, stable);
    activity = '更新后的动态';
    throttle = true;
    await tick(5000);
    await tick(10000);
    assert.equal(patchAttempts, stable + 2);
    throttle = false;
    await tick(19999);
    assert.equal(patchAttempts, stable + 2);
    await tick(1);
    assert.match(JSON.stringify(visible), /更新后的动态/);
    await click('追加消息');
    const editing = reads;
    await tick(60000);
    assert.equal(reads, editing);
    await click('取消追加');
    assert.equal(reads, editing + 1);
    authorized = false;
    await tick(5000);
    assert.equal(reads, editing + 1);
  } finally {
    authorization.abort();
    await now.close();
  }
});
