import { randomBytes, randomUUID } from 'node:crypto';
import type { DesktopControl } from '../../server/desktop.js';
import { mainNodeOriginHeader } from '../../server/main-node-permissions.js';
import { larkCardFromMarkdown } from '../../server/notifications/lark.js';
import type { LarkReplyListener } from '../../server/notifications/lark-replies.js';
import { ids } from '../fixture.js';
import { projectId } from '../control-fixture.js';
import { expect, test } from './monitor.js';

type Card = ReturnType<typeof larkCardFromMarkdown>;
const appId = 'cli_fixture';
const recipient = 'ou_fixture';
const chatId = 'oc_fixture';

for (const fails of [false, true]) {
  test(`Main Node publishes one visible ${fails ? 'mixed result' : 'success'} after both executions end`, async ({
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
    const token = await page.evaluate(
      () =>
        localStorage.getItem('codex-monitor.auth.v1') ??
        sessionStorage.getItem('codex-monitor.auth.v1'),
    );
    const admin = { Authorization: 'Bearer ' + token };
    const select = await page.request.put('/api/main-node', {
      headers: admin,
      data: { workspaceId: local.id, projectId },
    });
    expect(select.ok(), await select.text()).toBe(true);
    const settings = await page.request.put('/api/notifications', {
      headers: admin,
      data: {
        provider: 'lark',
        appId,
        appSecret: 'fixture',
        enabled: true,
        completionMode: fails ? 'watched' : 'all',
        replyOpenIds: [recipient],
        publicUrl: monitor.url,
      },
    });
    expect(settings.ok(), await settings.text()).toBe(true);
    const issued = await page.request.post('/api/mcp/settings', { headers: admin });
    expect(issued.status()).toBe(201);
    const credential = (await issued.json()).token;
    // The disposable desktop stands in for App Server. The source route still checks
    // the runtime proof, configured workspace/project and exact session and turn.
    const parent = randomUUID();
    const key = randomBytes(32).toString('base64url');
    const acts = new Map<string, { workspaceId: string; requestId: string }>();
    const mainCwd = (await local.control.projects())[0]!.path;
    const attest: NonNullable<DesktopControl['mainNodeMcpOrigin']> = (input) => {
      const call = acts.get(input.callId ?? '');
      if (
        input.key !== key ||
        input.threadId !== ids.modern ||
        input.turnId !== parent ||
        input.appendSessionId !== ids.modern ||
        !call ||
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
    const rpc = async (tool: string, args: object, callId?: string) => {
      const response = await page.request.post('/mcp', {
        headers: {
          Authorization: 'Bearer ' + credential,
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-11-25',
          ...(callId && { [mainNodeOriginHeader]: local.id + '.' + key }),
        },
        data: {
          id: 1,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: {
            name: 'codex_monitor_' + tool,
            arguments: args,
            ...(callId && {
              _meta: {
                threadId: ids.modern,
                callId,
                'x-codex-turn-metadata': { thread_id: ids.modern, turn_id: parent },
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
    const dispatch = async (peer: typeof left, nextTurn: boolean) => {
      const callId = randomUUID();
      const requestId = randomUUID();
      acts.set(callId, { workspaceId: peer.id, requestId });
      const args = {
        workspaceId: peer.id,
        sessionId: ids.modern,
        requestId,
        nextTurn,
        prompt: '等待测试结束',
      };
      const result = await rpc('append_message', args, callId);
      expect(result?.state).toBe(nextTurn ? 'queued' : 'succeeded');
      expect(await rpc('append_message', args, callId)).toMatchObject({ requestId });
      return { workspaceId: peer.id, requestId };
    };
    const leftRequest = await dispatch(left, false);
    const rightRequest = await dispatch(right, true);
    const leftTurn = latest(left);
    local.data.hist
      .prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,NULL)')
      .run(ids.modern, parent, 20, 'inProgress', Math.floor(Date.now() / 1000));
    finish(local, parent);
    const service = monitor.service;
    const cards = (workspace: string, turnId: string) =>
      [...sent].filter(([, { body }]) => {
        const content = body.elements[0]?.content ?? '';
        return content.includes('result=' + turnId) && content.includes('workspace=' + workspace);
      });
    const notices = page.getByRole('region', { name: '任务通知' });
    const parentNotice = notices
      .locator('article')
      .filter({ hasText: '开发 codex-monitor 实时监控' });
    await expect
      .poll(() =>
        service.auth.db.prepare('SELECT 1 FROM main_node_task_reports WHERE turn_id=?').get(parent),
      )
      .toBeTruthy();
    await expect(parentNotice).toHaveCount(0);
    expect(cards(local.id, parent)).toHaveLength(0);

    if (fails) {
      // The history fixture stores whole seconds, while a manual watch starts in milliseconds.
      await expect.poll(() => service.notifications.store.watched(
        left.id, ids.modern, Math.floor(Date.now() / 1000) * 1000,
      )).toBe(true);
    }
    finish(left, leftTurn);
    await expect(notices.getByRole('link', { name: '查看已完成会话：子会话甲' })).toBeVisible();
    await expect.poll(() => cards(left.id, leftTurn)[0]?.[1].header?.template).toBe('grey');
    await expect(parentNotice).toHaveCount(0);
    expect(cards(local.id, parent)).toHaveLength(0);

    // This target's active turn predates the queued delivery. Its completion
    // retains the ordinary policy and leaves the parent waiting for the next turn.
    const unrelated = latest(right);
    finish(right, unrelated);
    await expect.poll(latest.bind(null, right)).not.toBe(unrelated);
    const rightTurn = latest(right);
    await expect
      .poll(async () => (await rpc('get_request_receipt', rightRequest))?.state)
      .toBe('succeeded');
    if (!fails)
      await expect.poll(() => cards(right.id, unrelated)[0]?.[1].header?.template).toBe('green');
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
        await expect(parentNotice).toHaveCount(0);
      } finally {
        approval.abort();
      }
    }
    await expect(parentNotice).toHaveCount(0);
    expect(cards(local.id, parent)).toHaveLength(0);
    finish(right, rightTurn, fails ? 'failed' : 'completed');

    await expect(parentNotice.getByText(fails ? '任务失败' : '任务已完成')).toBeVisible();
    await expect
      .poll(() => cards(local.id, parent)[0]?.[1].header?.template)
      .toBe(fails ? 'red' : 'purple');
    await expect
      .poll(() => cards(right.id, rightTurn)[0]?.[1].header?.template)
      .toBe(fails ? 'red' : 'grey');
    if (fails) {
      await expect(parentNotice.getByText('1 个子任务未成功')).toBeVisible();
      const issue = await parentNotice.getByRole('link', { name: /子会话 / }).getAttribute('href');
      const params = new URL(issue!, monitor.url).searchParams;
      expect(params.get('workspace')).toBe(right.id);
      expect(params.get('result')).toBe(rightTurn);
      expect(cards(local.id, parent)[0]![1].body.elements[0]!.content).toContain(
        'result=' + rightTurn,
      );
    }
    await expect(parentNotice).toHaveCount(1);
    expect(cards(local.id, parent)).toHaveLength(1);
    expect((await rpc('get_request_receipt', leftRequest)).turnId).toBe(leftTurn);

    if (!fails) {
      const [messageId, original] = cards(left.id, leftTurn)[0]!;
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
      expect((await reply('继续子会话甲'))?.toast?.type).toBe('success');
      await expect.poll(() => updated.get(messageId)?.header).toEqual(original.header);
      expect(left.control.sends).toBe(sendCount + 1);
      expect(right.control.sends).toBe(rightSendCount);
      await expect.poll(() => cards(left.id, latest(left))[0]?.[1].header?.template).toBe('green');
      service.auth.db
        .prepare('UPDATE notification_lark_messages SET delivery_id=NULL WHERE message_id=?')
        .run(messageId);
      expect((await reply('再核对一次', 'fixture-update-token'))?.toast?.type).toBe('success');
      await expect.poll(() => fallbackUpdate?.header).toEqual(original.header);
      expect(left.control.sends).toBe(sendCount + 2);
      read!({
        app_id: appId,
        reader: { reader_id: { open_id: recipient } },
        message_id_list: [messageId],
      });
      await expect
        .poll(() =>
          service.notifications.completions.pendingId(left.id + ':' + ids.modern + ':' + leftTurn),
        )
        .toBeUndefined();
      await expect(parentNotice).toHaveCount(1);
    }
  });
}
