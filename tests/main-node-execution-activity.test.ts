import assert from 'node:assert/strict';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { CodexSource } from '../server/source.js';
import { MAIN_NODE_OVERVIEW_MARKDOWN_LIMIT, type MainNodeOverviewChild } from '../src/control-types.js';
import { matchesMainNodeChildFilter } from '../src/features/main-node/main-node-overview-model.js';
import { executionLog } from './execution-fixture.js';
import { fixture, ids } from './fixture.js';

test('overview child filters use session status regardless of the dispatched turn', () => {
  const child: MainNodeOverviewChild = {
    workspaceId: 'workspace', workspaceName: 'Test workspace', sessionId: ids.modern,
    binding: { state: 'turn', turnId: 'turn-1', managing: true }, target: { state: 'syncing' },
  };
  for (const status of ['completed', 'failed', 'interrupted'] as const) {
    const ended: MainNodeOverviewChild = { ...child,
      binding: { state: 'turn', turnId: 'turn-1', managing: true, activity: { status: 'running' } },
      target: { state: 'available', session: { title: 'Child', project: 'project', status } },
    };
    assert.equal(matchesMainNodeChildFilter(ended, 'running'), false);
    assert.equal(matchesMainNodeChildFilter(ended, 'ended'), true);
  }
  for (const kind of ['approval', 'input'] as const) {
    const blocked: MainNodeOverviewChild = { ...child, blocker: { kind },
      binding: { state: 'turn', turnId: 'turn-1', managing: true, activity: { status: 'completed' } },
      target: { state: 'available', session: { title: 'Child', project: 'project', status: 'running' } },
    };
    assert.equal(matchesMainNodeChildFilter(blocked, 'running'), true);
    assert.equal(matchesMainNodeChildFilter(blocked, 'ended'), false);
  }
  assert.equal(matchesMainNodeChildFilter(child, 'running'), false);
  assert.equal(matchesMainNodeChildFilter(child, 'ended'), false);
  assert.equal(matchesMainNodeChildFilter(child, 'all'), true);
  assert.equal(matchesMainNodeChildFilter({ ...child, matchesSearch: true }, 'running'), true);
  const offline: MainNodeOverviewChild = { ...child, target: { state: 'offline' },
    binding: { state: 'turn', turnId: 'turn-1', managing: true, activity: { status: 'running' } },
  };
  assert.equal(matchesMainNodeChildFilter(offline, 'running'), false);
});

test('a tools-only timeline block excludes earlier visible reasoning and raw tool data', async (t) => {
  const data = fixture();
  const source = new CodexSource(data.home);
  t.after(() => { source.close(); data.close(); rmSync(data.root, { recursive: true, force: true }); });
  const at = Date.now();
  data.hist.exec('DELETE FROM thread_items');
  const enter = data.hist.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?,?)');
  enter.run(ids.modern, 'turn-1', 'thought', 1, at, JSON.stringify({ type: 'reasoning', summary: ['Earlier summary'] }), null, null);
  enter.run(ids.modern, 'turn-1', 'comment', 2, at + 10, JSON.stringify({ type: 'agentMessage', text: 'Checkpoint', phase: 'commentary' }), null, null);
  enter.run(ids.modern, 'turn-1', 'tool', 3, at + 20,
    JSON.stringify({ type: 'commandExecution', command: 'RAW_FIXTURE_ARGUMENT', exitCode: 2 }), at + 20, at + 3000);
  const session = (await source.get(ids.modern))!;
  const result = await source.mainNodeExecutionTurn(session, 'turn-1', true, new AbortController().signal);
  assert.deepEqual(result?.latestProcess, { eventId: 'tool', tools: 1, reasoning: 0, failed: 1, running: false,
    timeRange: { startAt: at + 20, endAt: at + 3000 } });
  assert.ok(!JSON.stringify(result).includes('RAW_FIXTURE_ARGUMENT'));
});

test('overview tool calls preserve invocation times as activity continues in SQLite and JSONL', async (t) => {
  const data = fixture();
  const source = new CodexSource(data.home);
  t.after(() => { source.close(); data.close(); rmSync(data.root, { recursive: true, force: true }); });
  const signal = new AbortController().signal;
  const at = Date.now() - 10000;
  data.hist.exec('DELETE FROM thread_items');
  const insert = data.hist.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?,?)');
  insert.run(ids.modern, 'turn-1', 'tool', 1, at, JSON.stringify({ type: 'commandExecution' }), at + 100, at + 2000);
  for (let ordinal = 2; ordinal <= 66; ordinal++) {
    insert.run(ids.modern, 'turn-1', `later-${ordinal}`, ordinal, at + 3000 + ordinal,
      JSON.stringify({ type: 'reasoning', summary: ['Later thought'] }), null, null);
  }
  const modern = (await source.get(ids.modern))!;
  assert.deepEqual(await source.mainNodeLatestToolCall(modern, signal), { eventId: 'tool', occurredAt: at + 100 });

  const file = executionLog(data.home, ids.legacy);
  const record = (offset: number, type: string, payload: unknown) =>
    JSON.stringify({ timestamp: new Date(at + offset).toISOString(), type, payload }) + '\n';
  writeFileSync(file, [
    record(10, 'response_item', { type: 'function_call', call_id: 'invocation', name: 'fixture' }),
    record(20, 'response_item', { type: 'function_call_output', call_id: 'invocation' }),
    record(30, 'event_msg', { type: 'item_completed', item: { type: 'commandExecution', id: 'invocation' } }),
    message('commentary', 'Later progress', at + 40) + '\n',
    record(50, 'response_item', { type: 'reasoning', summary: ['Later thought'] }),
  ].join(''));
  const legacy = (await source.get(ids.legacy))!;
  assert.deepEqual(await source.mainNodeLatestToolCall(legacy, signal), { eventId: 'invocation', occurredAt: at + 10 });
  appendFileSync(file, record(70, 'event_msg', {
    type: 'item_completed', item: { type: 'commandExecution', id: 'explicit-start' }, started_at_ms: at + 60,
  }));
  assert.deepEqual(await source.mainNodeLatestToolCall(legacy, signal), { eventId: 'explicit-start', occurredAt: at + 60 });
  appendFileSync(file, record(80, 'event_msg', {
    type: 'item_completed', item: { type: 'commandExecution', id: 'unknown-start' },
  }));
  assert.deepEqual(await source.mainNodeLatestToolCall(legacy, signal), { eventId: 'unknown-start', occurredAt: undefined });
  writeFileSync(file, record(90, 'response_item', { type: 'reasoning', summary: ['Only reasoning'] }));
  assert.equal(await source.mainNodeLatestToolCall(legacy, signal), undefined);
});

function message(phase: string, text: string, at: number) {
  return JSON.stringify({
    type: 'response_item',
    timestamp: new Date(at).toISOString(),
    payload: {
      type: 'message',
      role: 'assistant',
      phase,
      content: [{ type: 'output_text', text }],
    },
  });
}

test('execution previews order persisted, realtime and rollout messages by occurrence time', async (t) => {
  const data = fixture();
  const source = new CodexSource(data.home);
  t.after(() => {
    source.close();
    data.close();
    rmSync(data.root, { recursive: true, force: true });
  });
  const at = Date.now();
  const addSaved = data.hist.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
  const addRealtime = data.hist.prepare('INSERT INTO thread_realtime_items VALUES(?,?,?,?,?)');
  const saved = (id: string, ordinal: number, when: number, item: object) =>
    addSaved.run(ids.modern, 'turn-1', id, ordinal, when, JSON.stringify(item), null, null);
  const live = (id: string, ordinal: number, when: number, item: object) =>
    addRealtime.run(ids.modern, id, ordinal, when, JSON.stringify(item));
  const read = async () =>
    (await source.mainNodeExecutionTarget(ids.modern, true, new AbortController().signal))
      ?.latestActivity;
  const commentary = { type: 'AgentMessage', phase: 'commentary' };
  saved('progress', 6, at, { ...commentary, text: '  正在检查。\n 已读项目。 ' });
  saved('older-final', 7, at - 1, {
    type: 'agent_message',
    phase: 'final_answer',
    text: 'Earlier final',
  });
  for (let ordinal = 8; ordinal < 158; ordinal++)
    saved(`tool-${ordinal}`, ordinal, at + ordinal, {
      type: 'commandExecution',
      arguments: 'TOOL_PAYLOAD',
    });
  saved('blank', 158, at + 500, { ...commentary, text: '\n\t  ' });
  saved('browser', 159, at + 600, {
    ...commentary,
    text: '::browser-complete{title="已打开浏览器"}',
  });
  saved('attachment', 160, at + 700, {
    ...commentary,
    content: [{ type: 'image', text: 'ATTACHMENT_PAYLOAD' }],
  });
  saved('unphased', 161, at + 800, { type: 'agentMessage', text: 'UNPHASED' });
  addSaved.run(ids.modern, 'turn-1', 'malformed', 162, at + 900, '{broken', null, null);
  addRealtime.run(
    ids.child,
    'other-session',
    200,
    at + 1000,
    JSON.stringify({ ...commentary, text: 'OTHER_SESSION' }),
  );
  assert.deepEqual(await read(), { text: '正在检查。 已读项目。', occurredAt: at });

  live('same-time', 2, at, { ...commentary, text: '实时缓冲区中的更正' });
  assert.deepEqual(await read(), { text: '实时缓冲区中的更正', occurredAt: at });
  live('newer', 1, at + 1000, { ...commentary, text: '实时进展' });
  assert.deepEqual(await read(), { text: '实时进展', occurredAt: at + 1000 });

  const text = `结果 <b>已完成</b>\n${'😀'.repeat(500)}`;
  const file = executionLog(data.home);
  appendFileSync(
    file,
    message('final_answer', text, at + 2000) +
      '\n' +
      message('commentary', 'Delayed delivery', at + 1500) +
      '\n',
  );
  const final = await read();
  assert.ok(final);
  assert.ok(final.text.startsWith('结果 <b>已完成</b> 😀'));
  assert.equal(Array.from(final.text).length, 240);
  assert.ok(final.text.endsWith('😀…'));
  assert.equal(final.occurredAt, at + 2000);
  const session = (await source.get(ids.modern))!;
  const signal = new AbortController().signal;
  assert.deepEqual(await source.mainNodeLatestActivity(session, signal, true), { ...final, markdown: text });
});

test('legacy execution previews follow complete JSONL records and discard replaced rollouts', async (t) => {
  const data = fixture();
  const source = new CodexSource(data.home);
  t.after(() => {
    source.close();
    data.close();
    rmSync(data.root, { recursive: true, force: true });
  });
  const file = executionLog(data.home, ids.legacy);
  const at = Date.now();
  const read = async (id = ids.legacy) =>
    (await source.mainNodeExecutionTarget(id, true, new AbortController().signal))?.latestActivity;
  assert.equal(await read(), undefined);
  const foreign = JSON.stringify({
    type: 'event_msg',
    timestamp: new Date(at + 3000).toISOString(),
    payload: {
      type: 'item_completed',
      thread_id: ids.child,
      item: { type: 'AgentMessage', phase: 'final_answer', text: 'WRONG_SESSION' },
    },
  });
  const first = JSON.stringify({
    type: 'event_msg',
    timestamp: new Date(at).toISOString(),
    payload: {
      type: 'item_completed',
      thread_id: ids.legacy,
      item: { type: 'AgentMessage', phase: 'commentary', text: 'Working' },
    },
  });
  const prefix = '- **Finished**\n- ~~Pending~~!\n\n';
  const markdown = prefix + '😀'.repeat(MAIN_NODE_OVERVIEW_MARKDOWN_LIMIT);
  const final = message('final_answer', markdown, at + 1000);
  appendFileSync(file, first + '\n' + foreign + '\n' + final.slice(0, -2));
  assert.deepEqual(await read(), { text: 'Working', occurredAt: at });
  appendFileSync(file, final.slice(-2) + '\n');
  const finished = await read();
  assert.equal(finished?.occurredAt, at + 1000);
  assert.ok(finished?.text.startsWith('- **Finished** - ~~Pending~~! '));
  const session = (await source.get(ids.legacy))!;
  const preview = await source.mainNodeLatestActivity(session, new AbortController().signal, true);
  assert.ok(preview?.markdown);
  assert.ok(preview.markdown.startsWith(prefix));
  assert.equal(preview.markdown.length, MAIN_NODE_OVERVIEW_MARKDOWN_LIMIT - 1);
  assert.ok(preview.markdown.endsWith('😀'));
  writeFileSync(file, message('commentary', 'Replacement', at - 1000) + '\n');
  assert.deepEqual(await read(), { text: 'Replacement', occurredAt: at - 1000 });
  appendFileSync(
    data.state.prepare('SELECT rollout_path FROM threads WHERE id=?').get(ids.outside)!
      .rollout_path as string,
    message('final_answer', 'Outside', at + 4000) + '\n',
  );
  assert.equal(await read(ids.outside), undefined);
});
