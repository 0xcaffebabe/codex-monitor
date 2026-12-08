import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { passwordHash } from '../server/auth.js';
import { MonitorClient } from '../server/client/connection.js';
import { ControlError } from '../server/control-error.js';
import { requestGuard } from '../server/http/security.js';
import { createMonitorServer } from '../server/server-app.js';
import { FixtureDesktop, projectId } from './control-fixture.js';
import { fixture, ids } from './fixture.js';

const modern = '2026-07-28';
const legacy = '2025-11-25';
const accept = 'application/json, text/event-stream';

async function setup(t: TestContext) {
  const central = fixture();
  const config = { ...central.config, dataDir: path.join(central.root, 'central') };
  const service = createMonitorServer(config);
  const server = createServer(service.app);
  service.gateway.attach(server, requestGuard(config));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const clients: MonitorClient[] = [];
  const data = [central];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await service.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const f of data) {
      f.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  const owner = await service.auth.setup('owner', 'an-isolated-password');
  const login = service.auth.issue(owner, 'fixture').token;
  const viewerId = randomUUID();
  service.auth.db
    .prepare('INSERT INTO users VALUES(?,?,?,?,?)')
    .run(viewerId, 'viewer', await passwordHash('another-test-password'), 'viewer', Date.now());
  const viewer = service.auth.issue(
    { id: viewerId, username: 'viewer', role: 'viewer' },
    'fixture',
  ).token;

  const settings = (method = 'GET', token = login) =>
    fetch(base + '/api/mcp/settings', {
      method,
      headers: { Authorization: 'Bearer ' + token },
    });
  const issue = async () => {
    const response = await settings('POST');
    assert.equal(response.status, 201);
    return (await response.json()) as { token: string; issuedAt: number };
  };
  const rpc = (
    token: string,
    method: string,
    params: object = {},
    version = modern,
    headers?: HeadersInit,
  ) =>
    fetch(base + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: accept,
        'Content-Type': 'application/json',
        ...(version === modern
          ? {
              'MCP-Protocol-Version': modern,
              'Mcp-Method': method,
              ...('name' in params && { 'Mcp-Name': String(params.name) }),
            }
          : method !== 'initialize'
            ? { 'MCP-Protocol-Version': legacy }
            : {}),
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params:
          version === modern
            ? {
                ...params,
                _meta: {
                  'io.modelcontextprotocol/protocolVersion': modern,
                  'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
                  'io.modelcontextprotocol/clientCapabilities': {},
                },
              }
            : params,
      }),
    });

  async function result(response: Response) {
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.text();
    const json = response.headers.get('content-type')?.includes('text/event-stream')
      ? body
          .split('\n')
          .find((line) => line.startsWith('data: '))
          ?.slice(6)
      : body;
    assert.ok(json, body);
    const message = JSON.parse(json!);
    assert.ok(message.result, JSON.stringify(message.error));
    return message.result;
  }
  const call = async (token: string, tool: string, args: object, version = modern) => {
    const output = await result(
      await rpc(
        token,
        'tools/call',
        {
          name: 'codex_monitor_' + tool,
          arguments: args,
        },
        version,
      ),
    );
    return output.isError ? JSON.parse(output.content[0].text) : output.structuredContent;
  };
  async function connect(name: string, shared = false) {
    const local = fixture();
    data.push(local);
    local.state.prepare('UPDATE threads SET title=? WHERE id=?').run(name, ids.modern);
    const registered = service.gateway.store.create(name);
    const control = new FixtureDesktop(local);
    const client = await MonitorClient.start({
      config: local.config,
      serverUrl: base,
      workspaceId: registered.workspace.id,
      key: registered.key,
      services: { control, ...(shared && { store: service.auth }) },
      reconnectMs: 20,
    });
    clients.push(client);
    await until(() => client.connected);
    return { local, control, client, workspaceId: registered.workspace.id };
  }
  return { base, service, settings, issue, rpc, result, call, connect, login, viewer };
}

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 8000;
  do {
    if (await check()) return;
    await delay(30);
  } while (Date.now() < deadline);
  assert.fail('MCP fixture timed out');
}

test('one administrator-issued token authenticates both MCP protocol revisions and can be replaced', async (t) => {
  const app = await setup(t);
  assert.deepEqual(await (await app.settings()).json(), { issuedAt: null });
  assert.equal((await app.settings('POST', app.viewer)).status, 403);
  assert.equal((await app.rpc(app.login, 'tools/list')).status, 401);
  const first = await app.issue();
  assert.deepEqual(await (await app.settings()).json(), { issuedAt: first.issuedAt });
  assert.equal((await app.settings('GET', first.token)).status, 401);
  const users = await fetch(app.base + '/api/users', {
    headers: { Authorization: 'Bearer ' + app.login },
  });
  assert.deepEqual(
    (await users.json()).users.map((user: { username: string }) => user.username),
    ['owner', 'viewer'],
  );
  const stored = app.service.auth.db.prepare('SELECT token_hash FROM mcp_credential').get()!;
  assert.match(String(stored.token_hash), /^[a-f0-9]{64}$/);
  assert.equal(String(stored.token_hash).includes(first.token), false);
  assert.equal(
    (
      await app.rpc(first.token, 'tools/list', {}, modern, {
        Origin: 'https://unrelated.example',
      })
    ).status,
    403,
  );

  const initialize = await app.result(
    await app.rpc(
      first.token,
      'initialize',
      {
        protocolVersion: legacy,
        capabilities: {},
        clientInfo: { name: 'fixture', version: '1' },
      },
      legacy,
    ),
  );
  assert.equal(initialize.protocolVersion, legacy);
  const names = [
    'append_message',
    'create_session',
    'get_request_receipt',
    'get_session',
    'list_projects',
    'list_sessions',
    'list_workspaces',
    'read_session_messages',
  ].map((name) => 'codex_monitor_' + name);
  for (const version of [modern, legacy]) {
    const response = await app.rpc(first.token, 'tools/list', {}, version);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const list = await app.result(response);
    assert.deepEqual(list.tools.map((tool: { name: string }) => tool.name).sort(), names);
    assert.deepEqual(await app.call(first.token, 'list_workspaces', {}, version), {
      workspaces: [],
    });
  }
  const second = await app.issue();
  assert.equal((await app.rpc(first.token, 'tools/list')).status, 401);
  assert.equal((await app.rpc(second.token, 'tools/list')).status, 200);
  assert.equal((await app.settings('DELETE')).status, 204);
  assert.equal((await app.rpc(second.token, 'tools/list')).status, 401);
});

test('MCP reads workspace-specific SQLite and JSONL history through the encrypted gateway', async (t) => {
  const app = await setup(t);
  const a = await app.connect('MCP Alpha');
  const b = await app.connect('MCP Beta');
  const offline = app.service.gateway.store.create('MCP offline').workspace.id;
  const { token } = await app.issue();
  const workspaces = await app.call(token, 'list_workspaces', {});
  assert.equal(workspaces.workspaces.length, 3);
  assert.equal(
    workspaces.workspaces.find((row: { workspaceId: string }) => row.workspaceId === a.workspaceId)
      .mcpTools,
    true,
  );
  assert.equal(
    (await app.call(token, 'list_sessions', { workspaceId: offline })).code,
    'WORKSPACE_OFFLINE',
  );
  for (const workspace of [a, b]) {
    const projects = await app.call(token, 'list_projects', { workspaceId: workspace.workspaceId });
    assert.deepEqual(projects.projects, [{ projectId, name: 'work' }]);
    const running = await app.call(token, 'list_sessions', {
      workspaceId: workspace.workspaceId,
      status: 'running',
    });
    assert.deepEqual(
      running.sessions.map((session: { sessionId: string }) => session.sessionId),
      [ids.modern],
    );
    const session = await app.call(token, 'get_session', {
      workspaceId: workspace.workspaceId,
      sessionId: ids.modern,
    });
    assert.equal(session.title, workspace === a ? 'MCP Alpha' : 'MCP Beta');
    assert.equal('cwd' in session, false);
  }
  const one = await app.call(token, 'list_sessions', { workspaceId: a.workspaceId, limit: 1 });
  assert.ok(one.nextCursor);
  const args = { workspaceId: a.workspaceId, cursor: one.nextCursor, limit: 1 };
  const two = await app.call(token, 'list_sessions', args);
  assert.notEqual(one.sessions[0].sessionId, two.sessions[0].sessionId);
  assert.equal(
    (await app.call(token, 'list_sessions', { ...args, workspaceId: b.workspaceId })).code,
    'INVALID_CURSOR',
  );

  const sql = await app.call(token, 'read_session_messages', {
    workspaceId: a.workspaceId,
    sessionId: ids.modern,
  });
  assert.ok(sql.messages.some((item: { role: string }) => item.role === 'user'));
  assert.ok(
    sql.messages.every((item: { role: string }) => ['user', 'assistant'].includes(item.role)),
  );
  assert.doesNotMatch(JSON.stringify(sql), /authentication verified|检查权限边界/);
  const jsonl = await app.call(
    token,
    'read_session_messages',
    { workspaceId: a.workspaceId, sessionId: ids.legacy },
    legacy,
  );
  assert.match(JSON.stringify(jsonl), /旧版会话读取成功/);
});

test('MCP reuses existing Client writes, deduplication and receipts across token rotation', async (t) => {
  const app = await setup(t);
  const a = await app.connect('writer');
  const b = await app.connect('other workspace', true);
  const { workspaceId } = a;
  const { token } = await app.issue();
  const create = { workspaceId, projectId, requestId: randomUUID(), prompt: 'isolated creation' };
  const results = await Promise.all([
    app.call(token, 'create_session', create),
    app.call(token, 'create_session', create),
  ]);
  assert.equal(results[0].state, 'succeeded');
  assert.deepEqual(results[0], results[1]);
  assert.equal(a.control.creates, 1);
  assert.equal(b.control.creates, 0);
  assert.equal(
    (await app.call(token, 'create_session', { ...create, prompt: 'different' })).code,
    'REQUEST_ID_CONFLICT',
  );
  assert.equal(
    (
      await app.call(token, 'get_request_receipt', {
        workspaceId: b.workspaceId,
        requestId: create.requestId,
      })
    ).code,
    'NOT_FOUND',
  );
  const local = await app.call(token, 'create_session', { ...create, workspaceId: b.workspaceId });
  assert.equal(local.state, 'succeeded');
  assert.equal(b.control.creates, 1);

  const append = {
    workspaceId,
    sessionId: ids.modern,
    requestId: randomUUID(),
    prompt: '/goal literal message',
  };
  assert.equal((await app.call(token, 'append_message', append)).state, 'succeeded');
  assert.equal(a.control.lastSend.channel, 'desktop');
  assert.equal((await app.call(token, 'append_message', append)).state, 'succeeded');
  assert.equal(a.control.sends, 2);
  const history = await app.call(token, 'read_session_messages', {
    workspaceId,
    sessionId: ids.modern,
  });
  assert.match(JSON.stringify(history.messages), /\/goal literal message/);

  a.control.compacting = true;
  const queued = { ...append, requestId: randomUUID(), nextTurn: true };
  assert.equal((await app.call(token, 'append_message', queued)).state, 'queued');
  const replaced = await app.issue();
  a.control.compacting = false;
  await until(
    async () =>
      (
        await app.call(replaced.token, 'get_request_receipt', {
          workspaceId,
          requestId: queued.requestId,
        })
      ).state === 'succeeded',
  );
  assert.equal(a.control.sends, 3);

  const partlyCreated = randomUUID();
  a.control.create = async () => {
    throw new ControlError(
      `会话 ${partlyCreated} 已创建，但首条消息结果待确认，请打开此会话检查，勿重复创建。`,
      true,
      502,
    );
  };
  const partial = { ...create, requestId: randomUUID() };
  const outcome = await app.call(replaced.token, 'create_session', partial);
  assert.equal(outcome.state, 'unknown');
  assert.equal(outcome.sessionId, partlyCreated);
  assert.deepEqual(
    await app.call(replaced.token, 'get_request_receipt', {
      workspaceId,
      requestId: partial.requestId,
    }),
    outcome,
  );
});
