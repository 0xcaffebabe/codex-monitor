import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MonitorClient } from '../server/client/connection.js';
import { mainNodeOverviewBase } from '../server/http/main-node-overview.js';
import { requestGuard } from '../server/http/security.js';
import { MainNodeTasks } from '../server/notifications/main-node-tasks.js';
import { createMonitorServer } from '../server/server-app.js';
import { CodexSource } from '../server/source.js';
import type { TurnDelivery } from '../server/turn-waits/protocol.js';
import { TurnWaits } from '../server/turn-waits/service.js';
import { mainNodeExecutionPreview, mainNodeOverviewTurnKey, type MainNodeExecutionActivity,
  type MainNodeExecutions, type MainNodeOverviewBase, type MainNodeOverviewProgress,
  type MainNodeOverviewWorkspace, type MainNodeSettings } from '../src/control-types.js';
import type { Session } from '../src/types.js';
import { FixtureDesktop, projectId } from './control-fixture.js';
import {
  appendContextUsage,
  appendExecutions,
  executionEvent,
  executionLog,
  firstDispatch,
  fixturePrompt,
  originTurn,
  recordFixtureDispatch,
} from './execution-fixture.js';
import { fixture, ids } from './fixture.js';

test('Main Node overview preserves independent requests in the latest batch and orders legacy dispatches', (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE monitor_workspaces (id TEXT PRIMARY KEY);
    INSERT INTO monitor_workspaces VALUES ('main'), ('worker');
    CREATE TABLE main_node_task_dispatches (
      target_workspace_id TEXT NOT NULL, request_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES monitor_workspaces(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL, turn_id TEXT NOT NULL, rejected_at INTEGER,
      PRIMARY KEY (target_workspace_id, request_id)
    );`);
  const parent: Session = {
    id: ids.modern, title: '隔离主会话', cwd: '/fixture', project: 'fixture',
    createdAt: 1000, updatedAt: 8000, status: 'completed', statusSource: 'history',
    archived: false, tokens: 0, model: '', preview: '', latestTurn: 'old-turn',
  };
  const origin = { workspaceId: 'main', sessionId: parent.id, turnId: 'old-turn' };
  const legacy = { workspaceId: 'worker', requestId: randomUUID() };
  db.prepare('INSERT INTO main_node_task_dispatches VALUES (?,?,?,?,?,NULL)')
    .run(legacy.workspaceId, legacy.requestId, origin.workspaceId, origin.sessionId, origin.turnId);
  const waits = new TurnWaits(db, () => 'online');
  const tasks = new MainNodeTasks(db, waits, { notificationBatches: () => [], notificationOrigin: () => undefined });
  t.after(() => { waits.close(); db.close(); });
  waits.begin(legacy);
  assert.ok(waits.recordDelivery(legacy.workspaceId, { requestId: legacy.requestId, state: 'failed' }));
  assert.ok(waits.recordOutcome(origin.workspaceId, { ...origin, status: 'completed', finishedAt: 3000 }));
  const stage = (turnId: string, state: TurnDelivery['state'], sessionId?: string, messageDigest?: string) => {
    const request = { workspaceId: 'worker', requestId: randomUUID() };
    waits.begin(request, sessionId);
    const append = sessionId && messageDigest ? { sessionId, messageDigest } : undefined;
    assert.ok(tasks.begin({ ...origin, turnId }, request, append));
    assert.ok(waits.recordDelivery(request.workspaceId, { requestId: request.requestId, state, sessionId }));
    return request;
  };
  const group = (turnId = 'old-turn', startedAt = 1000) => mainNodeOverviewBase({
    workspaces: [],
    target: { workspaceId: 'main', projectId, projectName: 'fixture', projectPath: '/fixture', revision: 'fixture' },
    parents: [parent], lastUserMessages: {}, waiting: new Map(), admin: true,
    bindings: {
      state: 'available', counts: { [parent.id]: { count: 0, limited: false } }, targets: {}, unresolved: { [parent.id]: [] },
      latestTurns: { [parent.id]: { turnId, startedAt } },
    },
    dispatches: tasks.overviewDispatches('main', [parent.id]),
  }).base.groups[0];
  assert.equal(group().deliveryFailure, 'failed');
  assert.equal(group('new-local-turn', 4000).deliveryFailure, undefined);
  assert.equal(group('older-snapshot', 500).deliveryFailure, 'failed');

  stage('new-batch', 'cancelled');
  assert.equal(group().deliveryFailure, 'cancelled');
  stage('latest-batch', 'queued', ids.modern);
  stage('latest-batch', 'unknown', ids.archived);
  assert.equal(group().deliveryFailure, undefined);
  assert.equal(group().queuedDeliveries, 1);
  assert.equal(group().unconfirmedDelivery, true);

  const failed = stage('latest-batch', 'failed', ids.modern, 'matched-message');
  stage('latest-batch', 'succeeded', ids.legacy);
  assert.equal(group().deliveryFailure, 'failed');
  const confirmedRetry = stage('latest-batch', 'succeeded', ids.modern, 'matched-message');
  assert.equal(group().deliveryFailure, undefined);
  assert.equal(group().queuedDeliveries, 1);
  assert.equal(group().unconfirmedDelivery, true);
  assert.deepEqual(group().links.map(({ sessionId }) => sessionId), [ids.legacy, ids.modern]);
  assert.equal(waits.snapshot(failed).status, 'delivery_failed');
  assert.equal(waits.snapshot(confirmedRetry).sessionId, ids.modern);

  const newDispatch = stage('latest-dispatch', 'cancelled');
  assert.equal(group().deliveryFailure, 'cancelled');
  assert.equal(group().queuedDeliveries, 0);
  assert.equal(group().unconfirmedDelivery, false);
  const newTurnStartedAt = (tasks.overviewDispatches('main', [parent.id]).at(-1)?.dispatchTimeUpperBound ?? 0) + 1;
  assert.ok(newTurnStartedAt > parent.updatedAt);
  assert.equal(group('latest-dispatch', newTurnStartedAt).deliveryFailure, 'cancelled');
  assert.equal(group('later-local-turn', newTurnStartedAt).deliveryFailure, undefined);
  assert.equal(waits.snapshot(newDispatch).status, 'cancelled');
  const olderWriter = { workspaceId: 'worker', requestId: randomUUID() };
  db.prepare('INSERT INTO main_node_task_dispatches VALUES (?,?,?,?,?,NULL)')
    .run(olderWriter.workspaceId, olderWriter.requestId, origin.workspaceId, origin.sessionId, 'older-writer');
  assert.ok(tasks.overviewDispatches('main', [parent.id]).at(-1)?.dispatchTimeUpperBound);
});

test('execution evidence matches the native result and deduplicates retries, receipt lookups and continuations', async (t) => {
  const data = fixture();
  const source = new CodexSource(data.home);
  t.after(() => {
    source.close();
    data.close();
    rmSync(data.root, { recursive: true, force: true });
  });
  const project = (await source.get(ids.modern))!.cwd;
  const counts = async (ids: string[]) =>
    (await source.mainNodeExecutionBatch(ids, project, new AbortController().signal)).counts;
  const create = executionEvent('target-a');
  const retry = executionEvent('target-a', {
    requestId: create.payload.item.arguments.requestId,
    turn: 'retry',
    at: firstDispatch + 100,
  });
  const append = executionEvent('target-a', {
    tool: 'append',
    mode: 'start',
    turn: 'continue-turn',
    at: firstDispatch + 200,
  });
  const pending = executionEvent('target-a', {
    tool: 'append',
    state: 'queued',
    turn: 'queued-turn',
    at: firstDispatch + 300,
  });
  const receipt = executionEvent('target-a', {
    tool: 'receipt',
    requestId: pending.payload.item.arguments.requestId,
    turn: 'lookup-turn',
    at: firstDispatch + 400,
  });
  const foreignReceipt = executionEvent('target-c', { tool: 'receipt', mode: 'create' });
  const wrongWorkspace = executionEvent('target-c');
  wrongWorkspace.payload.item.result.structuredContent.workspaceId = 'target-a';
  const wrongRequest = executionEvent('target-c');
  wrongRequest.payload.item.result.structuredContent.requestId = randomUUID();
  const wrongTarget = executionEvent('target-c', { tool: 'append' });
  wrongTarget.payload.item.result.structuredContent.sessionId = ids.legacy;
  const wrongServer = executionEvent('target-c');
  wrongServer.payload.item.server = 'other-mcp';
  const wrongStatus = executionEvent('target-c');
  wrongStatus.payload.item.status = 'failed';
  const wrongMode = executionEvent('target-c', { mode: 'append' });
  appendExecutions(
    data.home,
    ids.modern,
    create,
    retry,
    append,
    pending,
    foreignReceipt,
    wrongWorkspace,
    wrongRequest,
    wrongTarget,
    wrongServer,
    wrongStatus,
    wrongMode,
    executionEvent('target-c', { source: ids.legacy }),
    { ...executionEvent('target-c'), type: 'response_item' },
  );
  const initial = await source.mainNodeExecutions(ids.modern, project, 0);
  assert.deepEqual(initial, {
    links: [
      {
        workspaceId: 'target-a',
        sessionId: ids.modern,
        originTurnId: 'continue-turn',
        dispatchedAt: firstDispatch + 200,
        dispatchCount: 2,
      },
    ],
    hasMore: false,
    limited: false,
  });
  assert.ok(!JSON.stringify(initial).includes(fixturePrompt));
  assert.deepEqual(await counts([ids.modern, ids.archived, ids.child, ids.outside, ids.legacy]), {
    [ids.modern]: { count: 1, limited: false },
    [ids.archived]: { count: 0, limited: false },
  });
  const line = JSON.stringify(receipt);
  const file = executionLog(data.home);
  appendFileSync(file, line.slice(0, -8));
  assert.deepEqual(await counts([ids.modern]), { [ids.modern]: { count: 1, limited: true } });
  assert.deepEqual(await source.mainNodeExecutions(ids.modern, project, 0), {
    ...initial,
    limited: true,
  });
  appendFileSync(file, line.slice(-8) + '\n');
  assert.deepEqual((await source.mainNodeExecutions(ids.modern, project, 0))?.links, [
    {
      workspaceId: 'target-a',
      sessionId: ids.modern,
      originTurnId: 'queued-turn',
      dispatchedAt: firstDispatch + 400,
      dispatchCount: 3,
    },
  ]);
  assert.equal(await source.mainNodeExecutions(ids.modern, '/unrelated', 0), undefined);
  const otherProject = (await source.get(ids.legacy))!.cwd;
  assert.deepEqual((await source.mainNodeExecutions(ids.legacy, otherProject, 0))?.links, []);
  assert.equal(await source.mainNodeExecutions(ids.child, project, 0), undefined);
  assert.equal(await source.mainNodeExecutions(ids.outside, project, 0), null);

  // A new or rewritten rollout is indexed from its first complete record. Identical
  // target session IDs on different workspaces still produce independent records.
  writeFileSync(file, '');
  appendExecutions(
    data.home,
    ids.modern,
    ...Array.from({ length: 11 }, (_, index) =>
      executionEvent('workspace-' + index, { at: firstDispatch + index }),
    ),
  );
  const firstPage = await source.mainNodeExecutions(ids.modern, project, 0);
  assert.equal(firstPage?.links.length, 10);
  assert.equal(firstPage?.hasMore, true);
  assert.deepEqual(await counts([ids.modern]), { [ids.modern]: { count: 11, limited: false } });
  assert.deepEqual((await source.mainNodeExecutions(ids.modern, project, 10))?.links, [
    {
      workspaceId: 'workspace-0',
      sessionId: ids.modern,
      originTurnId: originTurn,
      dispatchedAt: firstDispatch,
      dispatchCount: 1,
    },
  ]);
  appendFileSync(file, ' '.repeat(1024 * 1024 + 1) + '\n');
  assert.deepEqual(await counts([ids.modern]), { [ids.modern]: { count: 11, limited: true } });
});

async function until(check: () => boolean | Promise<boolean>, message = 'Workspace connection timed out') {
  const deadline = Date.now() + 6000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(message);
    await delay(25);
  }
}

test('execution batches project actual user message times from SQLite and append-only rollouts', async (t) => {
  const data = fixture();
  const source = new CodexSource(data.home);
  t.after(() => {
    source.close();
    data.close();
    rmSync(data.root, { recursive: true, force: true });
  });
  const modern = executionLog(data.home);
  const legacy = executionLog(data.home, ids.legacy);
  const project = (await source.get(ids.modern))!.cwd;
  data.state.prepare('UPDATE threads SET cwd=? WHERE id=?').run(project, ids.legacy);
  await source.refresh(true);
  const read = async () => (await source.mainNodeExecutionBatch(
    [ids.modern, ids.legacy, ids.child], project, new AbortController().signal, { includeLastUserMessages: true },
  )).lastUserMessages;
  const resume = '{"type":"codex_monitor.main_node_resume","version":1}\n请读取本次批次。';
  const environment = '<environment_context>\n<cwd>/fixture</cwd>\n</environment_context>';
  const context = '# AGENTS.md instructions for /fixture\n<INSTRUCTIONS>\nRead project notes.\n</INSTRUCTIONS>\n' + environment;
  const record = (at: number, type: string, payload: object) => ({
    type, timestamp: new Date(at).toISOString(), payload,
  });
  const message = (at: number, content: unknown) =>
    record(at, 'response_item', { type: 'message', role: 'user', content });

  writeFileSync(modern, '');
  writeFileSync(legacy, '');
  appendExecutions(data.home, ids.legacy,
    message(1000, [{ type: 'input_text', text: '真实用户消息' }]),
    record(4000, 'event_msg', { type: 'user_message', message: resume }),
    message(5000, [{ type: 'input_text', text: context }]),
    record(6000, 'event_msg', { type: 'user_message', thread_id: ids.archived, message: '其他会话' }),
    message(7000, '请继续执行本会话当前的持续目标，并在完成后按目标规则确认结果。'),
  );
  const item = (type: string, content: unknown) => JSON.stringify({ type, content });
  data.hist.prepare("UPDATE thread_items SET created_at_ms=? WHERE item_id='user-1'").run(2000);
  const live = data.hist.prepare('INSERT INTO thread_realtime_items VALUES(?,?,?,?,?)');
  live.run(ids.modern, 'live-user', 10, 3000, item('userMessage', [{ type: 'text', text: '实际追加' }]));
  live.run(ids.modern, 'live-context', 11, 5000, item('userMessage', environment));
  live.run(ids.modern, 'live-resume', 12, 6000, item('user_message', resume));
  live.run(ids.modern, 'live-tool', 13, 7000, item('commandExecution', '工具输出'));
  assert.deepEqual(await read(), { [ids.modern]: 3000, [ids.legacy]: 1000 });

  // Appending a partial record must wait for its closing line. An image-only send still counts.
  const attachment = JSON.stringify(message(8000, [
    { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(1024 * 1024) },
  ]));
  appendFileSync(legacy, attachment.slice(0, -1));
  assert.deepEqual(await read(), { [ids.modern]: 3000, [ids.legacy]: 1000 });
  appendFileSync(legacy, attachment.slice(-1) + '\n');
  assert.deepEqual(await read(), { [ids.modern]: 3000, [ids.legacy]: 8000 });

  // A rewrite drops the old checkpoint. User text after an environment envelope counts.
  writeFileSync(legacy, JSON.stringify(message(4000, environment + '\n请复核附件。')) + '\n');
  data.hist.exec('DROP TABLE thread_realtime_items');
  assert.deepEqual(await read(), { [ids.modern]: 2000, [ids.legacy]: 4000 });
});

test('overview source reads use the current SQLite or rollout turn to scope unconfirmed requests', async (t) => {
  const data = fixture();
  const source = new CodexSource(data.home);
  t.after(() => {
    source.close();
    data.close();
    rmSync(data.root, { recursive: true, force: true });
  });
  const project = (await source.get(ids.modern))!.cwd;
  data.state.prepare('UPDATE threads SET cwd=? WHERE id=?').run(project, ids.legacy);
  data.hist.prepare("UPDATE thread_turns SET started_at=3 WHERE thread_id=? AND turn_id='turn-1'").run(ids.modern);
  const latestTurns = {
    [ids.modern]: { turnId: 'turn-1', startedAt: 3000 },
    [ids.legacy]: { turnId: 'new-rollout-turn', startedAt: 3000 },
  };
  const before: Record<string, [string, string][]> = {};
  const current: Record<string, [string, string][]> = {};
  for (const [sessionId, { turnId }] of Object.entries(latestTurns)) {
    const old = executionEvent('worker', { source: sessionId, turn: 'earlier', at: 2000, state: 'unknown' });
    const pending = executionEvent('worker', { source: sessionId, turn: turnId, at: 4000, state: 'queued' });
    const started = { type: 'event_msg', timestamp: new Date(3000).toISOString(), payload: { type: 'task_started', turn_id: turnId } };
    writeFileSync(executionLog(data.home, sessionId), '');
    appendExecutions(data.home, sessionId, old, ...(sessionId === ids.legacy ? [started] : []), pending);
    appendExecutions(data.home, sessionId, {
      ...started, timestamp: new Date(5000).toISOString(),
      payload: { ...started.payload, turn_id: 'foreign', thread_id: ids.child },
    });
    current[sessionId] = [['worker', pending.payload.item.arguments.requestId]];
    before[sessionId] = [['worker', old.payload.item.arguments.requestId], ...current[sessionId]];
  }
  await source.refresh(true);
  const read = (includeUnresolved: true | 'current') => source.mainNodeExecutionBatch(
    [ids.modern, ids.legacy], project, new AbortController().signal, { includeUnresolved },
  );
  assert.deepEqual((await read(true)).unresolved, before);
  const projection = await read('current');
  assert.deepEqual(projection.latestTurns, latestTurns);
  assert.deepEqual(projection.unresolved, current);
});

test('Main Node execution API enforces the configured source and obtains a scoped target summary', async (t) => {
  const main = fixture(),
    worker = fixture();
  const sourceProject = path.join(main.root, 'main-node');
  const workerProject = path.join(worker.root, 'codex-monitor');
  const targetUpdatedAt = Date.now() - 120_000 + 0.25;
  const parentUpdatedAt = Date.now() - 30_000;
  const targetSummary = { title: '更新任务台布局', project: 'codex-monitor', status: 'running' };
  const markdown = '正在核对**目标工作空间**。\n\n- 检查 `npm test`\n- [查看报告][report]\n\n' +
    '正在等待各节点的结果。'.repeat(30) + '\n\n[report]: https://example.test/report';
  const latestActivity = { text: mainNodeExecutionPreview(markdown), occurredAt: Date.now() };
  const overviewActivity = { ...latestActivity, markdown };
  const context = { usedTokens: 48_000, limitTokens: 120_000, percent: 40 };
  main.state.prepare('UPDATE threads SET cwd=?,updated_at_ms=? WHERE id=?')
    .run(sourceProject, parentUpdatedAt, ids.modern);
  const fallbackCreation = Math.floor(parentUpdatedAt / 1000) - 60;
  const fallback = main.state.prepare('UPDATE threads SET cwd=?,created_at=?,updated_at_ms=?,archived=1 WHERE id=?');
  fallback.run(sourceProject, fallbackCreation, parentUpdatedAt - 60000, ids.archived);
  fallback.run(sourceProject, fallbackCreation, parentUpdatedAt + 30000, ids.outside);
  writeFileSync(executionLog(main.home, ids.archived), '');
  main.hist.prepare('UPDATE thread_turns SET status=?,completed_at=? WHERE thread_id=?')
    .run('completed', Math.floor(parentUpdatedAt / 1000), ids.modern);
  worker.state
    .prepare('UPDATE threads SET cwd=?,title=?,updated_at_ms=? WHERE id=?')
    .run(workerProject, targetSummary.title, targetUpdatedAt, ids.modern);
  worker.hist.prepare('UPDATE thread_items SET item_json=?,created_at_ms=? WHERE thread_id=? AND item_id=?')
    .run(JSON.stringify({ type: 'agentMessage', phase: 'commentary', text: markdown }), latestActivity.occurredAt, ids.modern, 'agent-1');
  const contextAt = appendContextUsage(worker.home, ids.modern, context.usedTokens, context.limitTokens);
  const config = {
    ...main.config,
    dataDir: path.join(main.root, 'central'),
    codexHome: path.join(main.root, 'unused'),
  };
  const monitor = createMonitorServer(config, {
    larkTransport: () =>
      Promise.reject(new Error('External delivery is disabled in execution tests')),
  });
  const server = createServer(monitor.app);
  monitor.gateway.attach(server, requestGuard(config));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let mainClient: MonitorClient | undefined;
  let workerClient: MonitorClient | undefined;
  t.after(async () => {
    await mainClient?.close();
    await workerClient?.close();
    await monitor.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    main.close();
    worker.close();
    for (const data of [main, worker]) rmSync(data.root, { recursive: true, force: true });
  });
  const from = monitor.gateway.store.create('rt-pc fixture');
  const to = monitor.gateway.store.create('mac-mini fixture');
  const start = (data: typeof main, registration: typeof from, project: string, sessionScope: 'all' | 'created' = 'all') =>
    MonitorClient.start({
      config: { ...data.config, desktopAutoStart: false, sessionScope },
      serverUrl: url,
      workspaceId: registration.workspace.id,
      key: registration.key,
      services: { control: new FixtureDesktop(data, 0, project) },
    });
  mainClient = await start(main, from, sourceProject);
  workerClient = await start(worker, to, workerProject);
  await until(() => !!mainClient?.connected && !!workerClient?.connected);
  const accepted = executionEvent(to.workspace.id);
  appendExecutions(main.home, ids.modern, accepted);
  appendExecutions(main.home, ids.legacy, executionEvent(to.workspace.id, { source: ids.legacy }));

  const owner = monitor.auth.issue(await monitor.auth.setup('owner', randomUUID()), 'fixture');
  const viewerId = randomUUID();
  monitor.auth.db
    .prepare('INSERT INTO users VALUES (?,?,?,?,?)')
    .run(viewerId, 'observer', 'unused', 'viewer', Date.now());
  const viewer = monitor.auth.issue(
    { id: viewerId, username: 'observer', role: 'viewer' },
    'fixture',
  );
  const get = (route: string, token = viewer.token) =>
    fetch(url + route, { headers: { Authorization: 'Bearer ' + token } });
  const configured = await fetch(url + '/api/main-node', {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + owner.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: from.workspace.id, projectId }),
  });
  assert.equal(configured.status, 200);
  const { target } = (await configured.json()) as MainNodeSettings;
  const prefix = `/api/main-node/${target!.revision}/sessions/`;
  const executions = prefix + ids.modern + '/executions';
  const counts = `/api/main-node/${target!.revision}/execution-counts?ids=${ids.modern},${ids.legacy}`;
  const activity = `${counts}&includeActivity=1`;
  const parents = prefix.slice(0, -1);
  const overviewRoute = '/api/main-node/' + target!.revision + '/overview';
  const summaryPath = `/api/sessions/${ids.modern}/main-node-execution-target`;
  const activityPath = `${summaryPath}?includeUpdatedAt=1`;
  const previewPath = `${activityPath}&includeLatestActivity=1&includeContext=1`;
  const expectedCounts = {
    state: 'available',
    counts: { [ids.modern]: { count: 1, limited: false } },
  };
  assert.equal((await get(executions, '')).status, 401);
  assert.equal((await get(counts, '')).status, 401);
  assert.equal((await get(parents, '')).status, 401);
  assert.equal((await get(parents + '?project=/outside')).status, 403);
  assert.equal((await get(parents + '?subagents=true')).status, 400);
  assert.equal((await get(counts.replace(ids.modern, 'bad-id'))).status, 400);
  assert.equal((await get(counts.replace(target!.revision, randomUUID()))).status, 409);
  assert.equal((await get(prefix + ids.legacy + '/executions')).status, 403);
  assert.equal((await get(executions + '?project=/other')).status, 400);
  assert.equal((await get(executions.replace(target!.revision, randomUUID()))).status, 409);
  assert.equal(
    (await get(`/api/workspaces/${from.workspace.id}/sessions/${ids.modern}/main-node-executions`))
      .status,
    404,
  );
  for (const endpoint of ['Main-Node-Executions', 'Main-Node-Execution-Target']) {
    assert.equal(
      (await get(`/api/workspaces/${from.workspace.id}/sessions/invalid-id/${endpoint}`)).status,
      404,
    );
  }
  for (const endpoint of ['main-node/execution-counts', 'MAIN-NODE/EXECUTION-TARGETS']) {
    assert.equal(
      (await get(`/api/workspaces/${from.workspace.id}/sessions/${endpoint}?ids=${ids.modern}`))
        .status,
      404,
    );
  }
  assert.equal((await get(
    '/api/workspaces/' + from.workspace.id + '/sessions/main-node/execution-counts?ids=' + ids.modern + '&includeLastUserMessages=1',
  )).status, 404);
  assert.equal(
    (await get(previewPath.replace('/api/', `/api/workspaces/${to.workspace.id}/`))).status,
    404,
  );

  const response = await get(executions);
  assert.equal(response.status, 200);
  const raw = await response.text();
  assert.ok(
    !raw.includes(fixturePrompt) && !raw.includes(accepted.payload.item.arguments.requestId),
  );
  assert.deepEqual(JSON.parse(raw), {
    state: 'available',
    hasMore: false,
    limited: false,
    records: [
      {
        workspaceId: to.workspace.id,
        workspaceName: 'mac-mini fixture',
        sessionId: ids.modern,
        originTurnId: originTurn,
        dispatchCount: 1,
        dispatchedAt: firstDispatch,
        target: {
          state: 'available',
          session: {
            ...targetSummary, updatedAt: targetUpdatedAt, latestActivity,
            context: { ...context, updatedAt: contextAt },
          },
        },
      },
    ],
  });
  const detail = await (await get(`/api/workspaces/${to.workspace.id}/sessions/${ids.modern}`)).json();
  assert.equal(detail.context.percent, context.percent);
  assert.equal(detail.context.updatedAt, contextAt);
  assert.equal(detail.events.find(({ id }: { id: string }) => id === 'agent-1')?.text, markdown);

  const attentionRoute = `/api/workspaces/${to.workspace.id}/sessions/${ids.modern}/attention`;
  const question = { text: '确认发布方式', options: ['创建 PR', '直接推送'] };
  const questionItem = (title: string) => JSON.stringify({
    type: 'agentMessage', questions: [{ title, options: question.options }],
  });
  const questionAt = Date.now();
  const olderTurnQuestion = '此前轮次的问题';
  worker.hist.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)').run(
    ids.modern, 'previous-turn', 'old-question', 100, questionAt, questionItem(olderTurnQuestion), null, null,
  );
  worker.hist.prepare('INSERT INTO thread_realtime_items VALUES(?,?,?,?,?)').run(
    ids.modern, 'live-question', 99, questionAt, questionItem(question.text),
  );
  const interaction = { questions: [question] };
  assert.equal((await get(attentionRoute, '')).status, 401);
  assert.equal((await get(attentionRoute)).status, 403);
  assert.deepEqual(await (await get(attentionRoute, owner.token)).json(), { interaction });
  const addressed = (await (await get(executions, owner.token)).json()) as MainNodeExecutions;
  assert.equal(addressed.state, 'available');
  const addressedTarget = addressed.records[0]?.target;
  assert.equal(addressedTarget?.state, 'available');
  assert.deepEqual(addressedTarget.session.interaction, interaction);
  const readOnly = await (await get(executions)).text();
  assert.ok(!readOnly.includes('interaction') && !readOnly.includes(question.text));
  worker.hist.prepare('DELETE FROM thread_realtime_items WHERE item_id=?').run('live-question');
  assert.deepEqual(await (await get(attentionRoute, owner.token)).json(), {});

  const forward = monitor.gateway.requestJson.bind(monitor.gateway);
  const active = { running: true, updatedAt: targetUpdatedAt };
  assert.deepEqual(await (await get(activity)).json(), { ...expectedCounts, activities: { [ids.modern]: active } });
  const sessionOverview = await (await get(overviewRoute)).json() as MainNodeOverviewBase;
  const sessionWorkspaceRoute = `${overviewRoute}/workspaces/${to.workspace.id}`;
  const sessionWorkspace = await (await get(`${sessionWorkspaceRoute}?snapshot=${sessionOverview.snapshot}`))
    .json() as MainNodeOverviewWorkspace;
  assert.deepEqual(sessionWorkspace.targets[ids.modern], {
    state: 'available', session: { ...targetSummary, archived: false, updatedAt: targetUpdatedAt },
  });
  assert.deepEqual(sessionWorkspace.turns, {});
  const sessionProgress = await fetch(url + sessionWorkspaceRoute + '/progress', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + viewer.token },
    body: JSON.stringify({ snapshot: sessionOverview.snapshot, parents: [ids.modern] }),
  });
  assert.equal(sessionProgress.status, 200);
  const sessionProgressData = await sessionProgress.json() as MainNodeOverviewProgress;
  assert.deepEqual(sessionProgressData.sessions?.[ids.modern]?.latestActivity, overviewActivity);
  const { started_at_ms: lastToolAt } = worker.hist.prepare(
    "SELECT started_at_ms FROM thread_items WHERE thread_id=? AND item_id='tool-fail'",
  ).get(ids.modern)!;
  const latestToolCall = { eventId: 'tool-fail', occurredAt: lastToolAt };
  assert.deepEqual(sessionProgressData.sessions?.[ids.modern]?.latestToolCall, latestToolCall);
  assert.equal((await get(`/api/workspaces/${to.workspace.id}/sessions/main-node/execution-turns?turns=${ids.modern}:turn-1`)).status, 404);
  const dispatchedTurn = { workspaceId: to.workspace.id, sessionId: ids.modern, turnId: 'turn-1' };
  recordFixtureDispatch(monitor,
    { workspaceId: from.workspace.id, sessionId: ids.modern, turnId: originTurn },
    dispatchedTurn,
    accepted.payload.item.arguments.requestId);
  const activityReads: string[] = [];
  const readSummary = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) => {
    activityReads.push(args[3]);
    return forward(...args);
  });
  assert.deepEqual(await (await get(activity)).json(), {
    ...expectedCounts, activities: { [ids.modern]: active },
  });
  assert.equal(activityReads.length, 3);
  assert.match(activityReads[0], /execution-counts\?.*includeTargets=1/);
  assert.ok(activityReads.some((path) => /\/execution-targets\?ids=/.test(path)));
  assert.ok(activityReads.some((path) => /\/execution-turns\?turns=/.test(path)));
  assert.ok(activityReads.every((path) => !path.includes('includeLatestActivity')));
  readSummary.mock.restore();

  const scoped = await (await get(parents + '?status=running')).json();
  assert.equal(scoped.total, 1);
  assert.equal(scoped.sessions[0].status, 'completed');
  assert.equal(scoped.sessions[0].updatedAt, parentUpdatedAt);
  assert.deepEqual(scoped.sessions[0].executionActivity, active);
  assert.deepEqual(scoped.sessions[0].executionProjects, {
    locations: ['mac-mini fixture / codex-monitor'], total: 1,
  });
  const rawParent = await (await get(`/api/workspaces/${from.workspace.id}/sessions/${ids.modern}`)).json();
  assert.equal(rawParent.session.status, 'completed');
  assert.equal(rawParent.session.updatedAt, parentUpdatedAt);
  assert.equal(rawParent.session.executionActivity, undefined);

  const oldServerResponse = await forward(
    to.workspace.id,
    () => monitor.auth.authenticate(viewer.token),
    'GET',
    summaryPath,
    undefined,
    new AbortController().signal,
  );
  assert.deepEqual(oldServerResponse, { status: 200, body: { target: targetSummary } });

  const oldTarget = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) => {
    if (args[0] === to.workspace.id && args[3].startsWith('/api/sessions/main-node/execution-targets?'))
      return Promise.resolve({ status: 404, body: {} });
    if (args[0] === to.workspace.id && args[3] === activityPath)
      return Promise.resolve(oldServerResponse);
    return forward(...args);
  });
  assert.deepEqual(await (await get(activity)).json(), {
    ...expectedCounts, activities: { [ids.modern]: active },
  });
  oldTarget.mock.restore();

  const previousBatch = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) =>
    args[0] === to.workspace.id && args[3].includes('includeProject=1')
      ? Promise.resolve({ status: 400, body: {} }) : forward(...args),
  );
  const previousList = await (await get(parents + '?status=running')).json();
  assert.equal(previousList.total, 1);
  assert.deepEqual(previousList.sessions[0].executionActivity, active);
  assert.equal(previousList.sessions[0].executionProjects, undefined);
  previousBatch.mock.restore();

  const oldSource = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) =>
    args[0] === from.workspace.id && args[3].includes('includeTargets=1')
      ? Promise.resolve({ status: 400, body: {} }) : forward(...args),
  );
  assert.deepEqual(await (await get(activity)).json(), {
    ...expectedCounts, activities: { [ids.modern]: active },
  });
  const olderList = await (await get(parents)).json();
  assert.equal(olderList.sessions[0].status, 'completed');
  assert.equal(olderList.sessions[0].updatedAt, parentUpdatedAt);
  assert.deepEqual(olderList.sessions[0].executionActivity, active);
  oldSource.mock.restore();

  const baseReads: string[] = [];
  const watchBase = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) => {
    baseReads.push(args[0]);
    return forward(...args);
  });
  const currentOverview = await (await get(overviewRoute)).json() as MainNodeOverviewBase;
  watchBase.mock.restore();
  assert.deepEqual(new Set(baseReads), new Set([from.workspace.id]));
  assert.deepEqual(currentOverview.groups.slice(0, 2).map(({ parent }) => parent.id), [ids.modern, ids.archived]);
  assert.deepEqual(currentOverview.groups[0].links.map(({ workspaceId, sessionId, binding }) => ({ workspaceId, sessionId, binding })), [
    { workspaceId: to.workspace.id, sessionId: ids.modern, binding: { state: 'turn', turnId: 'turn-1', managing: true } },
  ]);
  const workspaceRoute = `${overviewRoute}/workspaces/${to.workspace.id}`;
  const lookup = `${workspaceRoute}?snapshot=${currentOverview.snapshot}`;
  assert.equal((await get(lookup, '')).status, 401);
  assert.equal((await get(lookup, owner.token)).status, 403);
  const otherDevice = monitor.auth.issue({ id: viewerId, username: 'observer', role: 'viewer' }, 'other-device');
  assert.equal((await get(lookup, otherDevice.token)).status, 403);
  assert.equal((await get(lookup.replace(to.workspace.id, 'unassociated'))).status, 403);
  assert.equal((await get(lookup.replace(target!.revision, randomUUID()))).status, 409);
  assert.equal((await get(lookup.replace(currentOverview.snapshot, randomUUID()))).status, 410);
  const workspace = await (await get(lookup)).json() as MainNodeOverviewWorkspace;
  assert.deepEqual(new Set(workspace.standalone?.map(({ id }) => id)), new Set([ids.legacy, ids.archived, ids.outside]));
  assert.ok(workspace.standalone?.find(({ id }) => id === ids.legacy)?.lastUserMessageAt);
  const ordinaryProgress = (id: string) => fetch(url + workspaceRoute + '/progress', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + viewer.token },
    body: JSON.stringify({ snapshot: currentOverview.snapshot, parents: [], standalone: [id] }),
  });
  for (const id of [ids.modern, ids.child, randomUUID()]) assert.equal((await ordinaryProgress(id)).status, 403);
  assert.equal((await ordinaryProgress(ids.legacy)).status, 200);
  const deniedList = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) =>
    args[0] === to.workspace.id && args[3].startsWith('/api/sessions?')
      ? Promise.resolve({ status: 403, body: {} }) : forward(...args),
  );
  assert.equal((await get(lookup)).status, 403);
  deniedList.mock.restore();
  assert.equal((await ordinaryProgress(ids.legacy)).status, 403);
  assert.equal(workspace.targets[ids.modern].state, 'available');
  assert.deepEqual(workspace.blockers, {});
  const key = mainNodeOverviewTurnKey(ids.modern, 'turn-1');
  assert.deepEqual(workspace.turns[key], { status: 'running', updatedAt: targetUpdatedAt });
  const readProgress = (parents: string[]) => fetch(url + workspaceRoute + '/progress', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + viewer.token },
    body: JSON.stringify({ snapshot: currentOverview.snapshot, parents }),
  });
  assert.equal((await readProgress([ids.legacy])).status, 403);
  const progressReads: string[] = [];
  const watchProgress = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) => {
    progressReads.push(args[3]);
    return forward(...args);
  });
  const progressResponse = await readProgress([ids.modern]);
  watchProgress.mock.restore();
  assert.equal(progressResponse.status, 200);
  const progress = await progressResponse.json() as MainNodeOverviewProgress;
  assert.deepEqual(progressReads, [
    `/api/sessions/main-node/execution-targets?ids=${ids.modern}&includeLatestActivity=markdown&includeLatestToolCall=1`,
  ]);
  assert.deepEqual(progress.sessions?.[ids.modern]?.latestActivity, overviewActivity);
  assert.deepEqual(progress.sessions?.[ids.modern]?.latestToolCall, latestToolCall);
  assert.deepEqual(progress.parents, {});
  const legacyToolCall = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) =>
    args[3].includes('includeLatestToolCall=1') ? Promise.resolve({ status: 400, body: {} }) : forward(...args),
  );
  const legacyCallProgress = await (await readProgress([ids.modern])).json() as MainNodeOverviewProgress;
  legacyToolCall.mock.restore();
  assert.deepEqual(legacyCallProgress.sessions?.[ids.modern]?.latestActivity, overviewActivity);
  assert.equal(legacyCallProgress.sessions?.[ids.modern]?.latestToolCall, undefined);
  assert.equal(legacyCallProgress.sessions?.[ids.modern]?.latestProcess?.tools, 2);
  assert.ok(legacyCallProgress.sessions?.[ids.modern]?.latestProcess?.timeRange);
  const legacyMarkdown = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) =>
    args[3].includes('includeLatestActivity=markdown') ? Promise.resolve({ status: 400, body: {} }) : forward(...args),
  );
  const plainProgress = await (await readProgress([ids.modern])).json() as MainNodeOverviewProgress;
  legacyMarkdown.mock.restore();
  assert.deepEqual(plainProgress.sessions?.[ids.modern]?.latestActivity, latestActivity);
  assert.deepEqual(plainProgress.sessions?.[ids.modern]?.latestProcess, legacyCallProgress.sessions?.[ids.modern]?.latestProcess);
  const legacyTime = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) =>
    /include(LatestToolCall|ProcessTime)=1/.test(args[3]) ? Promise.resolve({ status: 400, body: {} }) : forward(...args),
  );
  const legacyProgress = await (await readProgress([ids.modern])).json() as MainNodeOverviewProgress;
  assert.equal(legacyProgress.sessions?.[ids.modern]?.latestProcess?.tools, 2);
  assert.equal(legacyProgress.sessions?.[ids.modern]?.latestProcess?.timeRange, undefined);
  legacyTime.mock.restore();
  const oldTimeSource = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) =>
    args[0] === from.workspace.id && args[3].includes('includeLastUserMessages=1')
      ? Promise.resolve({ status: 400, body: {} }) : forward(...args),
  );
  const oldOverview = await (await get(overviewRoute)).json() as MainNodeOverviewBase;
  assert.deepEqual(oldOverview.groups.slice(0, 2).map(({ parent }) => parent.id), [ids.archived, ids.outside]);
  oldTimeSource.mock.restore();
  const legacyUnresolved = t.mock.method(monitor.gateway, 'requestJson', (...args: Parameters<typeof forward>) =>
    args[0] === from.workspace.id && args[3].includes('includeUnresolved=current')
      ? Promise.resolve({ status: 400, body: {} }) : forward(...args),
  );
  const compatible = await (await get(overviewRoute)).json() as MainNodeOverviewBase;
  assert.ok(legacyUnresolved.mock.calls.some(({ arguments: [, , , route] }) => route.includes('includeUnresolved=1')));
  assert.deepEqual(compatible.groups, currentOverview.groups);
  legacyUnresolved.mock.restore();

  // Older Clients ignore the new option. An invalid preview or time leaves the summary usable.
  for (const body of [
    oldServerResponse.body,
    { target: { ...targetSummary, updatedAt: 8.64e15 + 1 } },
    { target: { ...targetSummary, latestActivity: { ...latestActivity, text: ' ' } } },
    { target: { ...targetSummary, latestActivity: { ...latestActivity, occurredAt: -1 } } },
    { target: { ...targetSummary, latestActivity: { ...latestActivity, text: 'a'.repeat(1000) } } },
    { target: { ...targetSummary, context: { ...context, limitTokens: null, updatedAt: contextAt } } },
  ]) {
    const responseOverride = t.mock.method(
      monitor.gateway,
      'requestJson',
      (...args: Parameters<typeof forward>) =>
        args[0] === to.workspace.id && args[3] === previewPath
          ? Promise.resolve({ status: 200, body })
          : forward(...args),
    );
    const result = (await (await get(executions)).json()) as MainNodeExecutions;
    assert.equal(result.state, 'available');
    assert.deepEqual(result.records[0]?.target, { state: 'available', session: targetSummary });
    responseOverride.mock.restore();
  }

  // Clients predating the execution projections return the existing missing-route response.
  let legacy: string | undefined;
  const forwarded: string[] = [];
  monitor.gateway.requestJson = (...args) => {
    forwarded.push(args[3]);
    return legacy === args[0] && /\/main-node(?:-execution|\/execution-counts)/.test(args[3])
      ? Promise.resolve({ status: 404, body: { error: '接口不存在' } })
      : forward(...args);
  };
  assert.deepEqual(await (await get(counts)).json(), expectedCounts);
  assert.equal(forwarded.length, 1);
  assert.match(forwarded[0], /^\/api\/sessions\/main-node\/execution-counts\?/);
  legacy = to.workspace.id;
  const olderTarget = (await (await get(executions)).json()) as MainNodeExecutions;
  assert.equal(
    olderTarget.state === 'available' && olderTarget.records[0]?.target.state,
    'upgrade',
  );
  legacy = from.workspace.id;
  assert.deepEqual(await (await get(executions)).json(), { state: 'source-upgrade' });
  assert.deepEqual(await (await get(counts)).json(), { state: 'source-upgrade' });
  monitor.gateway.requestJson = forward;

  const checkOffline = async (activities: Record<string, MainNodeExecutionActivity>) => {
    assert.ok(workerClient);
    await workerClient.close();
    workerClient = undefined;
    await until(() => !monitor.gateway.list(false).find(({ id }) => id === to.workspace.id)?.online);
    const offline = (await (await get(executions)).json()) as MainNodeExecutions;
    assert.equal(offline.state === 'available' && offline.records[0]?.target.state, 'offline');
    assert.deepEqual(await (await get(counts)).json(), expectedCounts);
    assert.deepEqual(await (await get(activity)).json(), { ...expectedCounts, activities });
  };
  await checkOffline({});
  workerClient = await start(worker, to, workerProject);
  await until(() => !!workerClient?.connected);
  const workerNotifications = workerClient.notifications;

  const runningParents = parents + '?status=running';
  const insertTurn = 'INSERT INTO thread_turns VALUES(?,?,?,?,?,?)';
  const completeTurn = "UPDATE thread_turns SET status='completed',completed_at=? WHERE thread_id=? AND turn_id=?";
  const startedAt = Math.floor(Date.now() / 1000);
  const parentTurn = randomUUID();
  const workerTurns = worker.hist.prepare(insertTurn);
  workerTurns.run(ids.modern, randomUUID(), 2, 'completed', startedAt, startedAt);
  await workerClient.source.refresh(true);
  assert.equal((await (await get(runningParents)).json()).total, 0,
    'the old dispatched turn is running after the target session has completed');
  main.hist.prepare(insertTurn).run(ids.modern, parentTurn, 2, 'inProgress', startedAt, null);
  await mainClient.source.refresh(true);
  const activeParent = await (await get(runningParents)).json();
  assert.equal(activeParent.total, 1);
  assert.equal(activeParent.sessions[0].status, 'running');
  assert.equal(activeParent.sessions[0].executionActivity?.running ?? false, false);

  const completedAt = Math.floor(Date.now() / 1000);
  const finishedAt = completedAt * 1000;
  main.hist.prepare(completeTurn).run(completedAt, ids.modern, parentTurn);
  worker.hist.prepare(completeTurn).run(completedAt, ids.modern, dispatchedTurn.turnId);
  workerTurns.run(ids.modern, randomUUID(), 3, 'inProgress', completedAt, null);
  await Promise.all([mainClient.source.refresh(true), workerClient.source.refresh(true)]);
  const activeChild = await (await get(runningParents)).json();
  assert.equal(activeChild.total, 1);
  assert.equal(activeChild.sessions[0].status, 'completed');
  assert.deepEqual(activeChild.sessions[0].executionActivity, { running: true, updatedAt: finishedAt });

  // The persisted turn outcome remains readable after the live target snapshot disappears.
  const dispatch = () => monitor.notifications.mainNodeTasks!.overviewDispatches(from.workspace.id, [ids.modern])[0]?.result;
  await until(async () => {
    await workerNotifications.poll();
    return dispatch()?.status === 'completed';
  }, 'Target completion was not persisted');
  assert.equal(dispatch()?.finishedAt, finishedAt);
  await checkOffline({ [ids.modern]: { running: false, updatedAt: finishedAt } });

  workerClient = await start(worker, to, workerProject, 'created');
  await until(() => !!workerClient?.connected);
  const restricted = await (await get(overviewRoute)).json() as MainNodeOverviewBase;
  assert.deepEqual((await (await get(`${workspaceRoute}?snapshot=${restricted.snapshot}`)).json()).standalone, []);
  const hidden = (await (await get(executions)).json()) as MainNodeExecutions;
  assert.equal(hidden.state, 'available');
  assert.deepEqual(hidden.records[0]?.target, { state: 'missing-session' });
  assert.equal((await get(attentionRoute, owner.token)).status, 404);
  await mainClient.close();
  mainClient = undefined;
  await until(
    () => !monitor.gateway.list(false).find(({ id }) => id === from.workspace.id)?.online,
  );
  assert.deepEqual(await (await get(executions)).json(), { state: 'source-offline' });
  assert.deepEqual(await (await get(counts)).json(), { state: 'source-offline' });
});
