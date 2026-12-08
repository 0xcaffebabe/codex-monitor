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
import { passwordHash } from '../server/auth.js';
import { MonitorClient } from '../server/client/connection.js';
import { ControlError } from '../server/control-error.js';
import { requestGuard } from '../server/http/security.js';
import { createMonitorServer } from '../server/server-app.js';
import { ApprovalFixtureDesktop } from './approval-fixture.js';
import { seedComputerUse, screenshot } from './computer-use-fixture.js';
import { projectId } from './control-fixture.js';
import { fixture, ids } from './fixture.js';
import { sub2ApiAdminKey, sub2ApiFixture, upstreamCredential } from './sub2api-fixture.js';

const modern = '2026-07-28';
const legacy = '2025-11-25';
const accept = 'application/json, text/event-stream';

async function setup(t: TestContext, services?: Parameters<typeof createMonitorServer>[1]) {
  const central = fixture();
  const config = { ...central.config, dataDir: path.join(central.root, 'central') };
  const service = createMonitorServer(config, services);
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
    'list_projects',
    'list_sessions',
    'list_workspaces',
    'read_session_messages',
  ].map((name) => 'codex_monitor_' + name);
  let names: string[] | undefined;
  for (const version of [modern, legacy]) {
    const response = await app.rpc(first.token, 'tools/list', {}, version);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const list = await app.result(response);
    const actual = list.tools.map((tool: { name: string }) => tool.name).sort();
    assert.ok(existing.every((name) => actual.includes(name)));
    assert.ok(actual.includes('codex_monitor_upload_attachment'));
    assert.ok(actual.includes('codex_monitor_get_usage'));
    assert.ok(actual.includes('codex_monitor_set_notification_settings'));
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

test('MCP control, project, terminal and usage tools use the same workspace APIs as the web', async (t) => {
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
  assert.equal((await call('get_usage', { refresh: true, limit: 3 })).status, 200);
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

test('MCP notification and Sub2API changes share the Server settings and its existing authorization', async (t) => {
  const deliveries: unknown[] = [];
  const app = await setup(t, {
    larkTransport: async (url, init) => {
      const endpoint = new URL(String(url));
      if (endpoint.pathname.endsWith('/tenant_access_token/internal'))
        return Response.json({ code: 0, tenant_access_token: 'fixture-token', expire: 7200 });
      if (endpoint.pathname.endsWith('/files'))
        return Response.json({ code: 0, data: { file_key: 'file_test' } });
      deliveries.push(JSON.parse(String(init?.body)));
      return Response.json({ code: 0, data: { message_id: 'om_fixture' } });
    },
    larkReplyListener: () => ({
      close() {},
      getConnectionStatus: () => ({ state: 'connected', reconnectAttempts: 0 }),
    }),
  });
  const { workspaceId, control } = await app.connect('settings workspace');
  const { token } = await app.issue();
  const call = (tool: string, args: object = {}) => app.call(token, tool, args);
  assert.deepEqual(Object.keys((await call('get_server_settings')).data), ['serverBuildCommitAt']);
  assert.equal((await call('update_server')).code, 'CONFLICT');
  assert.equal((await call('update_workspace_client', { workspaceId })).code, 'CONFLICT');
  assert.equal(
    (await call('rename_workspace', { workspaceId, name: 'renamed fixture' })).data.ok,
    true,
  );
  assert.equal((await call('list_workspaces')).workspaces[0].name, 'renamed fixture');

  const notificationConfig = {
    enabled: true,
    provider: 'lark',
    publicUrl: 'https://monitor.example.test/',
  };
  assert.equal(
    (await call('set_notification_settings', notificationConfig)).code,
    'INVALID_ARGUMENT',
  );
  const configured = await fetch(app.base + '/api/notifications', {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + app.login, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...notificationConfig,
      enabled: false,
      appId: 'cli_fixture',
      appSecret: 'fixture-app-secret',
      replyOpenIds: ['ou_fixture'],
    }),
  });
  assert.equal(configured.status, 200);
  const notification = await call('set_notification_settings', {
    ...notificationConfig,
    completionMode: 'watched',
  });
  assert.equal(notification.data.settings.enabled, true);
  assert.doesNotMatch(JSON.stringify(notification), /fixture-app-secret/);
  assert.equal(
    (await call('get_notifications')).data.settings.publicUrl,
    notificationConfig.publicUrl,
  );
  assert.equal((await call('test_notification')).data.ok, true);
  assert.ok(deliveries.length > 0);

  const watch = { workspaceId, sessionId: ids.modern, watched: true };
  assert.equal((await call('set_notification_watch', watch)).data.watches.length, 1);
  assert.equal((await call('list_notification_watches')).data.watches.length, 1);
  const completions = app.service.notifications.completions;
  completions.publish([
    {
      id: 999,
      workspaceId,
      workspaceName: 'settings workspace',
      sessionId: ids.modern,
      title: 'MCP fixture complete',
      status: 'completed',
      completedAt: Date.now(),
    },
  ]);
  const snapshot = (await call('list_completion_notifications')).data;
  assert.ok(snapshot.notifications.some((notice: { id: number }) => notice.id === 999));
  const dismissed = await call('dismiss_completion_notifications', {
    generation: snapshot.generation,
    ids: [999],
    markRead: true,
  });
  assert.ok(dismissed.data.notifications.every((notice: { id: number }) => notice.id !== 999));
  await until(() => control.readThreads.includes(ids.modern));

  const sub2api = await sub2ApiFixture();
  t.after(sub2api.close);
  assert.equal((await call('get_sub2api_settings')).data.configured, false);
  assert.equal(
    (await call('set_sub2api_settings', { baseUrl: sub2api.baseUrl, adminKey: sub2ApiAdminKey }))
      .data.configured,
    true,
  );
  const dates = { startDate: '2026-11-20', endDate: '2026-11-20', timezone: 'Asia/Shanghai' };
  for (const [tool, args] of [
    ['list_sub2api_accounts', {}],
    ['get_sub2api_account_credits', { accountId: 41 }],
    ['get_sub2api_account_details', { accountId: 41, platform: 'openai' }],
    ['list_sub2api_keys', dates],
    ['list_sub2api_calls', { ...dates, userId: '1' }],
  ] as const) {
    const output = await call(tool, args);
    assert.ok(output.data, JSON.stringify(output));
    assert.doesNotMatch(
      JSON.stringify(output),
      new RegExp(sub2ApiAdminKey + '|' + upstreamCredential),
    );
  }
  assert.equal((await call('clear_sub2api_settings')).data.configured, false);
  await app.settings('DELETE');
  assert.equal(
    (await app.rpc(token, 'tools/call', { name: 'codex_monitor_get_notifications', arguments: {} }))
      .status,
    401,
  );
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
