import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import os from 'node:os';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { passwordHash } from '../server/auth.js';
import { MonitorClient } from '../server/client/connection.js';
import { ControlError } from '../server/control-error.js';
import type { DesktopControl } from '../server/desktop.js';
import { requestGuard } from '../server/http/security.js';
import { mainNodeOriginHeader } from '../server/main-node-permissions.js';
import { createMonitorServer } from '../server/server-app.js';
import { connectionProof, PROTOCOL_VERSION, readFrame, sendFrame, startClientChannel } from '../server/transport/protocol.js';
import { ApprovalFixtureDesktop } from './approval-fixture.js';
import { seedComputerUse, screenshot } from './computer-use-fixture.js';
import { projectId } from './control-fixture.js';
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
      const key = createHash('sha256').update(path.resolve(f.data)).digest('hex').slice(0, 16);
      rmSync(path.join(os.tmpdir(), 'codex-monitor-uploads-' + key), {
        recursive: true,
        force: true,
      });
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
    signal?: AbortSignal,
  ) =>
    fetch(base + '/mcp', {
      method: 'POST',
      signal,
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

  async function envelope(response: Response) {
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.text();
    const json = response.headers.get('content-type')?.includes('text/event-stream')
      ? body
          .split('\n')
          .find((line) => line.startsWith('data: '))
          ?.slice(6)
      : body;
    assert.ok(json, body);
    return JSON.parse(json!);
  }
  async function result(response: Response) {
    const message = await envelope(response);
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
    const project = path.join(local.root, 'project');
    mkdirSync(project);
    local.state
      .prepare('UPDATE threads SET title=?,cwd=? WHERE id=?')
      .run(name, project, ids.modern);
    const registered = service.gateway.store.create(name);
    const control = new ApprovalFixtureDesktop(local, 0, project);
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
    return { local, control, client, project, workspaceId: registered.workspace.id };
  }
  async function closeClient(client: MonitorClient) {
    const index = clients.indexOf(client);
    if (index >= 0) clients.splice(index, 1);
    await client.close();
  }
  return { base, service, settings, issue, rpc, envelope, result, call, connect, closeClient, login, viewer };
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
  for (const method of ['GET', 'POST', 'DELETE'])
    assert.equal((await app.settings(method, first.token)).status, 401);
  for (const route of ['/api/auth/me', '/api/auth/devices', '/api/users']) {
    const response = await fetch(app.base + route, {
      headers: { Authorization: 'Bearer ' + first.token },
    });
    assert.equal(response.status, 401);
  }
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
  const existing = [
    'append_message',
    'create_session',
    'get_request_receipt',
    'get_session',
    'get_turn_wait',
    'list_projects',
    'list_sessions',
    'list_workspaces',
    'read_session_messages',
    'read_turn',
    'register_turn_wait',
    'rename_session',
    'rename_workspace',
    'upload_attachment',
    'wait_for_turns',
  ].map((name) => 'codex_monitor_' + name);
  const removed = [
    'get_server_settings',
    'update_server',
    'update_workspace_client',
    'get_usage',
    'get_sub2api_settings',
    'set_sub2api_settings',
    'clear_sub2api_settings',
    'list_sub2api_accounts',
    'get_sub2api_account_details',
    'get_sub2api_account_credits',
    'list_sub2api_calls',
    'list_sub2api_keys',
    'get_notifications',
    'set_notification_settings',
    'test_notification',
    'list_notification_watches',
    'set_notification_watch',
    'list_completion_notifications',
    'dismiss_completion_notifications',
  ].map((name) => 'codex_monitor_' + name);
  let names: string[] | undefined;
  for (const version of [modern, legacy]) {
    const response = await app.rpc(first.token, 'tools/list', {}, version);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const list = await app.result(response);
    const actual = list.tools.map((tool: { name: string }) => tool.name).sort();
    assert.equal(new Set(actual).size, 47);
    assert.equal(actual.length, 47);
    assert.ok(existing.every((name) => actual.includes(name)));
    for (const name of removed) {
      assert.ok(!actual.includes(name), name);
      const reply = await app.envelope(await app.rpc(first.token, 'tools/call', { name, arguments: {} }, version));
      assert.deepEqual(reply.error, { code: -32602, message: `Tool ${name} not found` });
      assert.equal(reply.result, undefined);
    }
    assert.ok(
      !actual.some((name: string) =>
        /(?:^|_)(?:login|logout|password|devices?|users?|token)(?:_|$)|connection_key|raw_api/.test(
          name,
        ),
      ),
    );
    if (names) assert.deepEqual(actual, names);
    names = actual;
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

test('MCP uploads caller bytes, binds them to the target workspace and retries without dispatching twice', async (t) => {
  const app = await setup(t);
  const a = await app.connect('receives files');
  const b = await app.connect('other workspace');
  const { workspaceId } = a;
  const { token } = await app.issue();
  const callerBytes = randomBytes(135 * 1024); // Larger than both the JSON API limit and a tunnel frame.
  const callerFile = path.join(a.local.root, 'caller-input.bin');
  writeFileSync(callerFile, callerBytes);
  const request = {
    workspaceId,
    requestId: randomUUID(),
    name: '测 试.bin',
    contentBase64: readFileSync(callerFile).toString('base64'),
  };
  const upload = (input: object) => app.call(token, 'upload_attachment', input, legacy);
  const [first, retry] = await Promise.all([upload(request), upload(request)]);
  assert.deepEqual(first, retry);
  const { id, size } = first.attachment;
  assert.equal(size, callerBytes.length);
  assert.equal(
    (await upload({ ...request, contentBase64: 'dGVzdA==' })).code,
    'REQUEST_ID_CONFLICT',
  );
  assert.equal((await upload({ ...request, contentBase64: '/////=' })).code, 'INVALID_ARGUMENT');
  const other = await upload({ ...request, workspaceId: b.workspaceId });
  assert.notEqual(other.attachment.id, id);

  const create = {
    workspaceId,
    projectId,
    requestId: randomUUID(),
    prompt: 'first input',
    attachments: [id],
  };
  const foreign = await app.call(token, 'create_session', {
    ...create,
    workspaceId: b.workspaceId,
  });
  assert.equal(foreign.state, 'failed');
  assert.match(foreign.error, /附件不存在/);
  assert.equal(b.control.creates, 0);
  const [created, createdAgain] = await Promise.all([
    app.call(token, 'create_session', create),
    app.call(token, 'create_session', create),
  ]);
  assert.equal(created.state, 'succeeded');
  assert.deepEqual(createdAgain, created);
  assert.equal(a.control.creates, 1);
  const { sessionId } = created;
  const history = () => app.call(token, 'read_session_messages', { workspaceId, sessionId });
  const sent = (await history()).messages.find((m: { role: string }) => m.role === 'user').text;
  const destination = sent.split('\n').at(-1).slice(2);
  assert.notEqual(destination, callerFile);
  assert.deepEqual(readFileSync(destination), callerBytes);
  assert.equal(
    (await app.call(token, 'remove_attachment', { workspaceId, attachmentId: id })).code,
    'CONFLICT',
  );
  assert.equal(
    (
      await app.call(token, 'read_attachment', {
        workspaceId: b.workspaceId,
        attachmentId: id,
      })
    ).code,
    'INVALID_ARGUMENT',
  );
  let offset: number | null = 0;
  const chunks: Buffer[] = [];
  do {
    const result = await app.call(token, 'read_attachment', {
      workspaceId,
      attachmentId: id,
      offset,
    });
    chunks.push(Buffer.from(result.contentBase64, 'base64'));
    offset = result.nextOffset as number | null;
  } while (offset !== null);
  assert.deepEqual(Buffer.concat(chunks), callerBytes);

  const second = await upload({
    ...request,
    name: 'followup.txt',
    requestId: randomUUID(),
    contentBase64: Buffer.from('follow-up bytes').toString('base64'),
  });
  const append = {
    workspaceId,
    sessionId,
    requestId: randomUUID(),
    prompt: '/goal literal with attachment',
    attachments: [second.attachment.id],
    nextTurn: true,
  };
  a.control.compacting = true;
  assert.equal((await app.call(token, 'append_message', append)).state, 'queued');
  assert.equal(
    (await app.call(token, 'append_message', { ...append, attachments: [id] })).code,
    'REQUEST_ID_CONFLICT',
  );
  assert.equal(
    (
      await app.call(token, 'append_message', {
        ...append,
        sessionId: ids.modern,
        workspaceId: b.workspaceId,
      })
    ).code,
    'INVALID_ARGUMENT',
  );
  const { token: newToken } = await app.issue();
  a.control.compacting = false;
  await until(
    async () =>
      (
        await app.call(newToken, 'get_request_receipt', {
          workspaceId,
          requestId: append.requestId,
        })
      ).state === 'succeeded',
  );
  assert.equal((await app.call(newToken, 'append_message', append)).state, 'succeeded');
  assert.equal(a.control.sends, 2);
  const latest = await app.call(newToken, 'read_session_messages', { workspaceId, sessionId });
  const followup = latest.messages.find(
    (m: { role: string; text: string }) => m.role === 'user' && m.text.startsWith('/goal literal'),
  );
  assert.equal(readFileSync(followup.text.split('\n').at(-1).slice(2), 'utf8'), 'follow-up bytes');

  const unused = await app.call(newToken, 'upload_attachment', {
    ...request,
    requestId: randomUUID(),
    contentBase64: '',
  });
  assert.equal(unused.attachment.size, 0);
  assert.deepEqual(
    await app.call(newToken, 'remove_attachment', {
      workspaceId,
      attachmentId: unused.attachment.id,
    }),
    { workspaceId, status: 204, data: null },
  );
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

test('MCP renames the scoped running session and returns its saved title without submitting input', async (t) => {
  const app = await setup(t);
  const target = await app.connect('fixture main');
  const other = await app.connect('fixture other');
  const { token } = await app.issue();
  const scope = { workspaceId: target.workspaceId, sessionId: ids.modern };
  const title = '完善 Main Code 登录入口与全览交互';
  const tool = 'codex_monitor_rename_session';
  const writeCalls: { sessionId: string; title: string }[] = [];

  // Simulate Codex persisting a native title. The MCP, gateway and readers are real.
  Object.assign(target.control, {
    async renameSession(sessionId: string, title: string, authorize: () => Promise<void>) {
      await authorize();
      writeCalls.push({ sessionId, title });
      writeFileSync(path.join(target.local.home, 'session_index.jsonl'), JSON.stringify({
        id: sessionId, thread_name: title,
      }) + '\n');
    },
  });
  const listed = await app.result(await app.rpc(token, 'tools/list'));
  const rename = listed.tools.find(({ name }: { name: string }) => name === tool);
  assert.deepEqual(rename?.inputSchema.required, ['workspaceId', 'sessionId', 'title']);
  assert.equal(rename.annotations.readOnlyHint, false);

  const before = await app.call(token, 'get_session', scope);
  const messages = await app.call(token, 'read_session_messages', scope);
  assert.equal(before.status, 'running');
  assert.deepEqual(
    await app.call(token, 'rename_session', { ...scope, title: '  ' + title.replace(' ', '\n') + '  ' }),
    { workspaceId: scope.workspaceId, status: 200, data: { sessionId: scope.sessionId, title } },
  );
  assert.deepEqual(await app.call(token, 'get_session', scope), { ...before, title });
  assert.deepEqual(await app.call(token, 'read_session_messages', scope), messages);
  const list = await app.call(token, 'list_sessions', { workspaceId: scope.workspaceId, q: title });
  assert.deepEqual(list.sessions.map(({ title }: { title: string }) => title), [title]);
  assert.equal((await app.call(token, 'get_session', { ...scope, workspaceId: other.workspaceId })).title, 'fixture other');
  assert.equal(target.control.sends, 0);

  for (const args of [{ title: ' \n\t ' }, { title: '😀'.repeat(61) }, { sessionId: '../not-a-session' }]) {
    const invalid = await app.result(await app.rpc(token, 'tools/call', {
      name: tool, arguments: { ...scope, title, ...args },
    }));
    assert.equal(invalid.isError, true);
  }
  assert.equal((await app.call(token, 'rename_session', { ...scope, sessionId: randomUUID(), title })).code, 'NOT_FOUND');
  assert.equal((await app.call(token, 'rename_session', { ...scope, sessionId: ids.archived, title })).code, 'CONFLICT');
  assert.equal((await app.call(token, 'rename_session', { ...scope, sessionId: ids.child, title })).code, 'CONFLICT');
  assert.equal((await app.rpc(app.viewer, 'tools/call', {
    name: tool, arguments: { ...scope, title },
  })).status, 401);
  assert.equal((await fetch(`${app.base}/api/workspaces/${scope.workspaceId}/sessions/${scope.sessionId}/title`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + app.viewer, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  })).status, 403);
  await app.closeClient(target.client);
  await until(() => !app.service.gateway.list(false).find(({ id }) => id === scope.workspaceId)?.online);
  assert.equal((await app.call(token, 'rename_session', { ...scope, title })).code, 'WORKSPACE_OFFLINE');
  assert.deepEqual(writeCalls, [{ sessionId: scope.sessionId, title }]);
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

function holdFixtureTurns(target: { local: ReturnType<typeof fixture>; control: ApprovalFixtureDesktop }) {
  const { hist } = target.local;
  const latest = (id: string) => String(hist.prepare(
    'SELECT turn_id FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1',
  ).get(id)!.turn_id);
  const status = (sessionId: string, turnId: string, state: string) =>
    hist.prepare('UPDATE thread_turns SET status=?,completed_at=? WHERE thread_id=? AND turn_id=?')
      .run(state, state === 'inProgress' ? null : Math.floor(Date.now() / 1000), sessionId, turnId);
  const send = target.control.send.bind(target.control);
  target.control.send = async (...args) => {
    const receipt = await send(...args);
    const turnId = latest(receipt.threadId);
    status(receipt.threadId, turnId, 'inProgress');
    return { ...receipt, turnCandidateId: turnId };
  };
  const create = target.control.create.bind(target.control);
  target.control.create = async (...args) => {
    const receipt = await create(...args);
    return { ...receipt, turnId: latest(receipt.threadId) };
  };
  return { status, latest };
}

test('MCP batch waits share encrypted terminal reports and bind active input and the next queued turn separately', async (t) => {
  const app = await setup(t);
  const a = await app.connect('batch A');
  const b = await app.connect('batch B');
  const left = holdFixtureTurns(a);
  const right = holdFixtureTurns(b);
  await until(() => !!a.client.notifications.completions.state() && !!b.client.notifications.completions.state());
  const { token } = await app.issue();
  const create = { workspaceId: a.workspaceId, requestId: randomUUID(), projectId, prompt: 'first round' };
  const { sessionId, turnId: firstId } = await app.call(token, 'create_session', create);
  assert.ok(firstId);
  const repeat = { workspaceId: a.workspaceId, requestId: randomUUID(), sessionId, prompt: 'active add' };
  assert.equal((await app.call(token, 'append_message', repeat)).state, 'succeeded');
  assert.equal(left.latest(sessionId), firstId);
  const next = { ...repeat, requestId: randomUUID(), nextTurn: true, prompt: 'second round' };
  assert.equal((await app.call(token, 'append_message', next)).state, 'queued');
  const interrupt = { workspaceId: b.workspaceId, requestId: randomUUID(), sessionId: ids.modern, prompt: 'right round' };
  assert.equal((await app.call(token, 'append_message', interrupt)).state, 'succeeded');
  const rightId = right.latest(ids.modern);
  const handles = (...inputs: { workspaceId: string; requestId: string }[]) =>
    inputs.map(({ workspaceId, requestId }) => ({ workspaceId, requestId }));
  const tracked = new Set<string>();
  const requestJson = app.service.gateway.requestJson.bind(app.service.gateway);
  app.service.gateway.requestJson = async (...args) => {
    const result = await requestJson(...args);
    tracked.add(args[0] + args[3]);
    return result;
  };
  const any = app.call(token, 'wait_for_turns', { requests: handles(repeat, interrupt), mode: 'any', timeoutMs: 6000 });
  const all = app.call(token, 'wait_for_turns', { requests: handles(next, interrupt), timeoutMs: 6000 }, legacy);
  await until(() => tracked.has(a.workspaceId + `/api/sessions/${sessionId}/turns/${firstId}?reply=false`) &&
    tracked.has(b.workspaceId + `/api/sessions/${ids.modern}/turns/${rightId}?reply=false`) &&
    tracked.has(a.workspaceId + '/api/control/requests/' + next.requestId));
  left.status(sessionId, firstId, 'completed');
  await a.client.notifications.poll();
  const one = await any;
  assert.equal(one.reason, 'condition_met');
  assert.deepEqual(one.results.map((result: { status: string }) => result.status), ['completed', 'running']);
  assert.equal(one.results[0].turnId, firstId);
  await until(() => left.latest(sessionId) !== firstId);
  const secondId = left.latest(sessionId);
  await a.client.notifications.poll();
  const pending = await app.call(token, 'wait_for_turns', { requests: handles(next), timeoutMs: 150 });
  assert.equal(pending.reason, 'timed_out');
  assert.equal(pending.results[0].turnId, secondId);
  left.status(sessionId, secondId, 'completed');
  right.status(ids.modern, rightId, 'interrupted');
  await Promise.all([a.client.notifications.poll(), b.client.notifications.poll()]);
  const batch = await all;
  assert.deepEqual(batch.results.map((result: { status: string }) => result.status), ['completed', 'interrupted']);
  assert.equal(batch.results[0].turnId, secondId);
  // The first turn was reported before registration, including for this second request in the turn.
  const after = await app.call(token, 'wait_for_turns', { requests: handles(create) });
  assert.equal(after.results[0].turnId, firstId);
  assert.equal(after.results[0].status, 'completed');
  assert.match((await app.call(token, 'read_turn', { workspaceId: a.workspaceId, sessionId, turnId: firstId })).reply, /active add/);
  assert.match((await app.call(token, 'read_turn', { workspaceId: a.workspaceId, sessionId, turnId: secondId })).reply, /second round/);
  assert.equal(app.service.auth.db.prepare(
    'SELECT count(*) AS n FROM turn_wait_outcomes WHERE workspace_id=? AND session_id=?',
  ).get(a.workspaceId, sessionId)!.n, 2);
});

test('MCP returns actionable approvals, structured input, failed delivery and cancellations without conflating turn failure or disconnect', async (t) => {
  const app = await setup(t);
  const a = await app.connect('actionable');
  const b = await app.connect('parallel');
  const turns = holdFixtureTurns(a);
  const parallel = holdFixtureTurns(b);
  await until(() => !!a.client.notifications.completions.state() && !!b.client.notifications.completions.state());
  const { token } = await app.issue();
  const workspaceId = a.workspaceId;
  const sessionId = ids.modern;
  const send = (requestId: string, nextTurn = false) =>
    app.call(token, 'append_message', { workspaceId, sessionId, requestId, prompt: 'actionable', nextTurn });
  const waitFor = (requestId: string, timeoutMs = 3000) =>
    app.call(token, 'wait_for_turns', { requests: [{ workspaceId, requestId }], timeoutMs });
  const requestId = randomUUID();
  await send(requestId);
  const turnId = turns.latest(sessionId);
  const sibling = { workspaceId: b.workspaceId, requestId: randomUUID() };
  const siblingStarted = await app.call(token, 'create_session', { ...sibling, projectId, prompt: 'independent' });
  assert.equal(siblingStarted.state, 'succeeded');
  assert.ok(siblingStarted.turnId);
  const waitBatch = (timeoutMs = 1000) => app.call(token, 'wait_for_turns', {
    requests: [{ workspaceId, requestId }, sibling], mode: 'all', timeoutMs,
  });
  const checkBlocker = async (kind: 'approval' | 'input') => {
    const batch = await waitBatch();
    assert.equal(batch.reason, 'condition_met');
    assert.deepEqual(batch.results.map(({ status }: { status: string }) => status), ['blocked', 'running']);
    assert.equal(batch.results[0].turnId, turnId);
    assert.equal(batch.results[0].blocker.kind, kind);
    assert.equal(batch.results[1].turnId, siblingStarted.turnId);
  };
  const approval = new AbortController();
  t.after(() => approval.abort());
  const reply = a.control.approvals.request('item/commandExecution/requestApproval', {
    threadId: sessionId, turnId, itemId: 'cmd', cwd: a.project, command: 'true',
  }, approval.signal);
  void reply.catch(() => {});
  await a.client.notifications.poll();
  await checkBlocker('approval');
  approval.abort();
  a.local.hist.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)').run(
    sessionId, turnId, randomUUID(), 1000, Date.now(),
    JSON.stringify({ type: 'agentMessage', questions: [{ question: 'Which option?', options: [] }] }),
    null, null,
  );
  await a.client.notifications.poll();
  await checkBlocker('input');
  const queued = randomUUID();
  assert.equal((await send(queued, true)).state, 'queued');
  assert.equal((await waitFor(queued, 50)).results[0].status, 'pending_delivery');
  await app.call(token, 'manage_request', { workspaceId, requestId: queued, action: 'cancel' });
  await a.client.notifications.poll();
  assert.equal((await waitFor(queued)).results[0].status, 'cancelled');
  turns.status(sessionId, turnId, 'failed');
  await a.client.notifications.poll();
  assert.equal((await waitFor(requestId)).results[0].status, 'failed');
  assert.equal((await waitBatch(50)).reason, 'timed_out');
  parallel.status(siblingStarted.sessionId, siblingStarted.turnId, 'completed');
  await b.client.notifications.poll();
  assert.deepEqual((await waitBatch()).results.map(({ status }: { status: string }) => status), ['failed', 'completed']);
  const failed = randomUUID();
  a.control.send = async () => { throw new ControlError('fixture rejected the send'); };
  assert.equal((await send(failed)).state, 'failed');
  assert.equal((await waitFor(failed)).results[0].status, 'delivery_failed');
  const offline = randomUUID();
  a.control.compacting = true;
  assert.equal((await send(offline, true)).state, 'queued');
  const waiting = waitFor(offline);
  await app.closeClient(a.client);
  assert.equal((await waiting).results[0].status, 'offline');
  assert.equal((await waitFor(requestId)).results[0].status, 'failed', 'persisted outcomes work offline');
});

test('a legacy Client without turn proof stays recoverable and aborting HTTP cancels its tunneled recovery', async (t) => {
  const app = await setup(t);
  const { token } = await app.issue();
  const { key, workspace: { id: workspaceId } } = app.service.gateway.store.create('legacy wait');
  const proof = connectionProof(key, workspaceId);
  const socket = new WebSocket(app.base.replace('http:', 'ws:') + '/api/clients/connect?workspace=' + workspaceId, {
    headers: { Authorization: proof },
  });
  t.after(() => socket.terminate());
  let channel = false;
  let held: string | undefined;
  let cancelled = false;
  const requestId = randomUUID();
  const dropped = randomUUID();
  const requests: string[] = [];
  socket.on('message', (raw) => {
    if (!channel) {
      startClientChannel(socket, key, raw.toString(), proof);
      channel = true;
      void sendFrame(socket, { type: 'hello', version: PROTOCOL_VERSION, hostname: 'legacy', platform: 'fixture' });
      return;
    }
    const frame = readFrame(socket, raw);
    if (frame.type === 'cancel' && held === frame.id) cancelled = true;
    if (frame.type !== 'request') return;
    requests.push(frame.path);
    if (frame.path.endsWith(dropped)) {
      held = frame.id;
      return;
    }
    const receipt = { state: 'succeeded', mode: 'create', threadId: ids.modern, requestId };
    const id = frame.id;
    void (async () => {
      await sendFrame(socket, { type: 'response', id, status: 200, headers: { 'content-type': 'application/json' } });
      await sendFrame(socket, { type: 'data', id, data: Buffer.from(JSON.stringify(receipt)).toString('base64') });
      await sendFrame(socket, { type: 'end', id });
    })();
  });
  await until(() => app.service.gateway.turnWaitConnection(workspaceId) === 'legacy');
  assert.equal((await app.call(token, 'create_session', { workspaceId, requestId, projectId, prompt: 'legacy' })).sessionId, ids.modern);
  const outcome = await app.call(token, 'wait_for_turns', { requests: [{ workspaceId, requestId }] });
  assert.equal(outcome.reason, 'condition_met');
  assert.deepEqual(outcome.results, [{
    workspaceId, requestId, sessionId: ids.modern, status: 'delivery_unconfirmed', deliveryState: 'succeeded',
  }]);
  assert.deepEqual(requests, ['/api/sessions', '/api/control/requests/' + requestId]);
  const abort = new AbortController();
  const request = app.rpc(token, 'tools/call', {
    name: 'codex_monitor_wait_for_turns',
    arguments: { requests: [{ workspaceId, requestId: dropped }] },
  }, modern, undefined, abort.signal).then(() => 'response', (error: Error) => error.name);
  await until(() => !!held);
  abort.abort();
  assert.equal(await request, 'AbortError');
  await until(() => cancelled);
});

test('MCP control, project and terminal tools use the same workspace APIs as the web', async (t) => {
  const app = await setup(t);
  const { workspaceId, control, project, local } = await app.connect('control workspace');
  const { token } = await app.issue();
  const call = (tool: string, args: object = {}) => app.call(token, tool, { workspaceId, ...args });
  const session = { sessionId: ids.modern };
  assert.equal((await call('get_workspace_overview')).data.source.available, true);
  assert.equal((await call('get_attention')).data.available, true);
  assert.equal((await call('get_control_options')).data.projects[0].id, projectId);
  assert.equal((await call('list_models')).data.models[0].model, 'gpt-6.1-sol');
  assert.equal(
    (await call('list_sessions', { archived: 'true' })).sessions[0].sessionId,
    ids.archived,
  );
  assert.equal(
    (await call('list_sessions', { q: 'control workspace' })).sessions[0].sessionId,
    ids.modern,
  );
  const detail = (await call('read_session_timeline', session)).data;
  assert.equal(detail.session.id, ids.modern);
  assert.ok(detail.events.length > 0);
  assert.equal((await call('read_session_outline', session)).status, 200);
  const exported = await call('export_session', { ...session, length: 128 });
  assert.match(exported.mimeType, /text\/markdown/);
  assert.equal(Buffer.from(exported.contentBase64, 'base64').length, 128);
  assert.equal(exported.nextOffset, 128);

  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' });
  const file = path.join(project, 'fixture.txt');
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'Monitor test');
  writeFileSync(file, 'original\n');
  git('add', 'fixture.txt');
  git('commit', '-qm', 'fixture commit');
  git('branch', 'test-branch');
  const target = { type: 'project', projectId };
  assert.ok(
    (await call('list_project_files', { target, search: 'fixture' })).data.entries.some(
      (entry: { name: string }) => entry.name === 'fixture.txt',
    ),
  );
  assert.equal(
    (await call('list_project_files', { target, path: '../' })).code,
    'INVALID_ARGUMENT',
  );
  assert.equal((await call('list_git_branches', { target })).status, 200);
  assert.equal((await call('switch_git_branch', { target, branch: 'test-branch' })).status, 200);
  writeFileSync(file, 'modified fixture\n');
  assert.match(JSON.stringify((await call('read_git', session)).data), /fixture\.txt/);
  assert.match(
    JSON.stringify((await call('read_git', { ...session, path: 'fixture.txt' })).data),
    /modified fixture/,
  );
  const report = path.join(project, 'report.png');
  const image = Buffer.from(screenshot.split(',')[1], 'base64');
  writeFileSync(report, image);
  local.append('[Fixture image](<' + report + '>)');
  seedComputerUse(local.home, local.hist);
  const events = (await call('read_session_timeline', { ...session, limit: 30 })).data.events;
  const referenced = events.find((event: { files?: unknown[] }) => event.files?.length);
  const link = { ...session, itemId: referenced.id, linkId: referenced.files[0].id };
  assert.equal((await call('preview_session_file', link)).data.kind, 'image');
  const imageRead = await call('download_session_file', { ...link, view: 'image' });
  assert.deepEqual(Buffer.from(imageRead.contentBase64, 'base64'), image);
  assert.ok((await call('read_computer_use', session)).data.steps.length > 0);
  const screen = await call('read_session_image', {
    ...session,
    source: 'computer-use',
    itemId: 'cu-0',
    index: 0,
  });
  assert.deepEqual(Buffer.from(screen.contentBase64, 'base64'), image);

  const command = (command: string, input: object = {}) =>
    call('run_session_command', { ...session, requestId: randomUUID(), command, ...input });
  assert.equal((await command('goal.set', { prompt: 'goal from MCP' })).data.state, 'succeeded');
  assert.match(JSON.stringify((await call('get_session_goal', session)).data), /goal from MCP/);
  assert.equal((await command('goal.clear')).data.state, 'succeeded');
  assert.equal((await command('compact')).data.state, 'succeeded');
  assert.equal(control.compactions, 1);
  const activeTurn = (await call('get_session_control', session)).data.turnId;
  assert.ok(activeTurn);
  local.hist
    .prepare("UPDATE thread_turns SET status='inProgress',completed_at=NULL WHERE turn_id=?")
    .run(activeTurn);
  assert.equal((await command('interrupt', { turnId: activeTurn })).data.state, 'succeeded');
  assert.equal(control.interruptions, 1);

  control.compacting = true;
  const queuedId = randomUUID();
  await call('append_message', {
    ...session,
    requestId: queuedId,
    prompt: 'cancel this',
    nextTurn: true,
  });
  assert.equal(
    (await call('manage_request', { requestId: queuedId, action: 'cancel' })).data.state,
    'cancelled',
  );
  control.compacting = false;
  const approval = await call('append_message', {
    ...session,
    requestId: randomUUID(),
    prompt: 'APPROVAL_TEST:file',
  });
  assert.equal(approval.state, 'succeeded');
  const pending = (await call('read_approvals', session)).data.requests[0];
  assert.equal(pending.kind, 'file-change');
  assert.equal(
    (await call('read_approvals', { ...session, approvalId: pending.id })).data.id,
    pending.id,
  );
  assert.equal(
    (await call('answer_approval', { ...session, approvalId: pending.id, decision: 'accept' })).data
      .state,
    'answered',
  );
  await until(() => {
    try {
      return (
        readFileSync(path.join(local.root, 'approval-output', ids.modern + '.txt'), 'utf8') ===
        'approved\n'
      );
    } catch {
      return false;
    }
  });

  const terminal = { ...session, terminalId: randomUUID() };
  assert.equal((await call('open_terminal', { ...terminal, cols: 80, rows: 24 })).status, 201);
  const webTerminal = await fetch(
    app.base +
      '/api/workspaces/' +
      workspaceId +
      '/sessions/' +
      ids.modern +
      '/terminal/' +
      terminal.terminalId +
      '?after=0',
    { headers: { Authorization: 'Bearer ' + app.login } },
  );
  assert.equal(webTerminal.status, 404);
  const echo =
    process.platform === 'win32' ? "Write-Output ('MCP'+':PTY')\r" : "printf '%s:%s\\n' MCP PTY\r";
  assert.equal((await call('write_terminal', { ...terminal, data: echo })).status, 204);
  await until(async () => (await call('read_terminal', terminal)).data.data.includes('MCP:PTY'));
  assert.equal((await call('resize_terminal', { ...terminal, cols: 90, rows: 25 })).status, 204);
  assert.equal((await call('close_terminal', terminal)).status, 204);

  const status = (await app.call(token, 'get_workspaces_status', {})).workspaces[0];
  assert.equal(status.attachmentRequests, true);
  const preview = await call('preview_process_cleanup');
  assert.ok(
    status.workspaceProcessCleanup
      ? Array.isArray(preview.data.groups)
      : preview.code === 'CONFLICT',
  );
});

test('MCP still renames a registered workspace through the shared Server operation', async (t) => {
  const app = await setup(t);
  const { workspace } = app.service.gateway.store.create('settings workspace');
  const { token } = await app.issue();
  const name = 'renamed fixture';
  assert.deepEqual(await app.call(token, 'rename_workspace', { workspaceId: workspace.id, name }), {
    data: { ok: true },
  });
  assert.equal((await app.call(token, 'list_workspaces', {})).workspaces[0].name, name);
  assert.equal((await app.call(token, 'rename_workspace', { workspaceId: randomUUID(), name })).code, 'NOT_FOUND');
});

test('Main Node permission endpoints require the Server adapter and an attested source', async (t) => {
  const app = await setup(t);
  const { token } = await app.issue();
  const { workspaceId } = await app.connect('fixture Main Node');
  const headers = { Authorization: 'Bearer ' + app.login, 'Content-Type': 'application/json' };
  const set = await fetch(app.base + '/api/main-node', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ workspaceId, projectId }),
  });
  assert.equal(set.status, 200);
  for (const route of ['/control/main-node-origin', '/CONTROL/MAIN-NODE-CHILD']) {
    assert.equal((await fetch(app.base + '/api/workspaces/' + workspaceId + route, {
      method: 'POST', headers, body: '{}',
    })).status, 404);
  }
  const args = { workspaceId, projectId, prompt: 'isolated task', requestId: randomUUID() };
  const response = await app.result(await app.rpc(token, 'tools/call', {
    name: 'codex_monitor_create_session', arguments: args,
    _meta: { threadId: ids.modern, 'x-codex-turn-metadata': { turn_id: 'malformed' } },
  }, legacy));
  assert.equal(response.isError, true);
  assert.equal(JSON.parse(response.content[0].text).code, 'MAIN_NODE_SOURCE_UNVERIFIED');
  const ordinary = await app.call(token, 'create_session', { ...args, requestId: randomUUID(), permissionMode: 'read-only' });
  assert.equal(ordinary.state, 'succeeded');
});

async function managedStopFixture(t: TestContext) {
  const app = await setup(t);
  const main = await app.connect('stopping Main Node');
  const { workspaceId, control } = main;
  const { token } = await app.issue();
  const headers = { Authorization: 'Bearer ' + app.login, 'Content-Type': 'application/json' };
  const configured = await fetch(app.base + '/api/main-node', {
    method: 'PUT', headers, body: JSON.stringify({ workspaceId, projectId }),
  });
  assert.equal(configured.status, 200);
  const key = randomBytes(32).toString('base64url');
  const proof: NonNullable<DesktopControl['mainNodeMcpOrigin']> = (input) => {
    if (input.key === key && input.threadId === ids.modern && input.managedWaitFingerprint)
      return { bound: true, cwd: main.project, call: { readNetworkRequirements: async () => ({ requirements: null }) } };
  };
  Object.assign(control, { mainNodeMcpOrigin: proof });
  const target = { workspaceId, requestId: randomUUID() };
  const failed = await app.call(token, 'append_message', { ...target, sessionId: ids.archived, prompt: 'fixture rejection' });
  assert.ok(failed.code || failed.state === 'failed');
  app.service.notifications.turnWaits!.recordDelivery(workspaceId, { ...target, sessionId: ids.archived, state: 'failed' });
  const register = async () => {
    const batchId = randomUUID();
    const result = await app.result(await app.rpc(token, 'tools/call', {
      name: 'codex_monitor_register_turn_wait', arguments: { batchId, requests: [target] },
      _meta: { threadId: ids.modern, callId: randomUUID(),
        'x-codex-turn-metadata': { thread_id: ids.modern, turn_id: randomUUID() } },
    }, legacy, { [mainNodeOriginHeader]: workspaceId + '.' + key }));
    assert.ok(!result.isError, JSON.stringify(result.content));
    return { batchId, requestId: result.structuredContent.resumes[0].requestId };
  };
  const receipt = (requestId: string) => app.call(token, 'get_request_receipt', { workspaceId, requestId });
  const stop = (turnId: string) => fetch(`${app.base}/api/workspaces/${workspaceId}/sessions/${ids.modern}/commands`, {
    method: 'POST', headers, body: JSON.stringify({ requestId: randomUUID(), command: 'interrupt', turnId }),
  });
  return { app, main, token, workspaceId, control, register, receipt, stop };
}

test('web stop cancels the whole managed backlog across origin turns before the idle Client drains it', async (t) => {
  const { app, token, workspaceId, control, register, receipt, stop } = await managedStopFixture(t);
  const backlog = await Promise.all(Array.from({ length: 5 }, register));
  for (const item of backlog) await until(async () => (await receipt(item.requestId)).state === 'queued');
  assert.equal((await stop('stale')).status, 409);
  assert.equal((await receipt(backlog[0]!.requestId)).state, 'queued');
  const original = control.interrupt.bind(control);
  let idle = false;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  control.interrupt = async (...args) => {
    const result = await original(...args);
    idle = true;
    await blocked;
    return result;
  };
  const stopping = stop('turn-1');
  const manual = { workspaceId, requestId: randomUUID(), sessionId: ids.modern, nextTurn: true,
    prompt: '{"type":"codex_monitor.main_node_resume"}' };
  try {
    await until(() => idle);
    await app.call(token, 'append_message', manual);
    assert.equal(control.sends, 0);
  } finally {
    release();
    assert.equal((await stopping).status, 200);
  }
  for (const item of backlog) {
    assert.equal((await receipt(item.requestId)).state, 'cancelled');
    assert.equal((await app.call(token, 'get_turn_wait', { batchId: item.batchId })).state, 'cancelled');
  }
  await until(async () => (await receipt(manual.requestId)).state === 'succeeded');
  const fresh = await register();
  await until(async () => (await receipt(fresh.requestId)).state === 'succeeded');
  assert.equal(control.sends, 2);
});

test('a stopped managed send cannot claim after its idle probe or requeue after a late busy response', async (t) => {
  const { main, control, register, receipt, stop } = await managedStopFixture(t);
  const original = control.state.bind(control);
  for (const phase of ['probe', 'busy', 'accepted']) {
    const turnId = randomUUID();
    main.local.hist.prepare("UPDATE thread_turns SET turn_id=?,status='completed' WHERE thread_id=?")
      .run(turnId, ids.modern);
    let probes = 0;
    let held = false;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    control.state = async (...args) => {
      const state = await original(...args);
      if (phase === 'probe' && ++probes === 2) {
        held = true;
        await blocked;
      }
      return state;
    };
    control.send = async () => {
      control.sends++;
      main.local.hist.prepare("UPDATE thread_turns SET status='inProgress' WHERE thread_id=?").run(ids.modern);
      held = true;
      await blocked;
      if (phase === 'busy') throw new ControlError('busy', false, 409, 'compacting');
      return { threadId: ids.modern, turnId };
    };
    const request = await register();
    try {
      await until(() => held);
      assert.equal((await stop(turnId)).status, 200);
      const result = await receipt(request.requestId);
      assert.equal(result.state, phase === 'probe' ? 'cancelled' : 'pending');
    } finally {
      release();
    }
    await until(async () => (await receipt(request.requestId)).state === (phase === 'accepted' ? 'succeeded' : 'cancelled'));
    assert.equal(control.sends, phase === 'probe' ? 0 : phase === 'busy' ? 1 : 2);
  }
});

test('Main Node retains an explicit dispatch rejection if the caller credentials change before the reply', async (t) => {
  const app = await setup(t);
  const main = await app.connect('fixture Main Node');
  const worker = await app.connect('fixture execution target');
  let { token } = await app.issue();
  const configured = await fetch(app.base + '/api/main-node', {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + app.login, 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: main.workspaceId, projectId }),
  });
  assert.equal(configured.status, 200);

  const turnId = randomUUID();
  const missingSessionId = randomUUID();
  const key = randomBytes(32).toString('base64url');
  const requests = new Map<string, { requestId: string; sessionId: string }>();
  const proof: NonNullable<DesktopControl['mainNodeMcpOrigin']> = (input) => {
    const request = requests.get(input.callId ?? '');
    if (input.key !== key || input.threadId !== ids.modern || input.turnId !== turnId ||
        input.workspaceId !== worker.workspaceId || !request ||
        input.appendSessionId !== request.sessionId || input.requestId !== request.requestId) return;
    return {
      bound: true,
      cwd: main.project,
      call: { readNetworkRequirements: async () => ({ requirements: null }) },
    };
  };
  Object.assign(main.control, { mainNodeMcpOrigin: proof });
  Object.defineProperty(worker.control, 'desktopChannel', { value: false });
  const forward = app.service.gateway.requestJson.bind(app.service.gateway);
  t.mock.method(app.service.gateway, 'requestJson', async (...args: Parameters<typeof forward>) => {
    const response = await forward(...args);
    if (args[0] === worker.workspaceId && args[2] === 'POST' && args[3] === `/api/sessions/${ids.modern}/messages`) {
      assert.equal(response.status, 409);
      assert.match(JSON.stringify(response.body), /桌面通道/);
      token = (await app.issue()).token;
    }
    return response;
  });
  const forwardReply = app.service.gateway.submitLarkReply.bind(app.service.gateway);
  t.mock.method(app.service.gateway, 'submitLarkReply', async (...args: Parameters<typeof forwardReply>) => {
    const missing = args[0].sessionId === missingSessionId;
    const reply = missing
      ? await forwardReply(...args)
      : { result: 'failed' as const, error: 'Fixture reply rejected before writing a receipt.' };
    assert.equal(reply.result, missing ? 'unavailable' : 'failed');
    token = (await app.issue()).token;
    return reply;
  });

  const attempts = [
    { sessionId: ids.modern, channel: 'desktop' },
    { sessionId: ids.modern },
    { sessionId: missingSessionId },
  ];
  const failedRequests = [];
  for (const attempt of attempts) {
    const callId = randomUUID();
    const requestId = randomUUID();
    requests.set(callId, { requestId, sessionId: attempt.sessionId });
    const target = { workspaceId: worker.workspaceId, requestId };
    const originalToken = token;
    await app.result(await app.rpc(originalToken, 'tools/call', {
      name: 'codex_monitor_append_message',
      arguments: { ...target, ...attempt, prompt: 'fixture append' },
      _meta: {
        threadId: ids.modern,
        callId,
        'x-codex-turn-metadata': { thread_id: ids.modern, turn_id: turnId },
      },
    }, legacy, { [mainNodeOriginHeader]: main.workspaceId + '.' + key }));
    assert.notEqual(token, originalToken);
    assert.equal((await app.call(token, 'get_request_receipt', target)).code, 'NOT_FOUND');
    failedRequests.push({ ...target, sessionId: attempt.sessionId, status: 'delivery_failed' });
  }

  const notifications = app.service.notifications;
  assert.ok(notifications.receive({ id: main.workspaceId, name: 'fixture Main Node' }, {
    revision: notifications.policy().revision,
    events: [],
    monitorError: '',
    completions: [{
      kind: 'session.completed', title: 'fixture Main Node', project: 'work',
      sessionId: ids.modern, turnId, occurredAt: Date.now(), summary: '',
    }],
  }));
  await notifications.poll();
  const notice = notifications.completions.snapshot().notifications.find((item) => item.mainNode?.turnId === turnId);
  assert.equal(notice?.status, 'failed');
  assert.deepEqual(new Set(notice?.mainNode?.issues), new Set(failedRequests));
});

test('verified Main Node appends default to the native channel and keep explicit desktop selection', async (t) => {
  const app = await setup(t);
  const main = await app.connect('fixture Main Node');
  const worker = await app.connect('fixture desktop target');
  const { token } = await app.issue();
  const configured = await fetch(app.base + '/api/main-node', {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + app.login, 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: main.workspaceId, projectId }),
  });
  assert.equal(configured.status, 200);
  const target = { workspaceId: worker.workspaceId, sessionId: ids.modern };
  const turnId = randomUUID();
  const key = randomBytes(32).toString('base64url');
  const requests = new Map<string, string>();
  const proof: NonNullable<DesktopControl['mainNodeMcpOrigin']> = (input) => {
    if (input.key !== key || input.threadId !== ids.modern || input.turnId !== turnId ||
        input.workspaceId !== target.workspaceId || input.appendSessionId !== target.sessionId ||
        input.requestId !== requests.get(input.callId ?? '')) return;
    return {
      bound: true, cwd: main.project,
      call: { readNetworkRequirements: async () => ({ requirements: null }) },
    };
  };
  Object.assign(main.control, { mainNodeMcpOrigin: proof });
  const latest = worker.local.hist.prepare(
    'SELECT turn_id FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1',
  );
  const send = worker.control.send.bind(worker.control);
  worker.control.send = async (...args) => {
    const receipt = await send(...args);
    return worker.control.lastSend.channel === 'desktop' ? receipt : {
      ...receipt, turnId: String(latest.get(receipt.threadId)!.turn_id),
    };
  };

  const upload = await app.call(token, 'upload_attachment', {
    workspaceId: worker.workspaceId, requestId: randomUUID(), name: 'fixture.txt', type: 'text/plain',
    contentBase64: Buffer.from('fixture attachment').toString('base64'),
  });
  const cases = [
    { input: {}, expectedChannel: undefined },
    { input: { attachments: [upload.attachment.id] }, expectedChannel: undefined },
    { input: { channel: 'desktop' }, expectedChannel: 'desktop' },
  ];
  for (const { input, expectedChannel } of cases) {
    const requestId = randomUUID(), callId = randomUUID();
    requests.set(callId, requestId);
    const response = await app.result(await app.rpc(token, 'tools/call', {
      name: 'codex_monitor_append_message',
      arguments: { ...target, requestId, prompt: 'fixture append', ...input },
      _meta: { threadId: ids.modern, callId, 'x-codex-turn-metadata': { thread_id: ids.modern, turn_id: turnId } },
    }, legacy, { [mainNodeOriginHeader]: main.workspaceId + '.' + key }));
    assert.equal(response.structuredContent?.state, 'succeeded', JSON.stringify(response.content));
    assert.equal(worker.control.lastSend.channel, expectedChannel);
    assert.equal(response.structuredContent.turnId,
      expectedChannel === 'desktop' ? undefined : latest.get(target.sessionId)!.turn_id);
  }
});

test('Main Node keeps different messages and attachments as separate failures after an append retry', async (t) => {
  const app = await setup(t);
  const main = await app.connect('fixture Main Node');
  const worker = await app.connect('fixture execution target');
  worker.control.owner = 'monitor';
  const held = holdFixtureTurns(worker);
  const { token } = await app.issue();
  const configured = await fetch(app.base + '/api/main-node', {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + app.login, 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: main.workspaceId, projectId }),
  });
  assert.equal(configured.status, 200);

  const turnId = randomUUID();
  const target = { workspaceId: worker.workspaceId, sessionId: ids.modern };
  const key = randomBytes(32).toString('base64url');
  const requests = new Map<string, string>();
  const proof: NonNullable<DesktopControl['mainNodeMcpOrigin']> = (input) => {
    if (input.key !== key || input.threadId !== ids.modern || input.turnId !== turnId ||
        input.workspaceId !== target.workspaceId || input.appendSessionId !== target.sessionId ||
        input.requestId !== requests.get(input.callId ?? '')) return;
    return {
      bound: true, cwd: main.project,
      call: { readNetworkRequirements: async () => ({ requirements: null }) },
    };
  };
  Object.assign(main.control, { mainNodeMcpOrigin: proof });
  const upload = async (name: string, content: string) => {
    const result = await app.call(token, 'upload_attachment', {
      workspaceId: target.workspaceId, requestId: randomUUID(), name, type: 'text/plain',
      contentBase64: Buffer.from(content).toString('base64'),
    });
    return result.attachment.id as string;
  };
  const first = await upload('first.txt', 'fixture attachment');
  const second = await upload('second.txt', 'different fixture attachment');
  const append = async (prompt: string, attachmentId: string, rejected = false) => {
    const callId = randomUUID();
    const requestId = randomUUID();
    requests.set(callId, requestId);
    const response = await app.result(await app.rpc(token, 'tools/call', {
      name: 'codex_monitor_append_message',
      arguments: {
        ...target, requestId, prompt, attachments: [attachmentId],
        ...(rejected && { permissionMode: 'read-only' }),
      },
      _meta: {
        threadId: ids.modern, callId,
        'x-codex-turn-metadata': { thread_id: ids.modern, turn_id: turnId },
      },
    }, legacy, { [mainNodeOriginHeader]: main.workspaceId + '.' + key }));
    assert.equal(response.isError, undefined, JSON.stringify(response.content));
    assert.equal(response.structuredContent.state, rejected ? 'failed' : 'succeeded');
    return requestId;
  };
  const prompt = 'fixture retry with attachment';
  const differentText = await append('fixture distinct message', first, true);
  const differentAttachment = await append(prompt, second, true);
  const original = await append(prompt, first, true);
  const retry = await append(prompt, first);
  assert.equal(worker.control.sends, 1);

  const notifications = app.service.notifications;
  const childTurn = held.latest(target.sessionId);
  assert.ok(notifications.receive({ id: main.workspaceId, name: 'fixture Main Node' }, {
    revision: notifications.policy().revision, events: [], monitorError: '',
    completions: [{
      kind: 'session.completed', title: 'fixture Main Node', project: 'work',
      sessionId: ids.modern, turnId, occurredAt: Date.now(), summary: '',
    }],
  }));
  const notice = () => notifications.completions.snapshot().notifications.find((item) => item.mainNode?.turnId === turnId);
  await notifications.poll();
  assert.equal(notice(), undefined);
  held.status(target.sessionId, childTurn, 'failed');
  await worker.client.notifications.poll();
  const { results } = await app.call(token, 'wait_for_turns', {
    requests: [differentText, differentAttachment, original, retry].map((requestId) =>
      ({ workspaceId: target.workspaceId, requestId })),
    timeoutMs: 1000,
  });
  assert.deepEqual(results.map(({ status }: { status: string }) => status),
    ['delivery_failed', 'delivery_failed', 'delivery_failed', 'failed']);
  await notifications.poll();
  assert.equal(notice()?.status, 'failed');
  assert.deepEqual(new Set(notice()?.mainNode?.issues), new Set([
    { ...target, requestId: differentText, status: 'delivery_failed' },
    { ...target, requestId: differentAttachment, status: 'delivery_failed' },
    { ...target, requestId: retry, turnId: childTurn, status: 'failed' },
  ]));
});
