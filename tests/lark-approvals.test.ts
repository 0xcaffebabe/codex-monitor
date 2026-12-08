import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { EventDispatcher, LoggerLevel } from '@larksuiteoapi/node-sdk';
import type { ApprovalDecision } from '../src/approval-types.js';
import { MonitorClient } from '../server/client/connection.js';
import { ControlError } from '../server/control-error.js';
import { NativeApprovals } from '../server/native-approvals.js';
import { NativeDesktopControl } from '../server/native-control.js';
import type { LarkTransport } from '../server/notifications/lark.js';
import type { LarkActionResponse, LarkReplyListener } from '../server/notifications/lark-replies.js';
import { createMonitorServer } from '../server/server-app.js';
import { FixtureDesktop, projectId } from './control-fixture.js';
import { fixture, ids } from './fixture.js';

const firstRecipient = 'ou_approval_owner';
const secondRecipient = 'ou_approval_other';
const secret = 'SYNTHETIC-CONTENT-TO-KEEP-PRIVATE';
const settings = {
  enabled: true,
  provider: 'lark',
  completionMode: 'watched',
  appId: 'cli_mock',
  appSecret: 'synthetic-lark-app-secret',
  replyOpenIds: [firstRecipient],
  publicUrl: 'https://monitor.example.test/',
} as const;

type Action = { approvalCard: string; revision: number; decision: ApprovalDecision };
type TestCard = {
  schema: string;
  header: { title: { content: string } };
  body: { elements: { text: { content: string }; behaviors?: { value?: Action; default_url?: string }[] }[] };
};
type Delivery = { openId: string; messageId: string; chatId: string; uuid: string; card: TestCard };
const actionOf = ({ card }: Delivery, decision: ApprovalDecision) =>
  card.body.elements.flatMap(({ behaviors }) => behaviors ?? []).find(({ value }) => value?.decision === decision)?.value;
const titleOf = ({ card }: Delivery) => card.header.title.content;

async function until<T>(probe: () => T | undefined | false | Promise<T | undefined | false>) {
  const deadline = Date.now() + 8000;
  for (;;) {
    const result = await probe();
    if (result) return result;
    assert.ok(Date.now() < deadline, 'Timed out waiting for approval fixture');
    await delay(25);
  }
}

async function setup(t: TestContext) {
  const source = fixture();
  const destination = fixture();
  const cards: Delivery[] = [];
  const attempts: string[] = [];
  let dispatcher: EventDispatcher;
  let failFirstSend = false;
  const transport: LarkTransport = async (url, init) => {
    const endpoint = new URL(String(url)).pathname;
    if (endpoint.endsWith('/tenant_access_token/internal'))
      return Response.json({ code: 0, tenant_access_token: 'test-token', expire: 3600 });
    const body = JSON.parse(String(init?.body));
    if (endpoint.endsWith('/messages') && init?.method === 'POST') {
      assert.equal(body.msg_type, 'interactive');
      const card = JSON.parse(body.content) as TestCard;
      assert.equal(card.schema, '2.0');
      assert.equal(titleOf({ card } as Delivery), 'Codex 待审批');
      assert.doesNotMatch(body.content, new RegExp(secret));
      const existing = cards.find(({ uuid }) => uuid === body.uuid);
      const delivered = existing ?? {
        openId: body.receive_id, card, uuid: body.uuid,
        messageId: 'om_card_' + (cards.length + 1),
        chatId: 'oc_chat_' + body.receive_id,
      };
      if (!existing) cards.push(delivered);
      attempts.push(body.uuid);
      if (failFirstSend) {
        failFirstSend = false;
        return Response.json({ code: 1 }, { status: 503 });
      }
      return Response.json({ code: 0, data: { message_id: delivered.messageId, chat_id: delivered.chatId } });
    }
    if (init?.method === 'PATCH') {
      const delivery = cards.find(({ messageId }) => endpoint.endsWith('/' + messageId));
      assert.ok(delivery);
      delivery.card = JSON.parse(body.content);
      return Response.json({ code: 0 });
    }
    throw new Error('Unexpected Lark fixture call: ' + endpoint);
  };
  const listener: LarkReplyListener = (_config, receive, receiveAction, receiveRead) => {
    dispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.error }).register({
      'im.message.receive_v1': receive,
      'im.message.message_read_v1': receiveRead,
      'card.action.trigger': receiveAction,
    });
    return { close() {}, getConnectionStatus: () => ({ state: 'connected', reconnectAttempts: 0 }) };
  };
  const central = createMonitorServer({ ...source.config, pollMs: 500, dataDir: path.join(source.root, 'server') },
    { larkTransport: transport, larkReplyListener: listener });
  const server = createServer(central.app);
  central.gateway.attach(server, () => true);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const owner = await central.auth.setup('owner', 'temporary-owner-password');
  const login = central.auth.issue(owner, 'Lark approval test');
  const clients: MonitorClient[] = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await central.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const data of [source, destination]) {
      data.close();
      rmSync(data.root, { recursive: true, force: true });
    }
  });
  function request(route: string, body?: object, method = body ? 'POST' : 'GET') {
    return fetch(url + route, {
      method,
      headers: { authorization: 'Bearer ' + login.token, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  }
  async function configure(input: Partial<{ replyOpenIds: string[]; publicUrl: string }> = {}) {
    assert.equal((await request('/api/notifications', { ...settings, ...input }, 'PUT')).status, 200);
  }
  async function client(data: typeof source, control: Parameters<typeof MonitorClient.start>[0]['services'], name: string) {
    const registration = central.gateway.store.create(name);
    const connected = await MonitorClient.start({
      config: { ...data.config, pollMs: 500, desktopAutoStart: false },
      serverUrl: url, workspaceId: registration.workspace.id, key: registration.key,
      reconnectMs: 8000, services: control,
    });
    clients.push(connected);
    await until(() => connected.connected);
    return { connection: connected, id: registration.workspace.id };
  }
  const eventId = () => String(randomUUID());
  function click(delivery: Delivery, value: Action, options: { openId?: string; chatId?: string; appId?: string; eventId?: string } = {}) {
    return dispatcher.invoke({
      schema: '2.0',
      header: { app_id: options.appId ?? settings.appId, event_id: options.eventId ?? eventId(), event_type: 'card.action.trigger' },
      event: {
        operator: { open_id: options.openId ?? delivery.openId, tenant_key: 'fixture-tenant' },
        context: { open_chat_id: options.chatId ?? delivery.chatId, open_message_id: delivery.messageId },
        token: 'c-test-update-token',
        action: { tag: 'button', value },
      },
    }, { needCheck: false }) as Promise<LarkActionResponse | undefined>;
  }
  function card(index: number) {
    return until(() => {
      const delivery = cards[index];
      return delivery && central.auth.db.prepare('SELECT 1 FROM notification_lark_approval_cards WHERE message_id=?').get(delivery.messageId)
        ? delivery : undefined;
    });
  }
  return { source, destination, central, owner, url, request, configure, client, cards, card, click,
    attempts, loseFirstSend: () => { failFirstSend = true; } };
}

const appServer = `
  import { createInterface } from 'node:readline';
  const requests = new Map();
  process.on('message', ({ call, after }) => {
    requests.set(call.id, after);
    process.stdout.write(JSON.stringify(call) + '\\n');
  });
  for await (const line of createInterface({ input: process.stdin })) {
    const data = JSON.parse(line);
    if (data.method && data.id !== undefined) {
      const result = data.method.startsWith('thread/') ?
        { thread: { id: '${ids.modern}', status: { type: 'active' } } } :
        data.method === 'turn/start' ? { turn: { id: 'turn-1', status: 'inProgress' } } : {};
      process.stdout.write(JSON.stringify({ id: data.id, result }) + '\\n');
    } else if (requests.has(data.id)) {
      process.send(data);
      const after = requests.get(data.id);
      requests.delete(data.id);
      if (after && data.result?.action === 'accept') {
        const response = await fetch(after.url + '/mcp', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + after.token, accept: 'application/json, text/event-stream',
            'content-type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
            name: 'codex_monitor_create_session', arguments: after.args,
          } }),
        });
        process.send({ id: data.id + '-mcp', status: response.status, body: await response.text() });
      }
    }
  }
`;

test('authorized Lark cards answer the originating App Server and the accepted MCP create reaches the target Client', async (t) => {
  const f = await setup(t);
  let proc: ChildProcessWithoutNullStreams;
  const replies: { id: string; result?: object; error?: object; status?: number; body?: string }[] = [];
  const native = new NativeDesktopControl({ codexHome: f.source.home, activity: () => undefined }, {
    owner: async () => { throw new ControlError('Fixture has no desktop owner', false, 409, 'no_owner'); },
    desktop: new FixtureDesktop(f.source),
    launch: () => {
      proc = spawn(process.execPath, ['--input-type=module', '-e', appServer], {
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      }) as ChildProcessWithoutNullStreams;
      proc.on('message', (reply) => replies.push(reply as typeof replies[number]));
      return proc;
    },
  });
  const from = await f.client(f.source, { control: native }, 'rt-pc');
  const targetControl = new FixtureDesktop(f.destination);
  const to = await f.client(f.destination, { control: targetControl }, 'mac-mini');
  await native.send('fixture', ids.modern, 'Begin isolated Main Node turn');
  const tokenRes = await f.request('/api/mcp/settings', {}, 'POST');
  assert.equal(tokenRes.status, 201);
  const { token } = await tokenRes.json();
  function requestCreate(id: string) {
    const args = { workspaceId: to.id, projectId, requestId: randomUUID(), prompt: secret };
    proc.send({
      call: {
        id,
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: ids.modern, turnId: 'turn-1', serverName: 'codex_monitor', mode: 'form',
          message: secret, requestedSchema: { type: 'object', properties: {} },
          _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'codex_monitor_create_session', tool_params: args },
        },
      },
      after: { url: f.url, token, args },
    });
  }
  await f.configure();
  for (const variant of ['control/lark-approvals', 'control/LARK-APPROVALS']) {
    assert.equal((await f.request('/api/workspaces/' + from.id + '/' + variant)).status, 404);
    assert.equal((await f.request('/api/workspaces/' + from.id + '/' + variant + '/' + ids.modern + '/' + randomUUID(),
      { decision: 'accept', turnId: 'turn-1', revision: 0 })).status, 404);
  }
  f.loseFirstSend();
  requestCreate('create-once');
  const card = await f.card(0);
  const text = JSON.stringify(card.card);
  assert.match(text, /mac-mini/);
  assert.match(text, /rt-pc/);
  assert.match(text, /codex_monitor_create_session/);
  assert.match(text, /消息长度/);
  assert.doesNotMatch(text, new RegExp(secret));
  const href = new URL(card.card.body.elements.flatMap((e) => e.behaviors ?? []).find((b) => b.default_url)!.default_url!);
  assert.deepEqual([...href.searchParams], [['workspace', from.id], ['session', ids.modern]]);
  assert.equal(targetControl.creates, 0);
  assert.deepEqual(f.attempts, [card.uuid, card.uuid]);
  assert.equal(f.cards.length, 1);
  const accept = actionOf(card, 'accept')!;
  assert.deepEqual(Object.keys(accept).sort(), ['approvalCard', 'decision', 'revision']);
  assert.equal(await f.click(card, accept, { appId: 'cli_other' }), undefined);
  assert.equal((await f.click(card, accept, { chatId: 'oc_wrong' }))?.toast?.type, 'error');
  assert.equal((await f.click(card, { ...accept, approvalCard: randomUUID() }))?.toast?.type, 'error');
  const replay = { eventId: randomUUID() };
  const responses = await Promise.all([f.click(card, accept, replay), f.click(card, accept, replay)]);
  assert.equal(responses.filter((response) => response?.toast?.type === 'success').length, 1);
  for (const response of responses) assert.equal(response?.toast?.content, '已允许本次');
  const original = await until(() => replies.find(({ id }) => id === 'create-once'));
  assert.deepEqual(original.result, { action: 'accept', content: {}, _meta: null });
  const mcp = await until(() => replies.find(({ id }) => id === 'create-once-mcp'));
  assert.equal(mcp.status, 200, mcp.body);
  assert.equal(targetControl.creates, 1);
  assert.equal(replies.filter(({ id }) => id === 'create-once').length, 1);
  await until(() => titleOf(card).includes('已允许本次'));
  assert.equal(actionOf(card, 'accept'), undefined);

  await f.configure({ replyOpenIds: [firstRecipient, secondRecipient] });
  requestCreate('create-denied');
  const denied = await f.card(1);
  const other = await f.card(2);
  assert.notEqual(denied.openId, other.openId);
  assert.equal((await f.click(denied, actionOf(denied, 'decline')!, { openId: other.openId }))?.toast?.type, 'error');
  const reject = actionOf(denied, 'decline')!;
  const result = await f.click(denied, reject);
  assert.equal(result?.toast?.content, '已拒绝');
  assert.deepEqual((await until(() => replies.find(({ id }) => id === 'create-denied'))).result,
    { action: 'decline', content: null, _meta: null });
  assert.equal((await f.click(denied, reject))?.toast?.content, '已拒绝');
  await until(() => [denied, other].every((delivery) => titleOf(delivery).includes('已拒绝')));
  assert.equal(targetControl.creates, 1);

  requestCreate('process-exits');
  const disconnected = await f.card(3);
  const outdated = actionOf(disconnected, 'accept')!;
  proc!.kill();
  await until(() => titleOf(disconnected).includes('已失效'));
  assert.equal((await f.click(disconnected, outdated))?.toast?.content, '原审批已失效');
  assert.equal(replies.some(({ id }) => id === 'process-exits'), false);
});

test('remaining approval types use scoped summaries and honor updates, expiry, revocation and web concurrency', async (t) => {
  const f = await setup(t);
  const approvals = new NativeApprovals();
  const fast = new NativeApprovals(2400);
  const a = await f.client(f.source, { control: Object.assign(new FixtureDesktop(f.source), { approvals }) }, 'origin');
  const b = await f.client(f.destination, { control: Object.assign(new FixtureDesktop(f.destination), { approvals: fast }) }, 'short-lived');
  t.after(() => { approvals.close(); fast.close(); });
  await f.configure({ publicUrl: '' });
  const params = { threadId: ids.modern, turnId: 'turn-1', itemId: 'fixture-item', reason: secret, cwd: secret };
  const signal = new AbortController().signal;
  const incoming = (kind: string, raw: object) =>
    approvals.request('item/' + kind + '/requestApproval', { ...params, ...raw }, signal);
  const command = incoming('commandExecution', { command: 'curl ' + secret, networkApprovalContext: { host: 'example.test', protocol: 'https' } });
  const commandCard = await f.card(0);
  const allow = actionOf(commandCard, 'accept')!;
  assert.match(JSON.stringify(commandCard.card), /curl.*example\.test/);
  assert.doesNotMatch(JSON.stringify(commandCard.card), /查看原会话/);
  const [request] = approvals.list();
  const web = '/api/workspaces/' + a.id + '/sessions/' + ids.modern + '/approvals/' + request.id;
  const [callback, browser] = await Promise.all([f.click(commandCard, allow), f.request(web, { decision: 'decline' })]);
  const rpc = await command as { decision: ApprovalDecision };
  assert.equal(callback?.toast?.content, rpc.decision === 'accept' ? '已允许本次' : '已拒绝');
  assert.equal(browser.status, rpc.decision === 'accept' ? 409 : 200);
  assert.equal((await f.click(commandCard, allow))?.toast?.content, callback?.toast?.content);

  const file = incoming('fileChange', { grantRoot: secret });
  const fileCard = await f.card(1);
  assert.equal(actionOf(fileCard, 'accept'), undefined);
  const decline = actionOf(fileCard, 'decline')!;
  approvals.updateFileChanges(ids.modern, 'turn-1', params.itemId, [{ path: secret, diff: secret, kind: { type: 'update' } }]);
  assert.match((await f.click(fileCard, { ...decline, decision: 'accept' }))?.toast?.content ?? '', /已更新/);
  await until(() => actionOf(fileCard, 'accept'));
  assert.match(JSON.stringify(fileCard.card), /修改 1 个文件/);
  assert.equal((await f.click(fileCard, actionOf(fileCard, 'accept')!))?.toast?.type, 'success');
  assert.deepEqual(await file, { decision: 'accept' });

  const permissions = { network: { enabled: true }, fileSystem: { write: [secret] } };
  const permission = incoming('permissions', { permissions });
  const permissionsCard = await f.card(2);
  const allowPermissions = actionOf(permissionsCard, 'accept')!;
  assert.match(JSON.stringify(permissionsCard.card), /仅本轮有效/);
  assert.match(JSON.stringify(permissionsCard.card), /写入路径：1 项/);
  let reached = false;
  let resume!: () => void;
  const blocked = new Promise<void>((done) => { resume = done; });
  const refresh = a.connection.source.refresh.bind(a.connection.source);
  a.connection.source.refresh = async (force) => {
    if (force) {
      reached = true;
      await blocked;
    }
    await refresh(force);
  };
  const changing = f.click(permissionsCard, allowPermissions);
  await until(() => reached);
  f.central.auth.db.prepare("UPDATE users SET role='viewer' WHERE id=?").run(f.owner.id);
  resume();
  a.connection.source.refresh = refresh;
  assert.equal((await changing)?.toast?.type, 'error');
  assert.equal(approvals.list().at(0)?.kind, 'permissions');
  f.central.auth.db.prepare("UPDATE users SET role='admin' WHERE id=?").run(f.owner.id);
  await f.configure({ replyOpenIds: [secondRecipient] });
  assert.equal((await f.click(permissionsCard, allowPermissions))?.toast?.type, 'error');
  const newRecipientCard = await f.card(3);
  assert.equal(newRecipientCard.openId, secondRecipient);
  assert.equal((await f.click(newRecipientCard, actionOf(newRecipientCard, 'accept')!))?.toast?.type, 'success');
  assert.deepEqual(await permission, { permissions, scope: 'turn' });

  const expiry = fast.request('item/commandExecution/requestApproval', { ...params, command: 'git status' }, signal);
  const expiring = await f.card(4);
  const stale = actionOf(expiring, 'accept')!;
  f.central.gateway.disconnect(b.id);
  await until(() => !b.connection.connected);
  assert.match((await f.click(expiring, stale))?.toast?.content ?? '', /离线/);
  assert.deepEqual(await expiry, { decision: 'decline' });
  await until(() => titleOf(expiring).includes('已过期'));
  assert.equal((await f.click(expiring, stale))?.toast?.content, '审批已过期');
});
