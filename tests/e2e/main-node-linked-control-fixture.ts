import { randomUUID } from 'node:crypto';
import type { Locator, TestType } from '@playwright/test';
import type { MainNodeExecutionBinding, MainNodeOverviewBase } from '../../src/control-types.js';
import { appendExecutions, executionEvent, recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { overviewUI } from './main-node-linked-overview-fixture.js';
import { expect, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

type Fixtures = typeof test extends TestType<infer T, infer _W> ? T : never;

export async function verifyLinkedChildControl(
  { page, local, monitor }: Pick<Fixtures, 'page' | 'local' | 'monitor'>, mobile: boolean,
) {
  const parentTitle = '主会话控制验收';
  const childTitle = '保留较早派发的子会话';
  const threadOnlyTitle = '等待轮次回执的子会话';
  const child = await monitor.addWorkspace('子会话执行节点', childTitle);
  const threadOnly = await monitor.addWorkspace('仅有会话地址的节点', threadOnlyTitle);
  const threadId = ids.modern;
  const firstTurn = 'turn-1';
  const nextTurn = randomUUID();
  const childPath = `/api/workspaces/${child.id}/sessions/${threadId}`;
  const threadOnlyPath = `/api/workspaces/${threadOnly.id}/sessions/${threadId}`;
  const origin = { workspaceId: local.id, sessionId: threadId, turnId: firstTurn };
  const address = { workspaceId: child.id, sessionId: threadId };
  local.data.state.prepare('UPDATE threads SET title=? WHERE id=?').run(parentTitle, threadId);
  child.control.owner = 'monitor';
  recordFixtureDispatch(monitor.service, origin, { ...address, turnId: firstTurn });
  appendExecutions(local.data.home, threadId, executionEvent(threadOnly.id));
  const { auth, notifications } = monitor.service;
  const queued = { workspaceId: threadOnly.id, requestId: randomUUID() };
  expect(notifications.mainNodeTasks!.begin(origin, queued)).toBe(true);
  auth.db.prepare('INSERT INTO turn_wait_requests (workspace_id,request_id) VALUES (?,?)')
    .run(queued.workspaceId, queued.requestId);
  const receipt = { requestId: queued.requestId, sessionId: threadId };
  expect(notifications.turnWaits!.recordDelivery(queued.workspaceId, { ...receipt, state: 'queued' })).toBe(true);

  const history = (n: number) => `子会话历史进展 ${n}，核对测试报告与附件。`;
  for (let n = 1; n <= 32; n++) child.data.append(history(n));
  await page.setViewportSize(mobile ? { width: 320, height: 720 } : { width: 1340, height: 820 });
  await page.goto(mobile ? '/main-node' : '/main-code');
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  const overview = overviewUI(page);
  const press = (button: Locator) => mobile ? button.tap() : button.click();
  const openChild = (title: string) => press(overview.row(title).getByRole('button', { name: title, exact: true }));
  const composer = overview.detail.getByLabel('向会话发送消息', { exact: true });
  const append = composer.getByRole('button', { name: '追加消息', exact: true });
  const settings = composer.getByRole('button', { name: '发送设置', exact: true });
  const connecting = composer.getByText('正在连接 Codex…', { exact: true });
  const input = composer.getByRole('textbox', { name: '发送给 Codex 的消息' });
  const closeDetail = () => press(overview.detail.getByRole('button', {
    name: mobile ? '返回任务全览' : '关闭会话详情', exact: true,
  }));
  const waitForBinding = (workspaceId: string, matches: (binding: MainNodeExecutionBinding) => boolean) =>
    page.waitForResponse(async (response) => {
      if (!response.ok() || !new URL(response.url()).pathname.endsWith('/overview')) return false;
      const base = await response.json() as MainNodeOverviewBase;
      return !!base.groups?.find(({ parent }) => parent.id === threadId)?.links.some((link) =>
        link.workspaceId === workspaceId && link.sessionId === threadId && matches(link.binding));
    });
  const detailReads: URL[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === childPath || url.pathname === threadOnlyPath) detailReads.push(url);
  });

  await overview.open();
  await expect(overview.row(childTitle)).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => url.pathname === childPath + '/control', async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  try {
    await openChild(childTitle);
    await expect(connecting).toBeVisible();
    await expect(settings).toHaveCount(0);
  } finally {
    release();
  }
  await expect(settings).toBeVisible();
  const typed = '保留跨轮次的隔离草稿。';
  await input.fill(typed);
  await expect(append).toBeEnabled();
  const timeline = overview.detail.locator('.timeline-scroll');
  const reading = (n: number) => timeline.getByText(history(n), { exact: true });
  await reading(12).scrollIntoViewIfNeeded();
  await expect(reading(12)).toBeInViewport();
  await expect(overview.detail.getByRole('button', { name: '回到最新', exact: true })).toBeVisible();
  const quote = timeline.locator('.message').filter({ hasText: history(12) })
    .getByRole('button', { name: '引用消息', exact: true });
  await press(quote);
  const draft = `${typed}\n\n> **Codex**\n>\n> ${history(12)}\n\n`;
  await expect(input).toHaveValue(draft);

  const now = Date.now();
  child.data.hist.prepare("UPDATE thread_turns SET status='completed',completed_at=? WHERE thread_id=? AND turn_id=?")
    .run(Math.floor(now / 1000), threadId, firstTurn);
  child.data.hist.prepare("INSERT INTO thread_turns VALUES(?,?,2,'inProgress',?,NULL)")
    .run(threadId, nextTurn, Math.floor(now / 1000));
  const nextProgress = '新轮次已开始，控制仍应指向同一子会话。';
  child.data.hist.prepare('INSERT INTO thread_items VALUES(?,?,?,100,?,?,?,NULL)')
    .run(threadId, nextTurn, 'new-progress', now, JSON.stringify({
      type: 'agentMessage', text: nextProgress, phase: 'commentary',
    }), now);
  child.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(now, threadId);
  await expect(timeline.getByText(nextProgress, { exact: true })).toBeAttached();
  await expect(connecting).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(reading(12)).toBeInViewport();
  await expect(input).toHaveValue(draft);

  const newBinding = waitForBinding(child.id, (binding) => binding.state === 'turn' && binding.turnId === nextTurn);
  const currentControl = page.waitForResponse(async (response) =>
    new URL(response.url()).pathname === childPath + '/control' && response.ok() &&
      (await response.json()).turnId === nextTurn,
    { timeout: 15000 });
  recordFixtureDispatch(monitor.service, origin, { ...address, turnId: nextTurn });
  await newBinding;
  expect(await (await currentControl).json()).toMatchObject({ available: true, running: true, desktopChannel: true });
  await expect(settings).toBeVisible();
  await expect(reading(12)).toBeInViewport();
  await press(settings);
  await expect(composer.getByRole('checkbox', { name: '桌面通道', exact: true })).toBeEnabled();
  await press(composer.getByRole('button', { name: '关闭发送设置', exact: true }));

  if (mobile) await closeDetail();
  await expect(overview.row(threadOnlyTitle)).toContainText('消息排队中');
  const readThreadOnlyControl = page.waitForResponse((response) =>
    new URL(response.url()).pathname === threadOnlyPath + '/control' && response.ok());
  await openChild(threadOnlyTitle);
  expect(await (await readThreadOnlyControl).json()).toMatchObject({ available: true, running: true });
  await expect(settings).toBeVisible();
  await expect(input).toHaveValue('');
  const deliveredToThread = waitForBinding(threadOnly.id, (binding) =>
    binding.state === 'historical' && binding.delivery === 'turn-unconfirmed');
  expect(notifications.turnWaits!.recordDelivery(queued.workspaceId, { ...receipt, state: 'succeeded' })).toBe(true);
  await deliveredToThread;
  const threadOnlyDraft = '仅有会话地址时也能追加。';
  await input.fill(threadOnlyDraft);
  await expect(append).toBeEnabled();
  const threadOnlySent = page.waitForResponse((response) =>
    new URL(response.url()).pathname === threadOnlyPath + '/messages' && response.request().method() === 'POST');
  await press(append);
  expect((await threadOnlySent).ok()).toBe(true);
  expect(threadOnly.control.sends).toBe(1);

  if (mobile) await closeDetail();
  await openChild(childTitle);
  await expect(input).toHaveValue(draft);
  if (mobile) {
    await closeDetail();
    await page.goForward();
    await expect(input).toHaveValue(draft);
  }
  await expect(append).toBeEnabled();
  await child.stop();
  await expect(overview.detail.getByText('工作空间已离线，等待重新连接。', { exact: true })).toBeVisible();
  await expect(timeline.getByText(nextProgress, { exact: true })).toBeAttached();
  await expect(connecting).toHaveCount(0);
  await expect(input).toHaveValue(draft);
  await expect(composer.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
  const unavailable = '隔离节点暂时无法读取控制状态。';
  await page.route((url) => url.pathname === childPath + '/control', (route) =>
    route.fulfill({ status: 503, json: { error: unavailable } }), { times: 1 });
  const reconnectedDetail = page.waitForResponse((response) =>
    response.ok() && new URL(response.url()).pathname === childPath);
  await child.start();
  await reconnectedDetail;
  await expect(timeline.getByText(nextProgress, { exact: true })).toBeAttached();
  await expect(composer.getByText(unavailable, { exact: true })).toBeVisible();
  await expect(settings).toHaveCount(0);
  await press(composer.getByTitle('刷新发送状态', { exact: true }));
  await expect(settings).toBeVisible();
  await expect(append).toBeEnabled();

  const sent = page.waitForResponse((response) =>
    new URL(response.url()).pathname === childPath + '/messages' && response.request().method() === 'POST');
  await press(append);
  const response = await sent;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({ prompt: draft });
  expect(child.control.sends).toBe(1);
  expect(local.control.sends).toBe(0);
  expect(child.data.hist.prepare('SELECT item_json FROM thread_items WHERE thread_id=? AND turn_id=? AND item_json LIKE ?')
    .get(threadId, nextTurn, '%"type":"userMessage"%' + typed + '%')).toBeTruthy();
  expect(detailReads.length).toBeGreaterThanOrEqual(2);
  expect(detailReads.every((url) => !url.searchParams.has('turnId'))).toBe(true);
}
