import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MonitorClient } from '../server/client/connection.js';
import { requestGuard } from '../server/http/security.js';
import { createMonitorServer } from '../server/server-app.js';
import { CodexSource } from '../server/source.js';
import type { MainNodeExecutions, MainNodeSettings } from '../src/control-types.js';
import { FixtureDesktop, projectId } from './control-fixture.js';
import {
  appendExecutions,
  executionEvent,
  executionLog,
  firstDispatch,
  fixturePrompt,
  originTurn,
} from './execution-fixture.js';
import { fixture, ids } from './fixture.js';

test('execution evidence matches the native result and deduplicates retries, receipt lookups and continuations', async (t) => {
  const data = fixture();
  const source = new CodexSource(data.home);
  t.after(() => {
    source.close();
    data.close();
    rmSync(data.root, { recursive: true, force: true });
  });
  const project = (await source.get(ids.modern))!.cwd;
  const counts = (ids: string[]) =>
    source.mainNodeExecutionCounts(ids, project, new AbortController().signal);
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

async function until(check: () => boolean) {
  const deadline = Date.now() + 6000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Workspace connection timed out');
    await delay(25);
  }
}

test('Main Node execution API enforces the configured source and obtains a scoped target summary', async (t) => {
  const main = fixture(),
    worker = fixture();
  const sourceProject = path.join(main.root, 'main-node');
  const targetUpdatedAt = Date.now() - 120_000 + 0.25;
  const targetSummary = { title: '更新任务台布局', project: 'codex-monitor', status: 'running' };
  main.state.prepare('UPDATE threads SET cwd=? WHERE id=?').run(sourceProject, ids.modern);
  worker.state
    .prepare('UPDATE threads SET cwd=?,title=?,updated_at_ms=? WHERE id=?')
    .run(path.join(worker.root, 'codex-monitor'), targetSummary.title, targetUpdatedAt, ids.modern);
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
  const start = (data: typeof main, registration: typeof from, project: string) =>
    MonitorClient.start({
      config: { ...data.config, desktopAutoStart: false },
      serverUrl: url,
      workspaceId: registration.workspace.id,
      key: registration.key,
      services: { control: new FixtureDesktop(data, 0, project) },
    });
  mainClient = await start(main, from, sourceProject);
  workerClient = await start(worker, to, path.join(worker.root, 'codex-monitor'));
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
  const summaryPath = `/api/sessions/${ids.modern}/main-node-execution-target`;
  const activityPath = `${summaryPath}?includeUpdatedAt=1`;
  const expectedCounts = {
    state: 'available',
    counts: { [ids.modern]: { count: 1, limited: false } },
  };
  assert.equal((await get(executions, '')).status, 401);
  assert.equal((await get(counts, '')).status, 401);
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
  for (const endpoint of ['main-node/execution-counts', 'MAIN-NODE/EXECUTION-COUNTS']) {
    assert.equal(
      (await get(`/api/workspaces/${from.workspace.id}/sessions/${endpoint}?ids=${ids.modern}`))
        .status,
      404,
    );
  }
  assert.equal(
    (await get(activityPath.replace('/api/', `/api/workspaces/${to.workspace.id}/`))).status,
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
          session: { ...targetSummary, updatedAt: targetUpdatedAt },
        },
      },
    ],
  });

  const forward = monitor.gateway.requestJson.bind(monitor.gateway);
  const oldServerResponse = await forward(
    to.workspace.id,
    () => monitor.auth.authenticate(viewer.token),
    'GET',
    summaryPath,
    undefined,
    new AbortController().signal,
  );
  assert.deepEqual(oldServerResponse, { status: 200, body: { target: targetSummary } });

  // Older Clients ignore the query, and an invalid optional time should also leave the summary usable.
  for (const body of [
    oldServerResponse.body,
    { target: { ...targetSummary, updatedAt: 8.64e15 + 1 } },
  ]) {
    const responseOverride = t.mock.method(
      monitor.gateway,
      'requestJson',
      (...args: Parameters<typeof forward>) =>
        args[0] === to.workspace.id && args[3] === activityPath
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
  legacy = undefined;

  await workerClient.close();
  workerClient = undefined;
  await until(() => !monitor.gateway.list(false).find(({ id }) => id === to.workspace.id)?.online);
  const offline = (await (await get(executions)).json()) as MainNodeExecutions;
  assert.equal(offline.state === 'available' && offline.records[0]?.target.state, 'offline');
  assert.deepEqual(await (await get(counts)).json(), expectedCounts);
  await mainClient.close();
  mainClient = undefined;
  await until(
    () => !monitor.gateway.list(false).find(({ id }) => id === from.workspace.id)?.online,
  );
  assert.deepEqual(await (await get(executions)).json(), { state: 'source-offline' });
  assert.deepEqual(await (await get(counts)).json(), { state: 'source-offline' });
});
