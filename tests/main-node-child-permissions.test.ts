import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { MonitorClient } from '../server/client/connection.js';
import { configFromEnv } from '../server/config.js';
import { ControlError } from '../server/control-error.js';
import { requestGuard } from '../server/http/security.js';
import {
  mainNodeChildRoute,
  mainNodeOriginHeader,
  mainNodeOriginRoute,
} from '../server/main-node-permissions.js';
import { NativeDesktopControl } from '../server/native-control.js';
import { NativeRpc } from '../server/native.js';
import { larkRequestId, replyReceipts } from '../server/notifications/lark-replies.js';
import { createMonitorServer } from '../server/server-app.js';
import { readTurnPermissions } from '../server/source/turn-permissions.js';
import { mainNodeResumeRoute } from '../server/turn-waits/managed-protocol.js';
import type { ProjectMemoryTopics } from '../src/control-types.js';
import { writeMemoryIndex } from './project-memory-fixture.js';

async function temporary(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'monitor-child-permissions-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const full = {
  sandbox_policy: { type: 'danger-full-access' },
  permission_profile: { type: 'disabled' },
  approval_policy: 'on-request',
  approvals_reviewer: 'user',
};

test('turn permissions are exact and refuse partial records, unrelated turns and opaque profiles', async (t) => {
  const root = await temporary(t);
  const home = path.join(root, 'home');
  const sessions = path.join(home, 'sessions');
  await mkdir(sessions, { recursive: true });
  const threadId = randomUUID();
  const turnId = randomUUID();
  const file = path.join(sessions, 'rollout-fixture-' + threadId + '.jsonl');
  const context = (id: string, settings: object) =>
    JSON.stringify({ type: 'turn_context', payload: { cwd: root, turn_id: id, ...settings } }) +
    '\n';
  const read = () =>
    readTurnPermissions(home, file, threadId, turnId, root, new AbortController().signal);
  const restricted = {
    ...full,
    sandbox_policy: { type: 'read-only', network_access: true },
    permission_profile: {
      type: 'managed',
      file_system: {
        type: 'restricted',
        entries: [{ path: { type: 'special', value: { kind: 'root' } }, access: 'read' }],
      },
      network: 'enabled',
    },
  };
  await writeFile(file, context(randomUUID(), full) + context(turnId, full).trimEnd());
  assert.equal(await read(), 'unverified');
  await writeFile(file, context(turnId, full) + context(randomUUID(), restricted));
  assert.deepEqual(await read(), {
    sandbox: { type: 'dangerFullAccess' },
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
  });
  await writeFile(file, context(turnId, restricted));
  assert.deepEqual(await read(), {
    sandbox: { type: 'readOnly', networkAccess: true },
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
  });
  for (const opaque of [
    { ...restricted, active_permission_profile: { id: 'vendor-network' } },
    { ...full, network_sandbox_policy: { allowed_domains: ['example.invalid'] } },
    { ...full, approvals_reviewer: undefined },
    { ...full, permission_profile: { type: 'external' } },
  ]) {
    await writeFile(file, context(turnId, opaque));
    assert.equal(await read(), 'unsupported');
  }
});

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, base: 'http://127.0.0.1:' + address.port };
}

async function closeHttp(server: Server) {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function waitFor<T>(find: () => T | undefined | Promise<T | undefined>, description: string) {
  const deadline = Date.now() + 12000;
  do {
    const value = await find();
    if (value !== undefined) return value;
    await delay(30);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

async function savedTurns(home: string, id: string) {
  const sessions = path.join(home, 'sessions');
  const files = await readdir(sessions, { recursive: true }).catch(() => [] as string[]);
  const rollout = files.find((file) => file.endsWith('-' + id + '.jsonl'));
  if (!rollout) return [];
  const content = await readFile(path.join(sessions, rollout), 'utf8');
  return content
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line))
    .filter((record) => record.type === 'turn_context')
    .map(({ payload }) => ({
      turnId: payload.turn_id,
      cwd: payload.cwd,
      sandbox: payload.sandbox_policy,
      profile: payload.permission_profile,
      reviewer: payload.approvals_reviewer,
      approval: payload.approval_policy,
    }));
}

const cli = process.env.MONITOR_TEST_CODEX_CLI;
test(
  'real App Server inherits Main Node permissions and wakes the same session for a managed MCP batch',
  {
    skip: !cli ? 'Set MONITOR_TEST_CODEX_CLI to an absolute path to Codex CLI 0.174.0' : false,
    timeout: 65000,
  },
  async (t) => {
    assert.ok(cli && path.isAbsolute(cli));
    assert.match(execFileSync(cli, ['--version'], { encoding: 'utf8' }), /codex-cli 0\.174\.0/);
    const root = await temporary(t);
    const childJobs = new Map<
      string,
      {
        workspaceId: string;
        projectId: string;
        requestId: string;
        prompt: string;
        permissionMode?: string;
      }
    >();
    const turns = new Map<string, { threadId: string; turnId: string }>();
    const requests = new Map<string, { args: object; origin: string; metadata: object }>();
    const sampled = new Set<string>();
    type ModelStep = { name: string; args: object };
    const managedSteps = new Map<string, (ModelStep | Promise<ModelStep | undefined>)[]>();
    const heldModels = new Map<string, Promise<void>>();
    const failedPrompts = new Set<string>();
    const resumeTurns: { batchId: string; requestId: string; threadId: string; turnId: string }[] = [];
    const releases: (() => void)[] = [];
    const hold = (prompt: string) => {
      let release!: () => void;
      heldModels.set(prompt, new Promise<void>((resolve) => { release = resolve; }));
      releases.push(release);
      return release;
    };
    const deferStep = () => {
      let resolve!: (step?: ModelStep) => void;
      const promise = new Promise<ModelStep | undefined>((done) => { resolve = done; });
      releases.push(() => resolve());
      return { promise, resolve };
    };
    const model = await listen(async (req, res) => {
      assert.equal(req.url, '/v1/responses');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const { input } = JSON.parse(Buffer.concat(chunks).toString());
      const user = input.filter(({ role }: { role?: string }) => role === 'user').at(-1);
      const prompt = user?.content?.map(({ text }: { text?: string }) => text).join('\n');
      const metadata = JSON.parse(String(req.headers['x-codex-turn-metadata']));
      const job = childJobs.get(prompt);
      const call = job && !sampled.has(metadata.turn_id);
      const step = await managedSteps.get(prompt)?.shift();
      if (call) {
        sampled.add(metadata.turn_id);
        turns.set(prompt, { threadId: metadata.thread_id, turnId: metadata.turn_id });
      }
      if (step) turns.set(prompt, { threadId: metadata.thread_id, turnId: metadata.turn_id });
      if (!step && !call) await heldModels.get(prompt);
      if (prompt?.startsWith('{"type":"codex_monitor.main_node_resume"')) {
        const { batchId, requestId } = JSON.parse(prompt.split('\n')[0]);
        resumeTurns.push({ batchId, requestId, threadId: metadata.thread_id, turnId: metadata.turn_id });
        await heldModels.get('resume:' + batchId);
      }
      if (failedPrompts.has(prompt)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Isolated model failure' } }));
        return;
      }
      const id = 'resp_' + randomUUID();
      const output = step
        ? {
            type: 'function_call',
            call_id: 'call_' + randomUUID(),
            namespace: 'mcp__codex_monitor',
            name: step.name,
            arguments: JSON.stringify(step.args),
          }
        : call
        ? {
            type: 'function_call',
            call_id: 'call_' + job.requestId,
            namespace: 'mcp__codex_monitor',
            name: 'codex_monitor_create_session',
            arguments: JSON.stringify(job),
          }
        : {
            type: 'message',
            id: 'msg_' + randomUUID(),
            role: 'assistant',
            phase: 'final_answer',
            content: [{ type: 'output_text', text: 'fixture response' }],
          };
      const events = [
        { type: 'response.created', response: { id } },
        { type: 'response.output_item.done', item: output },
        {
          type: 'response.completed',
          response: { id, usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 } },
        },
      ];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of events)
        res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
      res.end();
    });
    const config = configFromEnv({
      HOST: '127.0.0.1',
      CODEX_HOME: path.join(root, 'unused'),
      MONITOR_DATA_DIR: path.join(root, 'server'),
      MONITOR_CODEX_AUTOSTART: 'false',
      MONITOR_POLL_MS: '500',
    });
    let receiveLark: ((event: unknown) => Promise<void>) | undefined;
    const larkReplies = new Map<string, string>();
    const larkCards: { header: { template: string }; body: { elements: { content?: string }[] } }[] = [];
    const startService = () => createMonitorServer(config, {
      larkReplyListener: (_config, receive) => {
        receiveLark = receive;
        return {
          close() {},
          getConnectionStatus: () => ({ state: 'connected', reconnectAttempts: 0 }),
        };
      },
      larkTransport: async (url, init) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname.includes('/auth/'))
          return Response.json({ code: 0, tenant_access_token: 'fixture', expire: 7200 });
        if (pathname.endsWith('/reply')) {
          const messageId = 'om_reply_' + pathname.split('/').at(-2);
          larkReplies.set(messageId, String(init?.body));
          return Response.json({ code: 0, data: { message_id: messageId } });
        }
        if (pathname.endsWith('/reactions')) return Response.json({ code: 0, data: { reaction_id: 'fixture' } });
        if (pathname.endsWith('/im/v1/messages')) {
          larkCards.push(JSON.parse(JSON.parse(String(init?.body)).content));
          return Response.json({ code: 0, data: { message_id: 'om_fixture_card_' + larkCards.length, chat_id: 'oc_fixture' } });
        }
        throw new Error('Unexpected fixture Lark route ' + pathname);
      },
    });
    let service = startService();
    const central = await listen((req, res) => {
      const origin = req.headers[mainNodeOriginHeader];
      if (req.url === '/mcp' && typeof origin === 'string') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const { params } = JSON.parse(Buffer.concat(chunks).toString());
          if (['codex_monitor_create_session', 'codex_monitor_append_message', 'codex_monitor_register_turn_wait'].includes(params?.name))
            requests.set(params.arguments.batchId ?? params.arguments.requestId, {
              args: params.arguments,
              origin,
              metadata: params._meta,
            });
        });
      }
      service.app(req, res);
    });
    let detachGateway = service.gateway.attach(central.server, requestGuard(config));
    const clients = new Set<MonitorClient>();
    const stores: DatabaseSync[] = [];
    const controls: NativeDesktopControl[] = [];
    const appServerExits: Promise<void>[] = [];
    try {
      const owner = await service.auth.setup('owner', 'isolated-fixture-password');
      const device = service.auth.issue(owner, 'fixture');
      const api = (method: string, route: string, body?: object) =>
        fetch(central.base + route, {
          method,
          headers: { Authorization: 'Bearer ' + device.token, 'Content-Type': 'application/json' },
          body: body && JSON.stringify(body),
        });
      const issued = await api('POST', '/api/mcp/settings');
      assert.equal(issued.status, 201);
      const { token } = await issued.json();
      const mcp = async (tool: string, args: object, origin?: string, metadata?: object) => {
        const response = await fetch(central.base + '/mcp', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + token,
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2025-11-25',
            ...(origin && { [mainNodeOriginHeader]: origin }),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'codex_monitor_' + tool, arguments: args, _meta: metadata },
          }),
        });
        const body = await response.text();
        assert.equal(response.status, 200, body);
        const encoded = response.headers.get('content-type')?.includes('text/event-stream')
          ? body
              .split('\n')
              .find((line) => line.startsWith('data: '))
              ?.slice(6)
          : body;
        assert.ok(encoded);
        const { result, error } = JSON.parse(encoded);
        assert.ok(result, JSON.stringify(error));
        return result.isError ? JSON.parse(result.content[0].text) : result.structuredContent;
      };
      async function connect(
        name: string,
        permissions: string,
        mcpEnabled = false,
        restrictedReply = false,
      ) {
        const project = path.join(root, name, 'project');
        const home = path.join(root, name, 'codex');
        const cfg = { ...config, codexHome: home, dataDir: path.join(root, name, 'monitor') };
        await Promise.all([mkdir(project, { recursive: true }), mkdir(home, { recursive: true })]);
        await writeFile(
          path.join(home, 'config.toml'),
          [
            'model_provider = "fixture"',
            'model = "gpt-5.4"',
            permissions,
            '[model_providers.fixture]',
            'name = "fixture"',
            'base_url = ' + JSON.stringify(model.base + '/v1'),
            'wire_api = "responses"',
            ...(mcpEnabled
              ? [
                  '[mcp_servers.codex-monitor]',
                  'url = ' + JSON.stringify(central.base + '/mcp'),
                  '[mcp_servers.codex-monitor.http_headers]',
                  'Authorization = ' + JSON.stringify('Bearer ' + token),
                ]
              : []),
            '',
          ].join('\n'),
        );
        const launch = () => {
          const child = spawn(cli!, ['app-server', '--listen', 'stdio://'], {
            cwd: project,
            env: {
              PATH: process.env.PATH,
              SHELL: process.env.SHELL,
              TMPDIR: os.tmpdir(),
              HOME: home,
              USERPROFILE: home,
              CODEX_HOME: home,
            },
          });
          appServerExits.push(new Promise((resolve) => child.once('close', () => resolve())));
          if (restrictedReply) {
            // Emulate a target where managed policy replaces the requested approval policy.
            const stdout = new PassThrough();
            createInterface({ input: child.stdout })
              .on('line', (line) => {
                const reply = JSON.parse(line);
                if (reply.result?.sandbox && reply.result?.thread)
                  reply.result.approvalPolicy = reply.result.approvalPolicy === 'never' ? 'on-request' : 'never';
                stdout.write(JSON.stringify(reply) + '\n');
              })
              .on('close', () => stdout.end());
            Object.defineProperty(child, 'stdout', { value: stdout });
          }
          return child;
        };
        const native = new NativeRpc(home, launch);
        const registered = service.gateway.store.create(name);
        const workspaceId = registered.workspace.id;
        const store = new DatabaseSync(path.join(root, name, 'permissions.sqlite'));
        stores.push(store);
        let client: MonitorClient | undefined;
        const control = new NativeDesktopControl(
          {
            codexHome: home,
            activity: (id) => client?.source.activity(id),
            sessionCwd: async (id) => (await client?.source.get(id))?.cwd,
            workspaceId,
            permissionDb: store,
          },
          {
            launch,
            native,
            generateTitle: async () => undefined,
            owner: async () => {
              throw new ControlError('fixture no owner', false, 409, 'no_owner');
            },
          },
        );
        controls.push(control);
        const { project: saved } = await native.request('project/create', {
          idempotencyKey: randomUUID(),
          name,
          roots: [{ path: project }],
        });
        client = await MonitorClient.start({
          config: cfg,
          serverUrl: central.base,
          workspaceId,
          key: registered.key,
          services: { control },
          reconnectMs: 20,
        });
        clients.add(client);
        await waitFor(() => (client?.connected ? true : undefined), name + ' Client');
        return { workspaceId, projectId: saved.id as string, project, home, control, client };
      }
      const main = await connect(
        'fixture-main',
        'sandbox_mode = "danger-full-access"\napproval_policy = "on-request"\napprovals_reviewer = "user"',
        true,
      );
      const child = await connect(
        'fixture-target',
        'sandbox_mode = "read-only"\napproval_policy = "never"',
        true,
      );
      const locked = await connect(
        'fixture-locked',
        'sandbox_mode = "read-only"\napproval_policy = "never"',
        false,
        true,
      );
      const selection = await api('PUT', '/api/main-node', {
        workspaceId: main.workspaceId,
        projectId: main.projectId,
      });
      assert.equal(selection.status, 200, await selection.clone().text());
      const { target } = await selection.json();
      const mainRoute = '/api/main-node/' + target.revision + '/sessions';
      const queue = (prompt: string, destination = child, override?: string) => {
        const args = {
          workspaceId: destination.workspaceId,
          projectId: destination.projectId,
          requestId: randomUUID(),
          prompt: 'child of ' + prompt,
          permissionMode: override,
        };
        childJobs.set(prompt, args);
        return args;
      };
      const getRequest = (args: { workspaceId: string; requestId: string }) =>
        mcp('get_request_receipt', { workspaceId: args.workspaceId, requestId: args.requestId });
      const completed = async (args: Parameters<typeof getRequest>[0]) =>
        waitFor(async () => {
          const result = await getRequest(args);
          if (result.code === 'NOT_FOUND' || result.state === 'pending' || result.state === 'queued') return;
          assert.equal(result.state, 'succeeded', JSON.stringify(result));
          return result as { sessionId: string; requestId: string; turnId?: string };
        }, 'child receipt');
      const approve = async (prompt: string, control = main.control) => {
        const turn = await waitFor(() => turns.get(prompt), prompt + ' sampled turn');
        const approval = await waitFor(
          () => control.approvals.list(turn.threadId).find(({ kind }) => kind === 'mcp-tool-call'),
          prompt + ' MCP approval',
        );
        control.approvals.answer(turn.threadId, approval.id, 'accept');
        return turn;
      };
      const snapshot = async (id: string, destination = child) =>
        waitFor(
          async () => (await savedTurns(destination.home, id)).at(-1),
          'effective child turn',
        );

      const webText = 'fixture web full';
      const larkText = 'fixture lark parallel';
      await writeMemoryIndex(main.project);
      const catalog = await api(
        'GET', '/api/workspaces/' + main.workspaceId + '/control/projects/' + main.projectId + '/memory-topics',
      );
      assert.equal(catalog.status, 200);
      const { topics } = (await catalog.json()) as ProjectMemoryTopics;
      assert.deepEqual(topics.map(({ name }) => name), ['Codex Monitor', 'DSS', 'cjp-vm 的 Gitee 代理']);
      const webPrompt = [
        webText,
        '',
        '## 相关记忆主题',
        '需要更多上下文时，按需查阅与当前需求相关的记忆。路径相对于当前会话的工作目录。',
        '- Codex Monitor',
        '  - 适用范围 主子会话、Main Code、MCP、Lark 通知及各端部署',
        '  - 短期记忆 memory/codex-monitor/short-term.md',
        '  - 长期记忆 memory/codex-monitor/long-term.md',
      ].join('\n');
      // The isolated model only starts this job if the App Server delivers the exact user message.
      const first = queue(webPrompt, child, 'danger-full-access');
      const second = queue(larkText);
      const webRequest = { requestId: randomUUID(), prompt: webText, memoryTopicIds: [topics[0].id] };
      const web = await api('POST', mainRoute, webRequest);
      assert.equal(web.status, 200, await web.clone().text());
      const { threadId: webId } = await web.json();
      await writeMemoryIndex(main.project, []);
      const replayedCreation = await api('POST', mainRoute, webRequest);
      assert.equal(replayedCreation.status, 200);
      assert.equal((await replayedCreation.json()).threadId, webId);
      const stale = await api('POST', mainRoute, { ...webRequest, requestId: randomUUID() });
      assert.equal(stale.status, 409);
      assert.equal((await stale.json()).state, 'failed');
      const configured = await api('PUT', '/api/notifications', {
        provider: 'lark',
        appId: 'cli_fixture',
        appSecret: 'fixture',
        enabled: true,
        completionMode: 'all',
        publicUrl: 'https://monitor.example.invalid/',
        replyOpenIds: ['ou_fixture'],
      });
      assert.equal(configured.status, 200, await configured.clone().text());
      const receive = await waitFor(() => receiveLark, 'fixture Lark listener');
      const sendLark = (messageId: string, text: string, parentId?: string) => receive({
        app_id: 'cli_fixture',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_fixture' } },
        message: {
          message_id: messageId,
          chat_id: 'oc_fixture',
          chat_type: 'p2p',
          message_type: 'text',
          parent_id: parentId,
          content: JSON.stringify({ text }),
        },
      });
      const store = service.notifications.store;
      const { larkDestination } = store.config();
      const startLark = async (id: string, text: string) => {
        await sendLark(id, text);
        const cardId = 'om_reply_' + id;
        const session = await waitFor(async () => {
          await service.notifications.poll();
          const receipt = larkReplies.get(cardId);
          if (receipt) assert.match(receipt, /Codex 会话已启动/);
          return store.larkTarget(larkDestination, cardId);
        }, 'fixture Lark acknowledgement');
        return { ...session, cardId };
      };
      const larkMain = await startLark('om_fixture_start', larkText);
      const [webOrigin, larkOrigin] = await Promise.all([
        approve(webPrompt),
        waitFor(() => turns.get(larkText), 'fixture Lark Main Node turn'),
      ]);
      assert.equal(webOrigin.threadId, webId);
      assert.equal(larkMain.workspaceId, main.workspaceId);
      assert.equal(larkOrigin.threadId, larkMain.sessionId);
      assert.notEqual(webOrigin.threadId, larkOrigin.threadId);
      const [firstChild, secondChild] = await Promise.all([completed(first), completed(second)]);
      assert.deepEqual(main.control.approvals.list(larkOrigin.threadId), []);
      assert.notEqual(firstChild.sessionId, secondChild.sessionId);
      const assertFullAccess = (effective: Awaited<ReturnType<typeof snapshot>>, cwd: string, approval: string) => {
        assert.deepEqual(effective, {
          turnId: effective.turnId, cwd, sandbox: { type: 'danger-full-access' },
          profile: { type: 'disabled' }, approval, reviewer: 'user',
        });
      };
      assertFullAccess(await snapshot(webOrigin.threadId, main), main.project, 'on-request');
      assertFullAccess(await snapshot(larkOrigin.threadId, main), main.project, 'never');
      assertFullAccess(await snapshot(firstChild.sessionId), child.project, 'on-request');
      assertFullAccess(await snapshot(secondChild.sessionId), child.project, 'never');

      const quoteAfterRelease = async (destination: typeof child, sessionId: string, cardId: string,
        messageId: string, text: string) => {
        await waitFor(async () => {
          const state = await destination.control.state('', sessionId);
          if (state.status !== 'notLoaded') return;
          await destination.client.source.refresh(true);
          return destination.client.source.get(sessionId);
        }, 'the released session to appear in the Client index');
        const firstTurn = await snapshot(sessionId, destination);
        await sendLark(messageId, text, cardId);
        const requestId = larkRequestId(larkDestination, messageId);
        await waitFor(async () => {
          const receipt = store.larkReceipt(larkDestination, messageId);
          if (!receipt || receipt === replyReceipts.queued.text) return;
          if (receipt !== replyReceipts.sent.text) {
            const controlReceipt = await api('GET', '/api/workspaces/' + destination.workspaceId + '/control/requests/' + requestId);
            assert.fail(`${receipt} ${await controlReceipt.text()}`);
          }
          return true;
        }, 'successful Lark reply receipt');
        return waitFor(async () => (await savedTurns(destination.home, sessionId))
          .find(({ turnId }) => turnId !== firstTurn.turnId), 'effective Lark reply turn');
      };
      const ordinary = await startLark('om_fixture_project', 'fixture-target/fixture-target run project task');
      assert.equal(ordinary.workspaceId, child.workspaceId);
      assertFullAccess(await snapshot(ordinary.sessionId), child.project, 'never');
      const resumedOrdinary = await quoteAfterRelease(child, ordinary.sessionId, ordinary.cardId,
        'om_fixture_project_followup', 'continue project task');
      assertFullAccess(resumedOrdinary, child.project, 'never');
      const resumedMain = await quoteAfterRelease(main, larkMain.sessionId, larkMain.cardId,
        'om_fixture_main_followup', 'continue Main Node task');
      assertFullAccess(resumedMain, main.project, 'never');

      const ordinaryWeb = await api('POST', '/api/workspaces/' + child.workspaceId + '/sessions', {
        projectId: child.projectId, requestId: randomUUID(), prompt: 'ordinary Web task',
      });
      assert.equal(ordinaryWeb.status, 200, await ordinaryWeb.clone().text());
      const { threadId: restrictedId } = await ordinaryWeb.json();
      const restrictedStart = await snapshot(restrictedId);
      assert.deepEqual(restrictedStart.sandbox, { type: 'read-only' });
      const restrictedCard = await waitFor(async () => {
        await service.notifications.poll();
        const index = larkCards.findIndex((_, i) =>
          store.larkTarget(larkDestination, 'om_fixture_card_' + (i + 1))?.sessionId === restrictedId);
        return index >= 0 ? 'om_fixture_card_' + (index + 1) : undefined;
      }, 'the restricted Web session completion card');
      const restrictedResume = await quoteAfterRelease(child, restrictedId, restrictedCard,
        'om_fixture_restricted_followup', 'continue read-only Web task');
      assert.deepEqual(restrictedResume, { ...restrictedStart, turnId: restrictedResume.turnId });
      for (const prompt of ['ordinary MCP task', '/goal literal MCP task']) {
        const result = await mcp('create_session', {
          workspaceId: child.workspaceId, projectId: child.projectId, requestId: randomUUID(), prompt,
        });
        assert.equal(result.state, 'succeeded', JSON.stringify(result));
        const effective = await snapshot(result.sessionId);
        assert.deepEqual(effective, { ...restrictedStart, turnId: effective.turnId });
      }
      t.diagnostic('Lark Main Node, its child, and resumed Lark turns use danger-full-access / never / user');

      // A mismatched effective target policy is refused before supplying the first message.
      const blockedText = 'fixture locked target';
      const blocked = queue(blockedText, locked);
      const continueMain = async (text: string, permissionMode?: string) => {
        await waitFor(
          async () =>
            (await main.control.state('', webId)).status !== 'active' ? true : undefined,
          'idle Web parent',
        );
        const response = await api('POST', mainRoute + '/' + webId + '/messages', {
          requestId: randomUUID(),
          prompt: text,
          permissionMode,
        });
        assert.equal(response.status, 200, await response.clone().text());
      };
      await continueMain(blockedText);
      await approve(blockedText);
      const rejected = await waitFor(async () => {
        const result = await getRequest(blocked);
        return result.code === 'NOT_FOUND' || result.state === 'pending' ? undefined : result;
      }, 'policy rejection');
      assert.equal(rejected.state, 'failed', JSON.stringify(rejected));
      assert.match(rejected.error, /权限|sandbox|approval/i);
      await sendLark('om_fixture_policy_mismatch', 'fixture-locked/fixture-locked refused Lark start');
      const rejectedLarkCard = 'om_reply_om_fixture_policy_mismatch';
      const rejectedLark = await waitFor(async () => {
        await service.notifications.poll();
        return larkReplies.get(rejectedLarkCard);
      }, 'Lark start policy rejection');
      assert.match(rejectedLark, /会话创建失败/);
      assert.equal(store.larkTarget(larkDestination, rejectedLarkCard), undefined);
      assert.ok(
        !(
          await readdir(path.join(locked.home, 'sessions'), { recursive: true }).catch(() => [])
        ).some((file) => file.endsWith('.jsonl')),
      );

      const networkText = 'fixture workspace network';
      const network = queue(networkText);
      await continueMain(networkText, 'workspace-write-network');
      await approve(networkText);
      const networkChild = await completed(network);
      const restricted = await snapshot(networkChild.sessionId);
      assert.equal(restricted.cwd, child.project);
      assert.equal(restricted.sandbox.type, 'workspace-write');
      assert.equal(restricted.sandbox.network_access, true);
      assert.equal(restricted.approval, 'on-request');
      assert.equal(restricted.reviewer, 'user');
      assert.notEqual(main.project, child.project);
      assert.ok(
        restricted.profile.file_system.entries.some(
          (entry: any) => entry.access === 'write' && entry.path.path === child.project,
        ),
      );
      assert.ok(!JSON.stringify(restricted.profile).includes(main.project));
      t.diagnostic(
        'Updated Web turn: workspace-write + network=true, effective writable root is the destination project',
      );

      const readOnlyText = 'fixture read-only turn';
      const readOnly = queue(readOnlyText);
      await continueMain(readOnlyText, 'read-only');
      await approve(readOnlyText);
      const readOnlyChild = await snapshot((await completed(readOnly)).sessionId);
      assert.deepEqual(readOnlyChild.sandbox, { type: 'read-only' });
      assert.equal(readOnlyChild.profile.network, 'restricted');
      assert.equal(readOnlyChild.approval, 'on-request');

      const connectedReadOnly = await child.control.create(
        '',
        child.projectId,
        'read-only with network',
        {
          inheritedPermissions: {
            sandbox: { type: 'readOnly', networkAccess: true },
            approvalPolicy: 'on-request',
            approvalsReviewer: 'auto_review',
          },
        },
      );
      const effectiveReadOnly = await snapshot(connectedReadOnly.threadId);
      assert.deepEqual(effectiveReadOnly.sandbox, { type: 'read-only', network_access: true });
      assert.equal(effectiveReadOnly.reviewer, 'auto_review');

      await waitFor(
        async () =>
          (await child.control.state('', firstChild.sessionId)).owner !== 'monitor'
            ? true
            : undefined,
        'idle child writer released',
      );
      const later = await api(
        'POST',
        '/api/workspaces/' + child.workspaceId + '/sessions/' + firstChild.sessionId + '/messages',
        {
          requestId: randomUUID(),
          prompt: 'continue inherited permissions',
        },
      );
      assert.equal(later.status, 200, await later.clone().text());
      const continued = await waitFor(async () => {
        const contexts = await savedTurns(child.home, firstChild.sessionId);
        return contexts.length >= 2 ? contexts.at(-1) : undefined;
      }, 'resumed child permissions');
      assert.equal(continued.sandbox.type, 'danger-full-access');
      assert.equal(continued.approval, 'on-request');
      assert.equal(continued.reviewer, 'user');

      const captured = await waitFor(() => requests.get(first.requestId), 'real MCP request');
      assert.notEqual(captured.origin, requests.get(second.requestId)?.origin);
      const replay = await mcp('create_session', captured.args, captured.origin, captured.metadata);
      assert.equal(replay.sessionId, firstChild.sessionId);
      const unrelatedBody = { ...first, requestId: randomUUID() };
      assert.equal(
        (await mcp('create_session', unrelatedBody, captured.origin, captured.metadata)).code,
        'MAIN_NODE_SOURCE_UNVERIFIED',
      );
      assert.equal(
        (await mcp('create_session', unrelatedBody, undefined, captured.metadata)).code,
        'MAIN_NODE_SOURCE_UNVERIFIED',
      );
      const wrongWorkspace =
        child.workspaceId + captured.origin.slice(captured.origin.indexOf('.'));
      assert.equal(
        (await mcp('create_session', unrelatedBody, wrongWorkspace, captured.metadata)).code,
        'MAIN_NODE_SOURCE_UNVERIFIED',
      );
      assert.equal(
        (
          await api(
            'POST',
            '/api/workspaces/' + child.workspaceId + mainNodeChildRoute.toUpperCase(),
            {},
          )
        ).status,
        404,
      );
      assert.equal(
        (await api('POST', '/api/workspaces/' + main.workspaceId + mainNodeOriginRoute, {})).status,
        404,
      );
      assert.equal(
        (
          await api('POST', '/api/workspaces/' + child.workspaceId + '/sessions', {
            ...unrelatedBody,
            inheritedPermissions: {},
          })
        ).status,
        400,
      );

      let requestJson = service.gateway.requestJson.bind(service.gateway);
      service.gateway.requestJson = async (...args) =>
        args[3] === mainNodeOriginRoute ? { status: 404, body: null } : requestJson(...args);
      assert.equal(
        (await mcp('create_session', unrelatedBody, undefined, captured.metadata)).code,
        'CLIENT_UPGRADE_REQUIRED',
      );
      let oldTargetAttempted = false;
      service.gateway.requestJson = async (...args) => {
        if (args[3] !== mainNodeChildRoute) return requestJson(...args);
        oldTargetAttempted = true;
        return { status: 404, body: null };
      };
      const oldText = 'fixture old target';
      const old = queue(oldText);
      await continueMain(oldText);
      await approve(oldText);
      await waitFor(() => (oldTargetAttempted ? true : undefined), 'old Client creation attempt');
      assert.equal((await getRequest(old)).code, 'NOT_FOUND');
      assert.equal((await mcp('create_session', old)).code, 'REQUEST_ID_CONFLICT');
      service.gateway.requestJson = requestJson;

      const manual = await mcp('create_session', {
        ...first,
        requestId: randomUUID(),
        permissionMode: 'danger-full-access',
      });
      assert.equal(manual.state, 'succeeded', JSON.stringify(manual));
      const manualPermissions = await snapshot(manual.sessionId);
      assert.equal(manualPermissions.sandbox.type, 'danger-full-access');
      assert.equal(manualPermissions.approval, 'never');

      const notices = () => service.notifications.completions.snapshot().notifications;
      const notice = (turnId: string) => notices().find(({ mainNode }) => mainNode?.turnId === turnId);
      const staged = (turnId: string) => service.auth.db.prepare(
        'SELECT 1 FROM main_node_task_reports WHERE turn_id=? AND lark_event IS NOT NULL',
      ).get(turnId);
      const card = async (turnId: string) => waitFor(async () => {
        await service.notifications.poll();
        return larkCards.find(({ body }) => body.elements[0]?.content?.includes(`result=${turnId}`));
      }, 'Lark completion card for ' + turnId);
      const cardsFor = (turnId: string) =>
        larkCards.filter(({ body }) => body.elements[0]?.content?.includes(`result=${turnId}`));
      const normalText = 'fixture dispatch without managed wait';
      const success = {
        workspaceId: child.workspaceId, sessionId: firstChild.sessionId,
        requestId: randomUUID(), prompt: 'held appended execution', nextTurn: true,
      };
      const failure = {
        workspaceId: child.workspaceId, projectId: child.projectId,
        requestId: randomUUID(), prompt: 'held failing execution',
      };
      const finishSuccess = hold(success.prompt);
      const finishFailure = hold(failure.prompt);
      failedPrompts.add(failure.prompt);
      managedSteps.set(normalText, [
        { name: 'codex_monitor_append_message', args: success },
        { name: 'codex_monitor_create_session', args: failure },
      ]);
      await continueMain(normalText);
      const normalTurn = await approve(normalText);
      await approve(normalText);
      const failedReceipt = await completed(failure);
      const successReceipt = await completed(success);
      assert.equal(successReceipt.sessionId, success.sessionId);
      await waitFor(() => staged(normalTurn.turnId), 'normal parent is deferred by the native report');
      assert.ok(!notice(normalTurn.turnId));
      assert.equal(cardsFor(normalTurn.turnId).length, 0);
      finishSuccess();
      const appended = await waitFor(async () => (await getRequest(success)).turnId, 'exact appended turn');
      assert.equal((await card(appended)).header.template, 'grey');
      assert.ok(!notice(normalTurn.turnId));
      assert.equal(cardsFor(normalTurn.turnId).length, 0);
      finishFailure();
      const aggregate = await card(normalTurn.turnId);
      assert.equal(aggregate.header.template, 'red');
      assert.match(aggregate.body.elements[0]!.content!, new RegExp(failedReceipt.sessionId));
      const failedTurn = await waitFor(() => notice(normalTurn.turnId), 'native failure reaches the aggregate notice');
      assert.equal(failedTurn.status, 'failed');
      assert.deepEqual(failedTurn.mainNode?.issues, [{
        workspaceId: child.workspaceId, sessionId: failedReceipt.sessionId, requestId: failure.requestId,
        turnId: failedReceipt.turnId, status: 'failed',
      }]);
      assert.equal((await card(failedReceipt.turnId!)).header.template, 'red');
      assert.equal(cardsFor(normalTurn.turnId).length, 1);

      const retryParent = 'fixture retries a rejected append';
      const runningChild = {
        ...failure, requestId: randomUUID(), prompt: 'held child for append retry',
      };
      const finishRetryChild = hold(runningChild.prompt);
      const rejectAppend = deferStep();
      const retryAppend = deferStep();
      managedSteps.set(retryParent, [
        { name: 'codex_monitor_create_session', args: runningChild },
        rejectAppend.promise,
        retryAppend.promise,
      ]);
      await continueMain(retryParent);
      const retryOrigin = await approve(retryParent);
      const childReceipt = await completed(runningChild);
      assert.ok(childReceipt.turnId);
      await waitFor(async () => {
        const state = await child.control.state('', childReceipt.sessionId);
        await child.client.source.refresh(true);
        return state.status === 'active' && state.turnId === childReceipt.turnId &&
          (await child.client.source.get(childReceipt.sessionId)) ? true : undefined;
      }, 'child is running before the rejected append');
      const message = {
        workspaceId: child.workspaceId, sessionId: childReceipt.sessionId,
        prompt: 'fixture message sent after rejection', nextTurn: false,
      };
      const rejectedAppend = { ...message, requestId: randomUUID(), permissionMode: 'read-only' };
      rejectAppend.resolve({ name: 'codex_monitor_append_message', args: rejectedAppend });
      await approve(retryParent);
      const rejectedReceipt = await waitFor(async () => {
        const receipt = await getRequest(rejectedAppend);
        return receipt.state === 'failed' ? receipt : undefined;
      }, 'permission change is rejected by the running target');
      assert.equal(rejectedReceipt.error, '仅可在会话空闲时切换权限，消息未发送。');
      assert.equal(rejectedReceipt.turnId, undefined);
      const retriedAppend = { ...message, requestId: randomUUID() };
      retryAppend.resolve({ name: 'codex_monitor_append_message', args: retriedAppend });
      await approve(retryParent);
      await completed(retriedAppend);
      await waitFor(() => staged(retryOrigin.turnId), 'retry parent ended before the child');
      assert.ok(!notice(retryOrigin.turnId));
      assert.equal(cardsFor(retryOrigin.turnId).length, 0);
      finishRetryChild();
      const retryCard = await card(retryOrigin.turnId);
      const attempts = [runningChild, rejectedAppend, retriedAppend].map(({ workspaceId, requestId }) =>
        ({ workspaceId, requestId }));
      const outcomes = await mcp('wait_for_turns', { requests: attempts, timeoutMs: 1000 });
      assert.deepEqual(outcomes.results.map(({ status }: { status: string }) => status),
        ['completed', 'delivery_failed', 'completed']);
      assert.equal(outcomes.results[0].turnId, childReceipt.turnId);
      assert.equal(outcomes.results[2].turnId, childReceipt.turnId);
      assert.deepEqual(await getRequest(rejectedAppend), rejectedReceipt);
      assert.equal(retryCard.header.template, 'purple');
      assert.doesNotMatch(retryCard.body.elements[0]!.content!, /子任务未成功|投递失败/);
      const retryNotice = notice(retryOrigin.turnId);
      assert.equal(retryNotice?.status, 'completed');
      assert.deepEqual(retryNotice.mainNode?.issues, []);
      assert.equal(cardsFor(retryOrigin.turnId).length, 1);

      const managedText = 'fixture dispatch and register a managed batch';
      const jobs = [0, 1].map((i) => ({
        workspaceId: child.workspaceId, projectId: child.projectId,
        requestId: randomUUID(), prompt: 'held managed child ' + i,
      }));
      const [finishLeft, finishRight] = jobs.map(({ prompt }) => hold(prompt));
      const batch = {
        batchId: randomUUID(), requests: jobs.map(({ workspaceId, requestId }) => ({ workspaceId, requestId })),
        condition: 'all',
      };
      const finishResume = hold('resume:' + batch.batchId);
      const register = 'codex_monitor_register_turn_wait';
      managedSteps.set(managedText, [
        ...jobs.map((args) => ({ name: 'codex_monitor_create_session', args })),
        { name: register, args: batch },
        { name: register, args: { ...batch, requests: [...batch.requests].reverse() } },
      ]);
      await continueMain(managedText);
      for (let i = 0; i < 4; i++) await approve(managedText);
      const status = () => mcp('get_turn_wait', { batchId: batch.batchId });
      const registered = await waitFor(async () => {
        const result = await status();
        return result.code ? undefined : result;
      }, 'native managed registration');
      assert.equal(registered.state, 'waiting');
      assert.deepEqual(registered.resumes, []);
      assert.equal(registered.origin.sessionId, webId);
      assert.equal(registered.origin.turnId, turns.get(managedText)?.turnId);
      await waitFor(async () => (await main.control.state('', webId)).status !== 'active' ? true : undefined, 'original managed turn ended');
      await waitFor(() => staged(registered.origin.turnId), 'managed parent is deferred');
      assert.equal(resumeTurns.length, 0);
      finishRight!();
      await waitFor(async () => (await status()).results[1]?.status === 'completed' ? true : undefined, 'one managed child completed');
      assert.deepEqual((await status()).resumes, []);
      finishLeft!();
      const resumed = await waitFor(() => resumeTurns.find(({ batchId }) => batchId === batch.batchId), 'managed continuation reaches App Server');
      assert.equal(resumed.threadId, webId);
      assert.notEqual(resumed.turnId, registered.origin.turnId);
      const completedBatch = await waitFor(async () => {
        const result = await status();
        return result.resumes[0]?.state === 'sent' ? result : undefined;
      }, 'persisted continuation receipt');
      assert.equal(completedBatch.state, 'ready');
      assert.deepEqual(completedBatch.resumes, [{ requestId: resumed.requestId, reason: 'all_terminal', state: 'sent' }]);
      assert.ok(!notice(registered.origin.turnId) && !notice(resumed.turnId));
      assert.equal(cardsFor(registered.origin.turnId).length, 0);
      assert.equal(cardsFor(resumed.turnId).length, 0);
      finishResume();
      const waited = await mcp('wait_for_turns', { requests: batch.requests, timeoutMs: 1000 });
      assert.deepEqual(waited.results.map(({ status }: { status: string }) => status), ['completed', 'completed']);
      const [result] = waited.results;
      assert.equal((await mcp('read_turn', { workspaceId: result.workspaceId, sessionId: result.sessionId, turnId: result.turnId })).reply, 'fixture response');
      assert.equal((await card(resumed.turnId)).header.template, 'purple');
      assert.equal((await card(result.turnId)).header.template, 'grey');
      assert.equal(notice(resumed.turnId)?.status, 'completed');
      assert.equal(cardsFor(registered.origin.turnId).length, 0);
      assert.equal(resumeTurns.filter(({ batchId }) => batchId === batch.batchId).length, 1);
      const managedCall = requests.get(batch.batchId)!;
      assert.equal(
        (await mcp('register_turn_wait', batch, managedCall.origin, managedCall.metadata)).code,
        'MAIN_NODE_SOURCE_UNVERIFIED',
      );
      assert.equal(
        (await mcp('register_turn_wait', { ...batch, batchId: randomUUID() })).code,
        'MAIN_NODE_SOURCE_UNVERIFIED',
      );
      assert.equal((await api('POST', '/api/workspaces/' + main.workspaceId + mainNodeResumeRoute.toUpperCase(), {})).status, 404);

      const blockedParent = 'fixture managed approval wait';
      const approvalJob = { ...jobs[0]!, requestId: randomUUID(), prompt: 'held managed approval child' };
      const finishApprovalChild = hold(approvalJob.prompt);
      const approvalBatch = {
        batchId: randomUUID(), requests: [{ workspaceId: approvalJob.workspaceId, requestId: approvalJob.requestId }],
      };
      managedSteps.set(blockedParent, [
        { name: 'codex_monitor_create_session', args: approvalJob },
        { name: register, args: approvalBatch },
      ]);
      await continueMain(blockedParent);
      await approve(blockedParent);
      await approve(blockedParent);
      const approvalReceipt = await completed(approvalJob);
      assert.ok(approvalReceipt.turnId);
      const childApproval = new AbortController();
      t.after(() => childApproval.abort());
      void child.control.approvals.request('item/commandExecution/requestApproval', {
        threadId: approvalReceipt.sessionId, turnId: approvalReceipt.turnId,
        itemId: 'fixture-command-approval', cwd: child.project, command: 'true',
      }, childApproval.signal).catch(() => {});
      const approvalStatus = () => mcp('get_turn_wait', { batchId: approvalBatch.batchId });
      await waitFor(async () => {
        const result = await approvalStatus();
        return result.resumes?.[0]?.state === 'sent' && result.resumes[0].reason === 'blocked' ? result : undefined;
      }, 'one managed continuation for the pending approval');
      for (let i = 0; i < 3; i++) await child.client.notifications.poll();
      assert.equal((await approvalStatus()).resumes.length, 1);
      childApproval.abort();
      finishApprovalChild();
      const afterApproval = await waitFor(async () => {
        const result = await approvalStatus();
        return result.resumes?.[1]?.state === 'sent' && result.resumes[1].reason === 'all_terminal' ? result : undefined;
      }, 'one final continuation after the approval clears and the child finishes');
      const finalApproval = await waitFor(
        () => resumeTurns.find(({ requestId }) => requestId === afterApproval.resumes[1].requestId),
        'the final continuation reaches the model',
      );
      assert.equal((await card(finalApproval.turnId)).header.template, 'purple');
      const intermediate = resumeTurns.find(({ requestId }) => requestId === afterApproval.resumes[0].requestId);
      assert.ok(intermediate);
      assert.equal(cardsFor(intermediate.turnId).length, 0);
      assert.equal(cardsFor(turns.get(blockedParent)!.turnId).length, 0);
      assert.equal(resumeTurns.filter(({ batchId }) => batchId === approvalBatch.batchId).length, 2);

      const readyText = 'fixture register already complete while the Main Node is active';
      const finishParent = hold(readyText);
      const readyBatch = { ...batch, batchId: randomUUID() };
      managedSteps.set(readyText, [{ name: register, args: readyBatch }]);
      await continueMain(readyText);
      await approve(readyText);
      const queued = await waitFor(async () => {
        const result = await mcp('get_turn_wait', { batchId: readyBatch.batchId });
        return result.resumes?.[0]?.state === 'queued' ? result : undefined;
      }, 'continuation queued behind the registering turn');
      assert.ok(!resumeTurns.some(({ batchId }) => batchId === readyBatch.batchId));
      detachGateway();
      await service.close();
      await waitFor(() => !main.client.connected ? true : undefined, 'parent disconnected from stopped fixture Server');
      finishParent();
      service = startService();
      requestJson = service.gateway.requestJson.bind(service.gateway);
      detachGateway = service.gateway.attach(central.server, requestGuard(config));
      const ready = await waitFor(() => resumeTurns.find(({ batchId }) => batchId === readyBatch.batchId), 'queued continuation starts a fresh turn');
      assert.equal(ready.requestId, queued.resumes[0].requestId);
      assert.equal(ready.threadId, webId);
      assert.notEqual(ready.turnId, turns.get(readyText)?.turnId);
      assert.equal(resumeTurns.filter(({ batchId }) => batchId === readyBatch.batchId).length, 1);

      for (const failure of ['timeout', 'offline']) {
        await t.test('verified ordinary creation succeeds with Main Node ' + failure, async () => {
          if (failure === 'offline') {
            await main.client.close();
            clients.delete(main.client);
            await waitFor(
              () =>
                service.gateway
                  .list(false)
                  .some(({ id, online }) => id === main.workspaceId && !online)
                  ? true
                  : undefined,
              'Main Node Client offline',
            );
          }
          let mainLookups = 0;
          service.gateway.requestJson = async (...args) => {
            if (args[0] === main.workspaceId && args[3] === mainNodeOriginRoute) {
              mainLookups++;
              if (failure === 'timeout') return { status: 504, body: null };
            }
            return requestJson(...args);
          };
          try {
            const prompt = 'fixture ordinary origin with Main Node ' + failure;
            const request = queue(prompt, locked, 'danger-full-access');
            const started = await api(
              'POST',
              '/api/workspaces/' + child.workspaceId + '/sessions',
              {
                requestId: randomUUID(),
                projectId: child.projectId,
                prompt,
                permissionMode: 'read-only',
              },
            );
            assert.equal(started.status, 200, await started.clone().text());
            const origin = await approve(prompt, child.control);
            await waitFor(async () => {
              const state = await child.control.state('', origin.threadId);
              return state.status !== 'active' ? true : undefined;
            }, 'ordinary calling turn completed');
            const call = requests.get(request.requestId);
            assert.ok(call?.origin.startsWith(child.workspaceId + '.'));
            assert.equal(
              mainLookups,
              0,
              'ordinary creation queried the unrelated Main Node Client',
            );
            const created = await completed(request);
            const effective = await snapshot(created.sessionId, locked);
            assert.deepEqual(effective.sandbox, { type: 'danger-full-access' });
            assert.equal(effective.approval, 'never');
          } finally {
            service.gateway.requestJson = requestJson;
          }
        });
      }
      assert.equal(
        (
          await mcp(
            'create_session',
            { ...unrelatedBody, requestId: randomUUID() },
            undefined,
            captured.metadata,
          )
        ).code,
        'MAIN_NODE_SOURCE_UNVERIFIED',
      );
      assert.equal(
        (await mcp('create_session', { ...first, requestId: randomUUID() })).state,
        'succeeded',
      );
    } finally {
      for (const release of releases) release();
      detachGateway();
      for (const client of clients) await client.close();
      for (const control of controls) control.close();
      await Promise.all(appServerExits);
      for (const store of stores) store.close();
      await service.close();
      await Promise.all([closeHttp(central.server), closeHttp(model.server)]);
    }
  },
);
