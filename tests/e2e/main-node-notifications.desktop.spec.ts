import { randomBytes, randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { ControlError } from '../../server/control-error.js';
import type { DesktopControl } from '../../server/desktop.js';
import { mainNodeOriginHeader } from '../../server/main-node-permissions.js';
import { larkCardFromMarkdown } from '../../server/notifications/lark.js';
import type { LarkReplyListener } from '../../server/notifications/lark-replies.js';
import type { CompletionNotificationSnapshot } from '../../src/types.js';
import { ids } from '../fixture.js';
import { projectId } from '../control-fixture.js';
import { expect, test } from './monitor.js';

type Card = ReturnType<typeof larkCardFromMarkdown>;
const appId = 'cli_fixture';
const recipient = 'ou_fixture';
const chatId = 'oc_fixture';

async function configureNotifications(
  page: Page,
  workspaceId: string,
  publicUrl: string,
  completionMode: 'all' | 'watched',
) {
  const token = await page.evaluate(
    () =>
      localStorage.getItem('codex-monitor.auth.v1') ??
      sessionStorage.getItem('codex-monitor.auth.v1'),
  );
  const admin = { Authorization: 'Bearer ' + token };
  const select = await page.request.put('/api/main-node', {
    headers: admin,
    data: { workspaceId, projectId },
  });
  expect(select.ok(), await select.text()).toBe(true);
  const settings = await page.request.put('/api/notifications', {
    headers: admin,
    data: {
      provider: 'lark',
      appId,
      appSecret: 'fixture',
      enabled: true,
      completionMode,
      replyOpenIds: [recipient],
      publicUrl,
    },
  });
  expect(settings.ok(), await settings.text()).toBe(true);
  const issued = await page.request.post('/api/mcp/settings', { headers: admin });
  expect(issued.status()).toBe(201);
  const credential = (await issued.json()).token;
  const rpc = async (
    tool: string,
    args: object,
    origin?: { key: string; callId: string; turnId: string },
  ) => {
    const response = await page.request.post('/mcp', {
      headers: {
        Authorization: 'Bearer ' + credential,
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-11-25',
        ...(origin && { [mainNodeOriginHeader]: workspaceId + '.' + origin.key }),
      },
      data: {
        id: 1,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          name: 'codex_monitor_' + tool,
          arguments: args,
          ...(origin && {
            _meta: {
              threadId: ids.modern,
              callId: origin.callId,
              'x-codex-turn-metadata': { thread_id: ids.modern, turn_id: origin.turnId },
            },
          }),
        },
      },
    });
    const body = await response.text();
    expect(response.ok(), body).toBe(true);
    const json = response.headers()['content-type']?.includes('text/event-stream')
      ? body
          .split('\n')
          .find((line) => line.startsWith('data: '))!
          .slice(6)
      : body;
    return JSON.parse(json).result.structuredContent;
  };
  return { admin, rpc };
}

for (const fails of [false, true]) {
  test(fails ? 'Main Node summarizes silent child failures and sends approval reminders'
    : 'Main Node sends both parent replies and keeps child completions silent across turns', async ({
    page,
    monitor,
    local,
    signedIn: _signedIn,
  }) => {
    const left = await monitor.addWorkspace('左侧工作站', '子会话甲');
    const right = await monitor.addWorkspace('右侧工作站', '子会话乙');
    const sent = new Map<string, Card>();
    const updated = new Map<string, Card>();
    let fallbackUpdate: Card | undefined;
    let action: Parameters<LarkReplyListener>[2];
    let read: Parameters<LarkReplyListener>[3];
    monitor.lark.listen = (_config, _reply, callback, readCallback) => {
      action = callback;
      read = readCallback;
      return {
        close() {},
        getConnectionStatus: () => ({ state: 'connected', reconnectAttempts: 0 }),
      };
    };
    monitor.lark.send = async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.includes('/auth/'))
        return Response.json({ code: 0, tenant_access_token: 'test', expire: 7200 });
      if (pathname === '/open-apis/interactive/v1/card/update') {
        const { token, card } = JSON.parse(String(init?.body));
        expect(token).toBe('fixture-update-token');
        fallbackUpdate = card;
        return Response.json({ code: 0 });
      }
      if (pathname === '/open-apis/im/v1/messages') {
        const { content, receive_id } = JSON.parse(String(init?.body));
        expect(receive_id).toBe(recipient);
        const messageId = 'om_fixture_' + (sent.size + 1);
        sent.set(messageId, JSON.parse(content) as Card);
        return Response.json({ code: 0, data: { message_id: messageId, chat_id: chatId } });
      }
      const messageId = pathname.split('/').at(-1)!;
      expect(sent.has(messageId)).toBe(true);
      if (init?.method === 'GET')
        return Response.json({
          code: 0,
          data: {
            items: [
              {
                message_id: messageId,
                chat_id: chatId,
                msg_type: 'interactive',
                body: { content: JSON.stringify(sent.get(messageId)) },
              },
            ],
          },
        });
      expect(init?.method).toBe('PATCH');
      updated.set(messageId, JSON.parse(JSON.parse(String(init?.body)).content));
      return Response.json({ code: 0 });
    };
    const { admin, rpc } = await configureNotifications(
      page,
      local.id,
      monitor.url,
      fails ? 'watched' : 'all',
    );
    // The disposable desktop stands in for App Server. The source route still checks
    // the runtime proof, configured workspace/project and exact session and turn.
    const parent = randomUUID();
    const key = randomBytes(32).toString('base64url');
    const acts = new Map<string, { workspaceId: string; requestId: string; turnId: string }>();
    const mainCwd = (await local.control.projects())[0]!.path;
    const attest: NonNullable<DesktopControl['mainNodeMcpOrigin']> = (input) => {
      const call = acts.get(input.callId ?? '');
      if (
        input.key !== key ||
        input.threadId !== ids.modern ||
        input.appendSessionId !== ids.modern ||
        !call ||
        call.turnId !== input.turnId ||
        call.workspaceId !== input.workspaceId ||
        call.requestId !== input.requestId
      )
        return;
      return {
        bound: true,
        cwd: mainCwd,
        call: { readNetworkRequirements: async () => ({ requirements: null }) },
      };
    };
    Object.assign(local.control, { mainNodeMcpOrigin: attest });
    const latest = (peer: typeof left) =>
      String(
        peer.data.hist
          .prepare(
            'SELECT turn_id FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1',
          )
          .get(ids.modern)!.turn_id,
      );
    const finish = (
      peer: typeof left,
      turnId: string,
      state: 'completed' | 'failed' = 'completed',
    ) => {
      const now = Math.floor(Date.now() / 1000);
      peer.data.hist
        .prepare('UPDATE thread_turns SET status=?,completed_at=? WHERE thread_id=? AND turn_id=?')
        .run(state, now, ids.modern, turnId);
    };
    const finishParent = (turnId: string, ordinal: number, reply: string) => {
      const endedAt = Math.floor(Date.now() / 1000);
      local.data.hist
        .prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,?)')
        .run(ids.modern, turnId, ordinal, 'completed', endedAt, endedAt);
      local.data.hist
        .prepare('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?,?)')
        .run(ids.modern, turnId, randomUUID(), ordinal, endedAt * 1000,
          JSON.stringify({ type: 'agentMessage', text: reply, phase: 'final' }), null, null);
      return endedAt;
    };
    for (const peer of [left, right]) {
      const original = peer.control.send.bind(peer.control);
      peer.control.send = async (...args) => {
        const result = await original(...args);
        const turnId = latest(peer);
        if (args[2] === '等待测试结束')
          peer.data.hist
            .prepare(
              "UPDATE thread_turns SET status='inProgress',completed_at=NULL WHERE turn_id=?",
            )
            .run(turnId);
        return { ...result, turnId };
      };
    }
    if (fails)
      expect(
        (
          await page.request.put('/api/notifications/watches', {
            headers: admin,
            data: { workspaceId: left.id, sessionId: ids.modern, watched: true },
          })
        ).ok(),
      ).toBe(true);
    const dispatch = async (peer: typeof left, nextTurn: boolean, turnId = parent) => {
      const callId = randomUUID();
      const requestId = randomUUID();
      acts.set(callId, { workspaceId: peer.id, requestId, turnId });
      const args = {
        workspaceId: peer.id,
        sessionId: ids.modern,
        requestId,
        nextTurn,
        prompt: '等待测试结束',
      };
      const origin = { key, callId, turnId };
      const result = await rpc('append_message', args, origin);
      expect(result?.state).toBe(nextTurn ? 'queued' : 'succeeded');
      expect(await rpc('append_message', args, origin)).toMatchObject({ requestId });
      return { workspaceId: peer.id, requestId };
    };
    const leftRequest = await dispatch(left, false);
    const rightRequest = await dispatch(right, true);
    const leftTurn = latest(left);
    const firstReply = '第一轮主回复，执行还在继续。';
    const firstEndedAt = finishParent(parent, 20, firstReply);
    const followUp = randomUUID();
    const service = monitor.service;
    const cards = (workspace: string, turnId: string) =>
      [...sent].filter(([, { body }]) => {
        const content = body.elements[0]?.content ?? '';
        return content.includes('result=' + turnId) && content.includes('workspace=' + workspace);
      });
    const outcomes = service.auth.db.prepare(`SELECT status FROM turn_wait_outcomes
      WHERE workspace_id=? AND session_id=? AND turn_id=?`);
    const expectSilentEnd = async (peer: typeof left, turnId: string, status: 'completed' | 'failed') => {
      await expect.poll(() => outcomes.get(peer.id, ids.modern, turnId)?.status).toBe(status);
      await service.notifications.poll();
      const key = `${peer.id}:${ids.modern}:${turnId}`;
      expect(service.notifications.store.has(key)).toBe(false);
      expect(service.notifications.completions.pendingId(key)).toBeUndefined();
      expect(cards(peer.id, turnId)).toHaveLength(0);
    };
    const notices = page.getByRole('region', { name: '任务通知' });
    const parentNotice = notices
      .locator('article')
      .filter({ hasText: '开发 codex-monitor 实时监控' });
    const noticeForTurn = (turnId: string) => parentNotice.filter({
      has: page.locator(`a[href*="result=${turnId}"]`),
    });
    await expect
      .poll(() =>
        service.auth.db.prepare('SELECT 1 FROM main_node_task_reports WHERE turn_id=?').get(parent),
      )
      .toBeTruthy();
    await expect(parentNotice).toHaveCount(0);
    const expectMainReply = async (turnId: string, endedAt: number, reply: string) => {
      await expect.poll(() => cards(local.id, turnId).length).toBe(1);
      const card = cards(local.id, turnId)[0]![1];
      expect(card.header?.template).toBe('purple');
      expect(card.body.elements[0]?.content).toContain(reply);
      expect(card.body.elements[0]?.content).toContain(new Date(endedAt * 1000).toLocaleTimeString(
        'zh-CN', { timeZone: 'Asia/Shanghai', hour12: false },
      ));
    };
    if (!fails) {
      await expectMainReply(parent, firstEndedAt, firstReply);
      const followUpRequest = await dispatch(left, false, followUp);
      expect((await rpc('get_request_receipt', followUpRequest)).turnId).toBe(leftTurn);
      await expect.poll(() => Math.floor(Date.now() / 1000)).toBeGreaterThan(firstEndedAt);
      const nextReply = '第二轮主回复，已追加到同一执行轮次。';
      const secondEndedAt = finishParent(followUp, 21, nextReply);
      await expectMainReply(followUp, secondEndedAt, nextReply);
      expect(await left.control.state('', ids.modern)).toMatchObject({ status: 'active', turnId: leftTurn });
      expect(cards(left.id, leftTurn)).toHaveLength(0);
      await expect(parentNotice).toHaveCount(0);
    }

    if (fails) {
      // The history fixture stores whole seconds, while a manual watch starts in milliseconds.
      await expect.poll(() => service.notifications.store.watched(
        left.id, ids.modern, Math.floor(Date.now() / 1000) * 1000,
      )).toBe(true);
    }
    finish(left, leftTurn);
    await expectSilentEnd(left, leftTurn, 'completed');
    await expect(notices.getByRole('link', { name: /查看.*会话：子会话甲/ })).toHaveCount(0);
    if (!fails) await expect(noticeForTurn(followUp).getByText('任务已完成')).toBeVisible();
    await expect(noticeForTurn(parent)).toHaveCount(0);
    expect(cards(local.id, parent)).toHaveLength(fails ? 0 : 1);

    // Keep the queued send blocked until the independent outcome has been reported.
    const unrelated = latest(right);
    right.control.compacting = true;
    finish(right, unrelated, fails ? 'failed' : 'completed');
    const independentNotice = notices.getByRole('link', { name: /查看.*会话：子会话乙/ });
    await expect(independentNotice).toBeVisible();
    await expect.poll(() => cards(right.id, unrelated)[0]?.[1].header?.template).toBe(fails ? 'red' : 'green');
    expect((await rpc('get_request_receipt', rightRequest)).state).toBe('queued');
    right.control.compacting = false;
    await expect.poll(latest.bind(null, right)).not.toBe(unrelated);
    const rightTurn = latest(right);
    await expect
      .poll(async () => (await rpc('get_request_receipt', rightRequest))?.state)
      .toBe('succeeded');
    if (fails) {
      const approval = new AbortController();
      const pending = right.control.approvals.request(
        'item/commandExecution/requestApproval',
        {
          threadId: ids.modern,
          turnId: rightTurn,
          itemId: 'fixture-approval',
          cwd: (await right.control.projects())[0]!.path,
          command: 'true',
        },
        approval.signal,
      );
      void pending.catch(() => {});
      try {
        await expect
          .poll(() =>
            [...sent.values()].some(
              ({ header }) =>
                header?.title.content === 'Codex 待审批' && header.template === 'orange',
            ),
          )
          .toBe(true);
        const waiting = await rpc('wait_for_turns', { requests: [rightRequest], timeoutMs: 5000 });
        expect(waiting.results).toEqual([expect.objectContaining({
          ...rightRequest, turnId: rightTurn, status: 'blocked', blocker: { kind: 'approval', id: expect.any(String) },
        })]);
        await expect(parentNotice).toHaveCount(0);
      } finally {
        approval.abort();
      }
    }
    await expect(noticeForTurn(parent)).toHaveCount(0);
    finish(right, rightTurn, fails ? 'failed' : 'completed');

    await expect(noticeForTurn(parent).getByText(fails ? '任务失败' : '任务已完成')).toBeVisible();
    await expectSilentEnd(right, rightTurn, fails ? 'failed' : 'completed');
    if (fails) {
      await expect(parentNotice.getByText('1 个子任务未成功')).toBeVisible();
      const issue = await parentNotice.getByRole('link', { name: /子会话 / }).getAttribute('href');
      const params = new URL(issue!, monitor.url).searchParams;
      expect(params.get('workspace')).toBe(right.id);
      expect(params.get('result')).toBe(rightTurn);
    }
    expect(cards(local.id, parent)).toHaveLength(fails ? 0 : 1);
    expect(cards(local.id, followUp)).toHaveLength(fails ? 0 : 1);
    const waited = await rpc('wait_for_turns', { requests: [leftRequest, rightRequest], timeoutMs: 5000 });
    expect(waited.results).toEqual([
      expect.objectContaining({ ...leftRequest, turnId: leftTurn, status: 'completed' }),
      expect.objectContaining({ ...rightRequest, turnId: rightTurn, status: fails ? 'failed' : 'completed' }),
    ]);

    const [messageId, original] = cards(right.id, unrelated)[0]!;
    if (!fails) {
      const reply = (text: string, token?: string) =>
        action!({
          app_id: appId,
          event_id: randomUUID(),
          token,
          operator: { open_id: recipient },
          context: { open_message_id: messageId, open_chat_id: chatId },
          action: {
            tag: 'button',
            name: 'send_to_session',
            form_value: { session_reply: text, desktop_channel: true },
          },
        });
      const sendCount = left.control.sends;
      const rightSendCount = right.control.sends;
      expect((await reply('继续子会话乙'))?.toast?.type).toBe('success');
      await expect.poll(() => updated.get(messageId)?.header).toEqual(original.header);
      expect(left.control.sends).toBe(sendCount);
      expect(right.control.sends).toBe(rightSendCount + 1);
      const continued = latest(right);
      expect(continued).not.toBe(rightTurn);
      await expectSilentEnd(right, continued, 'completed');
      service.auth.db
        .prepare('UPDATE notification_lark_messages SET delivery_id=NULL WHERE message_id=?')
        .run(messageId);
      expect((await reply('再核对一次', 'fixture-update-token'))?.toast?.type).toBe('success');
      await expect.poll(() => fallbackUpdate?.header).toEqual(original.header);
      expect(right.control.sends).toBe(rightSendCount + 2);
      expect(latest(right)).not.toBe(continued);
      await expectSilentEnd(right, latest(right), 'completed');
    }
    expect(sent.size).toBe(fails ? 2 : 3);
    await expect(independentNotice).toHaveCount(1);
    read!({
      app_id: appId,
      reader: { reader_id: { open_id: recipient } },
      message_id_list: [messageId],
    });
    await expect(independentNotice).toHaveCount(0);
    await expect(noticeForTurn(parent)).toHaveCount(1);
    const response = await page.request.get('/api/notifications/completions', { headers: admin });
    expect(response.ok(), await response.text()).toBe(true);
    const snapshot: CompletionNotificationSnapshot = await response.json();
    expect(snapshot.notifications).toHaveLength(fails ? 1 : 2);
    expect(snapshot.notifications.map(({ workspaceId }) => workspaceId)).toEqual(fails ? [local.id] : [local.id, local.id]);
  });
}

test('a managed create after two rejected appends sends the original reply and the final resume on Lark', async ({
  page,
  monitor,
  local,
  signedIn: _signedIn,
}) => {
  const child = await monitor.addWorkspace('执行工作空间', '执行会话');
  const cards: Card[] = [];
  monitor.lark.send = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.includes('/auth/'))
      return Response.json({ code: 0, tenant_access_token: 'test', expire: 7200 });
    expect(pathname).toBe('/open-apis/im/v1/messages');
    const { content, receive_id } = JSON.parse(String(init?.body));
    expect(receive_id).toBe(recipient);
    cards.push(JSON.parse(content) as Card);
    return Response.json({
      code: 0,
      data: { message_id: 'om_fixture_' + cards.length, chat_id: chatId },
    });
  };
  const { rpc } = await configureNotifications(page, local.id, monitor.url, 'all');
  const title = '检查本机是否安装 Lark CLI';
  const parent = randomUUID();
  const key = randomBytes(32).toString('base64url');
  const cwd = (await local.control.projects())[0]!.path;
  const file = String(
    local.data.state.prepare('SELECT rollout_path FROM threads WHERE id=?').get(ids.modern)!
      .rollout_path,
  );
  local.data.state.prepare('UPDATE threads SET title=? WHERE id=?').run(title, ids.modern);
  local.data.hist
    .prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,NULL)')
    .run(ids.modern, parent, 2, 'inProgress', Math.floor(Date.now() / 1000));
  await appendFile(
    file,
    JSON.stringify({
      type: 'turn_context',
      payload: {
        cwd,
        turn_id: parent,
        sandbox_policy: { type: 'danger-full-access' },
        permission_profile: { type: 'disabled' },
        approval_policy: 'on-request',
        approvals_reviewer: 'user',
      },
    }) + '\n',
  );

  const calls = new Map<string, { workspaceId: string; requestId: string }>();
  const attest: NonNullable<DesktopControl['mainNodeMcpOrigin']> = (input) => {
    const call = calls.get(input.callId ?? '');
    if (
      input.key !== key ||
      input.threadId !== ids.modern ||
      input.turnId !== parent ||
      !call ||
      call.workspaceId !== input.workspaceId ||
      call.requestId !== input.requestId
    )
      return;
    return {
      bound: true,
      cwd,
      call: { file, readNetworkRequirements: async () => ({ requirements: null }) },
    };
  };
  Object.assign(local.control, { mainNodeMcpOrigin: attest });
  const invoke = (tool: string, workspaceId: string, requestId: string, args: object) => {
    const callId = randomUUID();
    calls.set(callId, { workspaceId, requestId });
    return rpc(tool, args, { key, callId, turnId: parent });
  };
  Object.assign(child.control, { inheritedCreationPermissions: true });
  const send = child.control.send.bind(child.control);
  child.control.send = async (...args) => {
    if (args[1] === ids.legacy) throw new ControlError('no-handler-for-request', false, 502);
    return send(...args);
  };
  const create = child.control.create.bind(child.control);
  child.control.create = async (...args) => {
    const result = await create(...args);
    const { turnId } = await child.control.state('', result.threadId);
    return { ...result, turnId };
  };
  const sendResume = local.control.send.bind(local.control);
  local.control.send = async (...args) => {
    const result = await sendResume(...args);
    const { turnId } = await local.control.state('', result.threadId);
    return { ...result, turnId };
  };
  const failedAppends = [randomUUID(), randomUUID()].map((requestId) => ({
    workspaceId: child.id,
    requestId,
  }));
  const failedReceipts = [];
  for (const [i, target] of failedAppends.entries()) {
    const receipt = await invoke('append_message', child.id, target.requestId, {
      ...target,
      sessionId: ids.legacy,
      prompt: '登录后试读，尝试 ' + (i + 1),
    });
    expect(receipt).toMatchObject({
      requestId: target.requestId,
      state: 'failed',
      error: 'no-handler-for-request',
    });
    expect(receipt.turnId).toBeUndefined();
    failedReceipts.push(receipt);
  }
  const target = { workspaceId: child.id, requestId: randomUUID() };
  const created = await invoke('create_session', child.id, target.requestId, {
    ...target,
    projectId,
    prompt: '在新会话验证登录与试读',
  });
  expect(created.state).toBe('succeeded');
  expect(created.sessionId).not.toBe(ids.legacy);
  expect(created.turnId).toBeTruthy();
  const batchId = randomUUID();
  const batch = await invoke('register_turn_wait', local.id, batchId, {
    batchId,
    requests: [target],
  });
  expect(batch.origin).toMatchObject({
    workspaceId: local.id,
    sessionId: ids.modern,
    turnId: parent,
  });
  expect(batch.results).toEqual([expect.objectContaining(target)]);
  await expect
    .poll(async () => (await rpc('get_turn_wait', { batchId })).resumes[0]?.state)
    .toBe('queued');
  local.data.hist
    .prepare("UPDATE thread_turns SET status='completed',completed_at=? WHERE turn_id=?")
    .run(Math.floor(Date.now() / 1000), parent);
  await expect
    .poll(async () => (await rpc('get_turn_wait', { batchId })).resumes[0]?.state)
    .toBe('sent');
  const ready = await rpc('get_turn_wait', { batchId });
  expect(ready.results).toEqual([
    expect.objectContaining({
      ...target,
      status: 'completed',
      turnId: created.turnId,
    }),
  ]);
  expect(ready.resumes).toEqual([
    {
      requestId: expect.any(String),
      reason: 'all_terminal',
      state: 'sent',
    },
  ]);
  const resume = { workspaceId: local.id, requestId: ready.resumes[0].requestId };
  const waited = await rpc('wait_for_turns', { requests: [resume], timeoutMs: 5000 });
  const resumedTurn = waited.results[0]?.turnId;
  expect(waited.results).toEqual([
    expect.objectContaining({
      ...resume,
      sessionId: ids.modern,
      status: 'completed',
      turnId: expect.any(String),
    }),
  ]);
  expect(resumedTurn).not.toBe(parent);

  const notice = page
    .getByRole('region', { name: '任务通知' })
    .locator('article')
    .filter({ hasText: title });
  await expect(notice).toHaveCount(1);
  await expect.soft(notice).toHaveAttribute('data-status', 'completed', { timeout: 1000 });
  await expect.soft(notice).not.toContainText(/子任务未成功|投递失败/, { timeout: 1000 });
  const href = await notice.getByRole('link', { name: new RegExp(title) }).getAttribute('href');
  expect(href).toBeTruthy();
  expect(new URL(href!, monitor.url).searchParams.get('result')).toBe(resumedTurn);
  const parentCards = () => cards.filter(({ header }) => header?.title.content.includes(title));
  await expect.poll(() => parentCards().length).toBe(2);
  for (const turnId of [parent, resumedTurn]) {
    const card = parentCards().find(({ body }) => body.elements[0]?.content?.includes('result=' + turnId));
    expect(card?.header).toMatchObject({
      template: 'purple',
      title: { content: expect.stringContaining(title + ' · 已结束') },
    });
    expect.soft(JSON.stringify(card)).not.toMatch(/子任务未成功|投递失败 ·/);
    expect(JSON.stringify(card)).not.toContain(ids.legacy);
  }
  expect(cards).toHaveLength(2);
  await expect(page.getByRole('link', { name: '查看已完成会话：在新会话验证登录与试读' })).toHaveCount(0);
  for (const [i, append] of failedAppends.entries())
    expect(await rpc('get_request_receipt', append)).toEqual(failedReceipts[i]);
});
