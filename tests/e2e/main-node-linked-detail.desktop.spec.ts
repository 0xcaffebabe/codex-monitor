import type { Locator } from '@playwright/test';
import { ids } from '../fixture.js';
import {
  exactTurn, expectOverviewWidth, overviewUI, setupLinkedOverview, titles,
} from './main-node-linked-overview-fixture.js';
import { captureMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('the linked overview insets the active goal and message editor together', async ({
  page, local, signedIn: _signedIn,
}, info) => {
  await page.setViewportSize({ width: 1340, height: 820 });
  await page.goto('/main-code');
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  const overview = overviewUI(page);
  await overview.open();
  await overview.row(localTitle).getByRole('button', { name: localTitle, exact: true }).click();
  const composer = overview.detail.getByLabel('向会话发送消息', { exact: true });
  await composer.getByRole('button', { name: '快捷操作', exact: true }).click();
  await composer.getByRole('button', { name: '目标', exact: true }).click();
  const goalManager = composer.getByRole('dialog', { name: '目标管理' });
  const objective = '复核本轮报告预览和附件，在隔离项目中记录全部验收步骤。';
  await goalManager.getByRole('textbox', { name: '目标内容', exact: true }).fill(objective);
  await goalManager.getByRole('button', { name: '设置目标并执行', exact: true }).click();
  await goalManager.getByRole('button', { name: '关闭目标管理', exact: true }).click();
  const goal = composer.getByLabel('会话目标', { exact: true });
  await expect(goal).toHaveAttribute('data-status', 'active');
  await expect(goal).toContainText(objective);
  await expect(composer.getByText('目标已更新，Codex 已接收执行指令。', { exact: true })).toBeVisible();
  // The control fixture completes sends immediately. Keep this goal's turn active to inspect the append form.
  local.data.hist.prepare("UPDATE thread_turns SET status='inProgress',completed_at=NULL WHERE thread_id=?").run(ids.modern);
  await composer.getByTitle('刷新发送状态', { exact: true }).click();
  await expect(composer.getByText('向当前执行追加消息', { exact: true })).toBeVisible();

  const editor = composer.getByRole('textbox', { name: '发送给 Codex 的消息' });
  const add = composer.getByRole('button', { name: '添加内容', exact: true });
  const send = composer.getByRole('button', { name: '追加消息', exact: true });
  const message = '追加一条隔离验收消息。';
  await editor.fill(message);
  await add.click();
  await expect(composer.getByRole('button', { name: '添加附件', exact: true })).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(add).toHaveAttribute('aria-expanded', 'false');

  const verifySpacing = async (width: number) => {
    const geometry = await composer.evaluate((element) => {
      const panel = element.closest('.timeline-column')!.getBoundingClientRect();
      const form = element.querySelector('.prompt-form')!.getBoundingClientRect();
      const aligned = Array.from(element.querySelectorAll(':scope > :is(.composer-heading, .session-goal-strip, .goal-strip-notice, .prompt-form)'))
        .filter((part) => part.getClientRects().length)
        .map((part) => part.getBoundingClientRect());
      const timeline = element.closest('.timeline-column')!.querySelector('.timeline')!;
      return {
        left: form.left - panel.left,
        right: panel.right - form.right,
        bottom: panel.bottom - form.bottom,
        timelineInset: parseFloat(getComputedStyle(timeline).paddingRight),
        aligned: aligned.every((part) => Math.abs(part.left - form.left) < 1 && Math.abs(part.right - form.right) < 1),
        overflow: element.scrollWidth - element.clientWidth,
      };
    });
    expect(geometry.left).toBeGreaterThanOrEqual(12);
    expect(geometry.left).toBeCloseTo(geometry.right, 0);
    expect(geometry.left).toBeCloseTo(geometry.timelineInset, 0);
    expect(geometry.bottom).toBeGreaterThanOrEqual(10);
    expect(geometry).toMatchObject({ aligned: true, overflow: 0 });
    if (width <= 760) await expect(overview.list).toBeHidden();
    await expectOverviewWidth(page, width);
    await expect(send).toBeInViewport({ ratio: 1 });
    await expect(composer.getByRole('button', { name: '停止当前执行', exact: true })).toBeEnabled();
  };
  await verifySpacing(1340);
  await captureMainNodeList(page, info, 'main-node-linked-editor-1340');
  for (const width of [1120, 390, 320]) {
    await page.setViewportSize({ width, height: 820 });
    await verifySpacing(width);
  }
  await page.setViewportSize({ width: 1340, height: 820 });
  await send.click();
  await expect.poll(() => local.control.sends).toBe(2);
  await expect(overview.detail.getByText('测试回复：' + message, { exact: true })).toBeAttached();
});

test('the linked overview automatically loads older messages after opening an exact child turn', async ({
  page, local, monitor, signedIn: _signedIn,
}) => {
  test.setTimeout(60000);
  const { runner } = await setupLinkedOverview({ page, local, monitor }, '/main-node');
  const childMessage = (n: number) => '子会话历史 ' + String(n).padStart(3, '0');
  const parentMessage = (n: number) => '主会话历史 ' + String(n).padStart(3, '0');
  const now = Date.now();
  for (const { data, text } of [{ data: runner.data, text: childMessage }, { data: local.data, text: parentMessage }]) {
    data.hist.prepare('DELETE FROM thread_items WHERE thread_id=?').run(ids.modern);
    const insert = data.hist.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
    for (let n = 1; n <= 145; n++) {
      const at = now - 180_000 + n * 1000;
      const item = n === 128 ? { type: 'userMessage', content: text(n) } : { type: 'agentMessage', text: text(n), phase: 'commentary' };
      insert.run(ids.modern, n < 128 ? 'older-turn' : exactTurn, 'history-' + n, n, at, JSON.stringify(item), at, at);
    }
  }
  const overview = overviewUI(page);
  await overview.open();
  await overview.row(titles.running).getByRole('button', { name: titles.running, exact: true }).click();
  const timeline = overview.detail.getByRole('region', { name: '会话时间线' });
  const message = (text: string) => timeline.getByText(text, { exact: true });
  const anchorOf = (text: string) => timeline.locator('.message').filter({ hasText: text });
  const atTop = (anchor: Locator) => anchor.evaluate((element) => {
    const scroll = element.closest('.timeline-scroll')!;
    scroll.scrollTop = 0;
    return element.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
  });
  const anchorOffset = (anchor: Locator) => anchor.evaluate((element) =>
    element.getBoundingClientRect().top - element.closest('.timeline-scroll')!.getBoundingClientRect().top);
  const remoteHistory = (url: URL) =>
    url.pathname === '/api/workspaces/' + runner.id + '/sessions/' + ids.modern && url.searchParams.has('before');

  await expect(message(childMessage(128))).toBeInViewport();
  await expect(message(childMessage(105))).toHaveCount(0);
  const remoteAnchor = anchorOf(childMessage(106));
  const offset = await atTop(remoteAnchor);
  await expect(message(childMessage(105))).toBeAttached();
  await expect(message(childMessage(65))).toHaveCount(0);
  await expect.poll(() => anchorOffset(remoteAnchor)).toBeCloseTo(offset, 0);
  runner.data.append(childMessage(146));
  await expect(message(childMessage(146))).toBeAttached();
  await expect(message(childMessage(105))).toBeAttached();
  await expect.poll(() => anchorOffset(remoteAnchor)).toBeCloseTo(offset, 0);

  await page.route(remoteHistory, (route) =>
    route.fulfill({ status: 503, json: { error: '隔离历史读取失败' } }), { times: 1 });
  await atTop(anchorOf(childMessage(66)));
  const retry = timeline.getByRole('button', { name: '重试加载更早的记录' });
  await expect(retry).toBeVisible();
  await expect(message(childMessage(65))).toHaveCount(0);
  await retry.click();
  await expect(message(childMessage(65))).toBeAttached();
  await expect(message(childMessage(25))).toHaveCount(0);

  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(remoteHistory, async (route) => {
    await held;
    await route.continue().catch(() => {});
  }, { times: 1 });
  try {
    const pending = page.waitForRequest((request) => remoteHistory(new URL(request.url())));
    await atTop(anchorOf(childMessage(26)));
    expect(new URL((await pending).url()).searchParams.get('before')).toBe('26');
    await overview.row(titles.parent).getByRole('button', { name: titles.parent, exact: true }).click();
    await expect(overview.detail.getByRole('heading', { name: titles.parent, exact: true })).toBeVisible();
    await expect(message(parentMessage(145))).toBeInViewport();
  } finally {
    release();
  }
  await expect(message(childMessage(25))).toHaveCount(0);
  const parentAnchor = anchorOf(parentMessage(106));
  const parentOffset = await atTop(parentAnchor);
  await expect(message(parentMessage(105))).toBeAttached();
  await expect.poll(() => anchorOffset(parentAnchor)).toBeCloseTo(parentOffset, 0);
  await expect(message(childMessage(65))).toHaveCount(0);
});
