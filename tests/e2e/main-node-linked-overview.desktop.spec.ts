import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import type { MainNodeOverviewBase } from '../../src/control-types.js';
import { date } from '../../src/shared/format.js';
import { executionLog } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { captureMainNodeList } from './main-node-sessions-fixture.js';
import {
  approvalReason, exactTurn, expectLinkedLocations, expectOverviewRowLayout, expectOverviewWidth,
  overviewUI, progressText, readOverviewScroll, setupLinkedOverview, setupScrollableOverview, titles,
  verifyOverviewDeliveryRecovery, verifyOverviewProgress, verifyProgressiveOverview,
} from './main-node-linked-overview-fixture.js';
import { expect, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('linked overview updates the parent row after a later delivery and keeps failed records on desktop', async ({
  page, local, monitor, signedIn: _signedIn,
}) => {
  test.setTimeout(55000);
  await verifyOverviewDeliveryRecovery({ page, local, monitor }, false);
});

for (const width of [1873, 1340, 1120] as const) {
  test(`overview progress keeps three lines through refresh at ${width} CSS pixels`, async ({
    page, local, monitor, signedIn: _signedIn,
  }, info) => {
    test.setTimeout(50000);
    await verifyOverviewProgress({ page, local, monitor }, info, width);
  });
}

test('Main Code progressively loads and refreshes workspace rows at 1340 CSS pixels', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  test.setTimeout(50000);
  await verifyProgressiveOverview({ page, local, monitor }, info, 1340);
});

test('linked overview follows the bottom through polling in a desktop split with a pager', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1340, height: 820 });
  const fixture = await setupScrollableOverview({ page, local, monitor }, '/main-code', 22);
  const { overview, parents, changed, first, second, added, above } = fixture;
  await overview.row(parents[0].title).getByRole('button', { name: parents[0].title, exact: true }).click();
  await expect(overview.detail.getByRole('heading', { name: parents[0].title })).toBeVisible();
  const pager = overview.list.getByRole('button', { name: '加载更多' });
  const children = overview.row(changed.title).locator('..').locator('.linked-overview-child .linked-overview-title');
  const bounds = (await overview.scroll.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.wheel(0, 10000);
  await expect(pager).toBeInViewport({ ratio: 1 });
  await expect(overview.row(first.title)).toBeInViewport({ ratio: 1 });
  const measure = async (stage: string) => {
    const result = await readOverviewScroll(overview.scroll);
    await info.attach(stage, { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    return result;
  };
  const before = await measure('scrolled to the bottom');
  expect(before.top).toBeGreaterThan(100);
  expect(Math.abs(before.gap)).toBeLessThanOrEqual(1);
  await captureMainNodeList(page, info, 'desktop-split-before-refresh');

  const reads = fixture.holdAddedReads();
  const addedRow = overview.row(added.title);
  const process = addedRow.getByRole('button', { name: /^执行过程/ });
  try {
    fixture.addChild();
    await expect(overview.row(changed.title)).toContainText('3 个子会话');
    await expect.poll(() => reads.summary.started).toBeGreaterThan(0);
    await expect(addedRow).toHaveCount(0);
    expect(Math.abs((await measure('associations received')).gap)).toBeLessThanOrEqual(1);
    reads.summary.release();
    await expect(children).toHaveText([added.title, first.title, second.title]);
    await expect.poll(() => reads.progress.started).toBeGreaterThan(0);
    await expect(process).toHaveCount(0);
    const summary = await measure('child summary received');
    expect(summary.height).toBeGreaterThan(before.height);
    expect.soft(Math.abs(summary.gap)).toBeLessThanOrEqual(1);
  } finally {
    reads.close();
  }
  await expect(addedRow).toContainText('补充报告的最新进展。');
  await expect(process).toBeVisible();
  const withProgress = await measure('child progress received');
  expect(withProgress.height).toBeGreaterThan(before.height);
  await captureMainNodeList(page, info, 'desktop-split-after-refresh');
  expect(Math.abs(withProgress.gap)).toBeLessThanOrEqual(1);
  await expect(pager).toBeInViewport({ ratio: 1 });

  fixture.reorder();
  await expect(children).toHaveText([second.title, added.title, first.title]);
  expect(Math.abs((await measure('children reordered')).gap)).toBeLessThanOrEqual(1);
  fixture.complete();
  await expect(children).toHaveText([second.title, added.title]);
  const completed = await measure('completed child removed from running');
  expect(completed.height).toBeLessThan(withProgress.height);
  expect(Math.abs(completed.gap)).toBeLessThanOrEqual(1);

  await page.mouse.wheel(0, -260);
  await expect.poll(async () => (await readOverviewScroll(overview.scroll)).gap).toBeGreaterThan(200);
  const reading = overview.row(parents[16].title);
  await expect(reading).toBeInViewport({ ratio: 1 });
  const readingY = (await reading.boundingBox())!.y;
  const away = await measure('user scrolled away from bottom');
  fixture.addChildAbove();
  await expect(overview.row(above.title)).toHaveCount(1);
  const refreshed = await measure('refresh while reading');
  expect(refreshed.height).toBeGreaterThan(away.height);
  expect(refreshed.gap).toBeGreaterThan(200);
  expect(Math.abs((await reading.boundingBox())!.y - readingY)).toBeLessThanOrEqual(1);

  await page.mouse.wheel(0, 10000);
  await expect(pager).toBeInViewport({ ratio: 1 });
  await pager.click();
  await expect(overview.row(parents[21].title)).toHaveCount(1);
  await expect(pager).toHaveCount(0);
  expect((await readOverviewScroll(overview.scroll)).gap).toBeGreaterThan(1);
});

test('full width linked overview follows the bottom and honors list controls', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  await page.setViewportSize({ width: 1120, height: 820 });
  const fixture = await setupScrollableOverview({ page, local, monitor }, '/main-node', 12);
  const { overview, parents, changed, added } = fixture;
  await expect(overview.detail).toHaveCount(0);
  await expect(overview.list.getByRole('button', { name: '加载更多' })).toHaveCount(0);
  const tail = overview.row(parents.at(-1)!.title);
  const goToBottom = async () => {
    await overview.scroll.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect(tail).toBeInViewport({ ratio: 0.98 });
    const bottom = await readOverviewScroll(overview.scroll);
    expect(bottom.top).toBeGreaterThan(0);
    expect(Math.abs(bottom.gap)).toBeLessThanOrEqual(1);
  };
  await goToBottom();
  fixture.addChild();
  await expect(overview.row(added.title)).toContainText('补充报告的最新进展。');
  expect(Math.abs((await readOverviewScroll(overview.scroll)).gap)).toBeLessThanOrEqual(1);
  await expect(tail).toBeInViewport({ ratio: 0.98 });
  await captureMainNodeList(page, info, 'desktop-full-width-after-refresh');

  const toggle = overview.row(changed.title).locator('.linked-overview-expand');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(overview.row(added.title)).toHaveCount(0);
  await goToBottom();
  await overview.scroll.evaluate((element) => { element.scrollTop -= 120; });
  expect((await readOverviewScroll(overview.scroll)).gap).toBeGreaterThan(1);
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await expect(overview.row(added.title)).toHaveCount(1);
  expect((await readOverviewScroll(overview.scroll)).gap).toBeGreaterThan(1);

  await goToBottom();
  await overview.search.fill('滚动验收');
  await expect(tail).toHaveCount(1);
  expect(await readOverviewScroll(overview.scroll)).toMatchObject({ top: 0 });
  await goToBottom();
  await overview.filters.getByRole('button', { name: /^全部/ }).click();
  await expect(tail).toHaveCount(1);
  expect(await readOverviewScroll(overview.scroll)).toMatchObject({ top: 0 });
});

test('Main Node overview groups verified dispatches, opens real approvals and searches archived children beyond the source page', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1340, height: 820 });
  const fixture = await setupLinkedOverview({ page, local, monitor }, '/main-code', 102);
  const overview = overviewUI(page);
  const details: string[] = [];
  const recordsRead: string[] = [];
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (/^\/api\/workspaces\/[^/]+\/sessions\/[a-f0-9-]{36}$/u.test(pathname)) details.push(pathname);
    if (pathname.endsWith('/executions')) recordsRead.push(pathname);
  });

  await overview.open();
  const parent = overview.row(titles.parent);
  const runner = overview.row(titles.running);
  const reviewer = overview.row(titles.approval);
  await expect(overview.filters.getByRole('button', { name: '全部 108', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(overview.filters.getByRole('button', { name: '待处理 1', exact: true })).toBeVisible();
  await expect(overview.filters.getByRole('button', { name: '进行中 1', exact: true })).toBeVisible();
  await expect(overview.filters.getByRole('button', { name: '已归档 103', exact: true })).toBeVisible();
  await expect(overview.list.locator('tbody').first()).toContainText(titles.parent);
  await expect(parent).toContainText('4 个子会话');
  await expect(parent).toContainText('1 待处理');
  await expect(parent.getByText('进行中', { exact: true })).toBeVisible();
  await expect(parent.getByText('主轮次已结束，托管等待子会话', { exact: true })).toBeVisible();
  const parentActivity = parent.locator('.linked-overview-title-row time');
  await expect(parentActivity).toHaveAttribute('datetime', new Date(fixture.childTime).toISOString());
  await expect(parentActivity).toHaveAttribute('title', date(fixture.childTime));
  await expect(reviewer.getByText('待审批', { exact: true })).toBeVisible();
  await expect(reviewer.getByTitle(approvalReason, { exact: true })).toBeVisible();
  const runningBackground = await runner.locator('.status.running').evaluate((badge) => getComputedStyle(badge).backgroundColor);
  const approvalBackground = await reviewer.locator('.status.pending-approval').evaluate((badge) => getComputedStyle(badge).backgroundColor);
  expect(runningBackground).not.toBe(approvalBackground);
  await expect(parent).toHaveCSS('background-color', runningBackground);
  await expect(runner).toHaveCSS('background-color', runningBackground);
  await expect(reviewer).toHaveCSS('background-color', approvalBackground);
  await expect(runner).toContainText(progressText);
  await expect(runner).toHaveCount(1);
  await expect(reviewer).toHaveCount(1);
  const childFilters = overview.childFilters(titles.parent);
  await expect(childFilters.getByRole('button', { name: '进行中', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(overview.row(titles.archivedChild)).toHaveCount(0);
  await childFilters.getByRole('button', { name: '全部', exact: true }).click();
  const parentTitle = await parent.getByRole('button', { name: titles.parent, exact: true }).boundingBox();
  const childTitle = await runner.getByRole('button', { name: titles.running, exact: true }).boundingBox();
  expect(childTitle!.x - parentTitle!.x).toBeGreaterThan(8);
  await expectLinkedLocations(overview, true);
  const pending = overview.row(titles.pendingDelivery);
  await expect(pending).toContainText('投递待确认');
  await expect(pending.getByText('已完成', { exact: true })).toHaveCount(0);
  const failed = overview.row(titles.failedDelivery);
  const failedProgress = failed.locator('.linked-overview-progress');
  await expect(failedProgress).toHaveText('等待下一轮');
  await expect(failedProgress.locator('time')).toHaveCount(0);
  await expect(failed.getByRole('button', { name: /^执行过程/ })).toHaveCount(0);
  const failedParentProgress = '主会话已核对投递日志，正在整理结果。';
  const failedLog = executionLog(local.data.home, fixture.failedSessionId);
  const failedProgressAt = new Date().toISOString();
  await appendFile(failedLog, JSON.stringify({
    type: 'event_msg', timestamp: failedProgressAt,
    payload: { type: 'agent_message', phase: 'commentary', message: failedParentProgress },
  }) + '\n');
  await expect(failedProgress).toContainText(failedParentProgress);
  await expect(failedProgress.locator('time')).toHaveAttribute('datetime', failedProgressAt);
  await appendFile(failedLog, JSON.stringify({
    type: 'event_msg', timestamp: new Date().toISOString(),
    payload: { type: 'item_completed', item: { type: 'commandExecution', id: 'legacy-tool-no-start', command: 'fixture tool' } },
  }) + '\n');
  const undatedTool = failed.locator('.linked-overview-meta').getByRole('button', { name: '执行过程', exact: true });
  await expect(undatedTool).toBeVisible();
  await expect(undatedTool.locator('time')).toHaveCount(0);
  await expect(failed.locator('.linked-overview-name').getByText('投递失败', { exact: true })).toBeVisible();
  await expect(overview.row(titles.syncing).getByText('执行关联同步中', { exact: true })).toBeVisible();
  await expect(overview.list.getByText('未关联节点', { exact: true })).toHaveCount(0);
  await expect(overview.detail).toHaveCount(0);
  expect(details).toEqual([]);
  expect(recordsRead).toEqual([]);
  const headers = overview.list.getByRole('columnheader');
  const expectTableLayout = async (name: string) => {
    await expect(headers).toHaveText(['会话', '最新进展']);
    const widths = await headers.evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
    expect(widths[0]).toBeCloseTo((widths[0] + widths[1]) * 0.36, 1);
    await info.attach(name, { body: JSON.stringify(widths), contentType: 'application/json' });
    await expectOverviewRowLayout(parent);
    await expectOverviewRowLayout(runner);
    await expectOverviewWidth(page, 1340);
  };
  await expectTableLayout('full-table-column-widths');
  await captureMainNodeList(page, info, 'main-node-linked-overview-1340');

  await parent.getByRole('button', { name: titles.parent, exact: true }).click();
  await expect(overview.detail.getByRole('heading', { name: titles.parent })).toBeVisible();
  await expect(parent).toHaveCSS('background-color', runningBackground);
  await expect(parent).toHaveCSS('outline-style', 'solid');
  await expect(overview.list).toBeVisible();
  await expect(overview.dialog.getByRole('navigation', { name: '任务导航' })).toHaveCount(0);
  expect(details.every((entry) => entry.endsWith(`/${local.id}/sessions/${ids.modern}`))).toBe(true);
  const parentLocations = parent.locator('.linked-overview-location');
  const expectedLocations = await parentLocations.allTextContents();
  const detailLocations = overview.detail.locator('.detail-heading-meta .detail-summary-project');
  await expect(detailLocations).toHaveText(expectedLocations);
  await captureMainNodeList(page, info, 'main-node-linked-parent-locations-1340x820');
  await page.setViewportSize({ width: 1120, height: 820 });
  await expectOverviewWidth(page, 1120);
  for (const location of await detailLocations.all()) await expect(location).toBeInViewport({ ratio: 1 });
  await captureMainNodeList(page, info, 'main-node-linked-parent-locations-1120x820');
  await page.setViewportSize({ width: 1340, height: 820 });

  await overview.detail.getByRole('button', { name: '更多会话操作' }).click();
  await overview.detail.getByRole('button', { name: '会话信息', exact: true }).click();
  const sessionInfo = overview.detail.getByRole('dialog', { name: '会话信息', exact: true });
  await expect(sessionInfo.getByText('本机工作空间', { exact: true })).toBeVisible();
  await expect(sessionInfo.getByText(path.join(local.data.root, 'project'), { exact: true })).toBeVisible();
  await sessionInfo.getByRole('button', { name: '关闭会话信息' }).click();

  await overview.filters.getByRole('button', { name: /^已归档/ }).click();
  await expect(overview.list.locator('.linked-overview-parent').first()).toBeVisible();
  await expect(parent).toHaveCount(0);
  await expect(detailLocations).toHaveText(expectedLocations);
  await overview.filters.getByRole('button', { name: /^全部/ }).click();

  await undatedTool.click();
  await expect(overview.detail.locator('.activity-group[open]').filter({
    has: page.locator('[id$="legacy-tool-no-start"]'),
  })).toBeVisible();

  const parentProcess = parent.locator('.linked-overview-meta').getByRole('button', { name: /^执行过程/ });
  await expect(parentProcess).toHaveAccessibleName(/^执行过程，最后一次工具调用 /u);
  const tool = local.data.hist.prepare("SELECT started_at_ms, completed_at_ms FROM thread_items WHERE thread_id=? AND item_id='tool-fail'")
    .get(ids.modern)!;
  await expect(parentProcess.locator('time')).toHaveAttribute('datetime', new Date(Number(tool.started_at_ms)).toISOString());
  await parentProcess.click();
  const parentGroup = overview.detail.locator('.activity-group[open]').filter({ has: page.locator('[id$="tool-1"]') });
  await expect(parentGroup).toBeVisible();
  await expect(parentGroup.locator('.activity-time time').last()).toHaveAttribute('datetime', new Date(Number(tool.completed_at_ms)).toISOString());
  await expect(parentGroup.locator('.activity-failed')).toHaveText('1 项失败');
  await overview.detail.getByRole('button', { name: '子会话', exact: true }).click();
  const records = overview.dialog.getByRole('dialog', { name: '执行记录', exact: true });
  const runningRecord = records.locator('.main-node-record').filter({ hasText: titles.running });
  await expect(runningRecord).toContainText('投递 2 次');
  await runningRecord.getByText('投递和轮次', { exact: true }).click();
  await expect(runningRecord.getByText(`请求 ${fixture.first.requestId}`)).toBeVisible();
  await expect(runningRecord.getByText(`请求 ${fixture.repeat.requestId}`)).toBeVisible();
  await expect(runningRecord.getByText(`执行轮次 ${exactTurn}`, { exact: true })).toHaveCount(2);
  await records.getByRole('button', { name: '关闭执行记录', exact: true }).click();

  await reviewer.getByRole('button', { name: titles.approval, exact: true }).click();
  await expect(overview.detail.getByRole('heading', { name: titles.approval })).toBeVisible();
  await expect(reviewer).toHaveCSS('background-color', approvalBackground);
  await expect(reviewer).toHaveCSS('outline-style', 'solid');
  await expect(detailLocations).toHaveText('审批节点 · project');
  const allow = overview.detail.getByRole('button', { name: '允许本次', exact: true });
  await expect(allow).toBeVisible();
  expect(details.some((entry) => entry.endsWith(`/${fixture.reviewer.id}/sessions/${ids.modern}`))).toBe(true);
  expect(details.some((entry) => entry.endsWith(`/${fixture.runner.id}/sessions/${ids.modern}`))).toBe(false);
  await expectTableLayout('table-column-widths-with-detail');
  await captureMainNodeList(page, info, 'main-node-linked-detail-1340');
  await page.setViewportSize({ width: 1120, height: 820 });
  await expectOverviewRowLayout(parent);
  await expectOverviewRowLayout(runner);
  await expectOverviewWidth(page, 1120);
  await page.setViewportSize({ width: 1340, height: 820 });
  await parent.getByRole('button', { name: /^折叠/ }).click();
  await expect(runner).toHaveCount(0);
  await expectLinkedLocations(overview, false);
  await allow.click();
  await expect(fixture.approve).resolves.toMatchObject({ action: 'accept' });
  await fixture.runner.stop();
  await expect(overview.detail.getByRole('heading', { name: titles.approval })).toBeVisible();
  await expect(overview.filters.getByRole('button', { name: '待处理 0', exact: true })).toBeVisible();
  await expect(parent.getByRole('button', { name: /^展开/ })).toHaveAttribute('aria-expanded', 'false');
  await parent.getByRole('button', { name: /^展开/ }).click();
  const offline = parent.locator('..').locator('.linked-overview-child').filter({ hasText: '目标节点离线' });
  await expect(offline.locator('.linked-overview-location')).toHaveText(Array(3).fill('mac-mini 构建节点'));
  await expect(offline.locator('.linked-overview-title-row [aria-label="最近活动未知"]')).toHaveText(Array(3).fill('—'));
  await expect(offline.locator('.linked-overview-title-row time')).toHaveCount(0);
  await expect(parent.getByText('mac-mini 构建节点', { exact: true })).toHaveCount(1);
  const nodeStatus = overview.list.getByRole('button', { name: '工作空间同步状态', exact: true });
  await expect(nodeStatus).toHaveText('节点异常');
  await nodeStatus.click();
  const statusPanel = overview.list.getByRole('dialog', { name: '工作空间同步状态', exact: true });
  await expect(statusPanel.getByText('mac-mini 构建节点 · 目标节点离线')).toBeVisible();
  await expect(statusPanel.getByRole('button', { name: '重试 mac-mini 构建节点' })).toHaveCount(0);
  await statusPanel.getByRole('button', { name: '关闭工作空间同步状态' }).click();
  await parent.getByRole('button', { name: titles.parent, exact: true }).click();
  await expect(detailLocations).toHaveText(await parentLocations.allTextContents());
  await fixture.runner.start();
  await expect(runner).toBeVisible();
  await expect(parentLocations).toHaveCount(3);
  await expect(detailLocations).toHaveText(await parentLocations.allTextContents());
  await failed.getByRole('button', { name: titles.failedDelivery }).click();
  await expect(detailLocations).toHaveText('本机工作空间 · project');
  await overview.detail.getByRole('button', { name: '子会话' }).click();
  const failedDelivery = records.getByRole('listitem').filter({ hasText: fixture.failedRequest.requestId });
  await expect(failedDelivery).toContainText('投递失败');
  await records.getByRole('button', { name: '关闭执行记录', exact: true }).click();
  await overview.detail.getByRole('button', { name: '关闭会话详情', exact: true }).click();

  await overview.filters.getByRole('button', { name: /^已归档/ }).click();
  await expect(overview.list.locator('.linked-overview-parent')).toHaveCount(20);
  await expect(overview.row(titles.archived)).toHaveCount(0);
  await overview.list.getByRole('button', { name: '加载更多' }).click();
  await expect(overview.list.locator('.linked-overview-parent')).toHaveCount(40);
  await overview.search.fill('归档交付附件');
  const archived = overview.row(titles.archived);
  await expect(archived).toBeVisible();
  await expect(archived.getByRole('button', { name: /^折叠/ })).toHaveAttribute('aria-expanded', 'true');
  const archivedChild = overview.row(titles.archivedChild);
  await expect(archivedChild).toBeVisible();
  const archivedAt = Number(fixture.runner.data.state.prepare('SELECT updated_at_ms FROM threads WHERE id=?').get(ids.archived)?.updated_at_ms);
  const archivedActivity = archivedChild.locator('.linked-overview-title-row time');
  await expect(archivedActivity).toHaveAttribute('datetime', new Date(archivedAt).toISOString());
  await expect(archivedActivity).toHaveText(date(archivedAt));
  await expect(overview.filters.getByRole('button', { name: '已归档 1', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(overview.search).toBeFocused();
  await captureMainNodeList(page, info, 'main-node-linked-archive-search-1340');
  await archived.getByRole('button', { name: titles.archived, exact: true }).click();
  await expect(detailLocations).toHaveText('mac-mini 构建节点 · project');
});

test('Main Node overview sorts parents by user sends before pagination and preserves child order', async ({
  page, local, monitor, signedIn: _signedIn,
}) => {
  test.setTimeout(60000);
  local.data.state.prepare("UPDATE threads SET history_mode='paginated' WHERE id=?").run(ids.legacy);
  const { runner, revision } = await setupLinkedOverview({ page, local, monitor }, '/main-code');
  const overview = overviewUI(page);
  await overview.open();
  const parent = overview.row(titles.parent);
  const parentTitles = overview.list.locator('.linked-overview-parent .linked-overview-title');
  const children = parent.locator('..').locator('.linked-overview-child .linked-overview-title');
  await expect(parentTitles.first()).toHaveText(titles.parent);
  await overview.childFilters(titles.parent).getByRole('button', { name: '全部', exact: true }).click();
  await expect(overview.row(titles.otherProject)).toBeVisible();
  await expect(children).toHaveCount(4);
  const childOrder = await children.allTextContents();
  const other = overview.row(titles.noChildren);
  await other.getByRole('button', { name: titles.noChildren, exact: true }).click();
  await expect(overview.detail.getByRole('heading', { name: titles.noChildren })).toBeVisible();
  const message = '用户确认下一步，请继续核对发布结果。';
  await overview.detail.getByRole('textbox', { name: '发送给 Codex 的消息' }).fill(message);
  await overview.detail.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect.poll(() => local.control.sends).toBe(1);
  await expect(parentTitles.first()).toHaveText(titles.noChildren);
  const parentOrder = await parentTitles.allTextContents();
  const token = await page.evaluate(() => localStorage.getItem('codex-monitor.auth.v1') ?? sessionStorage.getItem('codex-monitor.auth.v1'));
  const response = await page.request.get('/api/main-node/' + revision + '/overview', {
    headers: { Authorization: 'Bearer ' + token },
  });
  expect(response.ok()).toBe(true);
  const base = await response.json() as MainNodeOverviewBase;
  expect(base.groups[0].parent.id).toBe(ids.legacy);

  const activityAt = Date.now();
  local.data.hist.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?,?)').run(
    ids.modern, exactTurn, 'sort-tool', 100, activityAt,
    JSON.stringify({ type: 'commandExecution', status: 'completed', command: 'fixture sort tool' }),
    activityAt, activityAt,
  );
  local.data.hist.prepare("UPDATE thread_turns SET status='inProgress',completed_at=NULL WHERE thread_id=?").run(ids.modern);
  local.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(activityAt, ids.modern);
  await expect(parent.locator('.linked-overview-title-row time')).toHaveAttribute('datetime', new Date(activityAt).toISOString());
  await expect(parentTitles).toHaveText(parentOrder);

  const childProgress = '执行节点已重新核对报告预览。';
  runner.data.append(childProgress);
  await expect(overview.row(titles.running)).toContainText(childProgress);
  await expect(parentTitles).toHaveText(parentOrder);
  await expect(children).toHaveText(childOrder);

  // Store the same notice shape as the managed queue uses for an automatic follow-up.
  const notice = JSON.stringify({
    type: 'codex_monitor.main_node_resume', version: 1, batchId: randomUUID(), requestId: randomUUID(),
    reason: 'all_terminal', requests: [],
  }) + '\n请读取本次批次。';
  await local.control.send('', ids.modern, notice);
  await expect(parent).toContainText('主轮次已结束，托管等待子会话');
  await expect(parentTitles).toHaveText(parentOrder);
  await expect(children).toHaveText(childOrder);
  await overview.filters.getByRole('button', { name: /^待处理/ }).click();
  await expect(parentTitles).toHaveText([titles.parent]);
  await overview.filters.getByRole('button', { name: /^进行中/ }).click();
  await expect(parentTitles).toHaveText([titles.parent]);
  await expect(children).toHaveText(childOrder);
});

test('Main Node overview distinguishes loading, empty data and an unsuccessful read', async ({
  page, local, signedIn: _signedIn,
}) => {
  await page.goto('/main-node');
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  // The disposable Client still has a readable index with an empty project.
  local.data.state.exec('DELETE FROM threads');
  const overview = overviewUI(page);
  const route = '**/api/main-node/*/overview';
  let called!: () => void;
  let release!: () => void;
  const requested = new Promise<void>((resolve) => { called = resolve; });
  const respond = new Promise<void>((resolve) => { release = resolve; });
  await page.route(route, async (r) => {
    called();
    await respond;
    await r.fulfill({ status: 503, json: { error: '暂时无法读取主会话。' } });
  });
  await overview.open();
  await requested;
  await expect(overview.list.getByRole('status')).toHaveText('正在读取主会话…');
  release();
  await expect(overview.list.getByRole('alert')).toContainText('暂时无法读取主会话。');
  await page.unroute(route);
  await overview.list.getByRole('button', { name: '重试' }).click();
  await expect(overview.list.getByRole('status')).toHaveText('此项目暂无主会话。');
});
