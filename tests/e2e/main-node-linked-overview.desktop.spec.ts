import { ids } from '../fixture.js';
import { captureMainNodeList } from './main-node-sessions-fixture.js';
import {
  approvalReason, exactTurn, expectOverviewWidth, overviewUI, progressText, setupLinkedOverview, titles,
} from './main-node-linked-overview-fixture.js';
import { expect, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('Main Node overview groups verified dispatches, opens real approvals and searches archived children beyond the source page', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  test.setTimeout(60000);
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
  await expect(parent).toContainText('2 个子会话');
  await expect(parent).toContainText('1 待处理');
  await expect(parent.getByText('进行中', { exact: true })).toBeVisible();
  await expect(parent.getByText('主轮次已结束，托管等待子会话', { exact: true })).toBeVisible();
  await expect(parent.locator('time')).toHaveAttribute('datetime', new Date(fixture.childTime).toISOString());
  await expect(reviewer.getByText('待审批', { exact: true })).toBeVisible();
  await expect(reviewer).toContainText(approvalReason);
  await expect(runner).toContainText(progressText);
  await expect(runner).toHaveCount(1);
  await expect(reviewer).toHaveCount(1);
  const parentTitle = await parent.getByRole('button', { name: titles.parent, exact: true }).boundingBox();
  const childTitle = await runner.getByRole('button', { name: titles.running, exact: true }).boundingBox();
  expect(childTitle!.x - parentTitle!.x).toBeGreaterThan(8);
  await expect(overview.row(titles.noChildren)).toContainText('无子会话');
  const pending = overview.row(titles.pendingDelivery);
  await expect(pending).toContainText('投递待确认');
  await expect(pending.getByText('已完成', { exact: true })).toHaveCount(0);
  const failed = overview.row(titles.failedDelivery).getByText('投递失败', { exact: true });
  await expect(failed).toBeVisible();
  await expect(overview.row(titles.syncing).getByText('执行关联同步中', { exact: true })).toBeVisible();
  await expect(overview.list.getByText('未关联节点', { exact: true })).toHaveCount(0);
  await expect(overview.detail).toHaveCount(0);
  expect(details).toEqual([]);
  expect(recordsRead).toEqual([]);
  await expectOverviewWidth(page, 1440);
  await captureMainNodeList(page, info, 'main-node-linked-overview-1440');

  await parent.getByRole('button', { name: titles.parent, exact: true }).click();
  await expect(overview.detail.getByRole('heading', { name: titles.parent })).toBeVisible();
  await expect(overview.list).toBeVisible();
  expect(details.every((entry) => entry.endsWith(`/${local.id}/sessions/${ids.modern}`))).toBe(true);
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
  const allow = overview.detail.getByRole('button', { name: '允许本次', exact: true });
  await expect(allow).toBeVisible();
  expect(details.some((entry) => entry.endsWith(`/${fixture.reviewer.id}/sessions/${ids.modern}`))).toBe(true);
  expect(details.some((entry) => entry.endsWith(`/${fixture.runner.id}/sessions/${ids.modern}`))).toBe(false);
  await expectOverviewWidth(page, 1440);
  await captureMainNodeList(page, info, 'main-node-linked-detail-1440');
  await parent.getByRole('button', { name: /^折叠/ }).click();
  await allow.click();
  await expect(fixture.approve).resolves.toMatchObject({ action: 'accept' });
  await fixture.runner.stop();
  await expect(overview.detail.getByRole('heading', { name: titles.approval })).toBeVisible();
  await expect(overview.filters.getByRole('button', { name: '待处理 0', exact: true })).toBeVisible();
  await expect(parent.getByRole('button', { name: /^展开/ })).toHaveAttribute('aria-expanded', 'false');
  await parent.getByRole('button', { name: /^展开/ }).click();
  const offline = overview.list.getByRole('row').filter({ hasText: '目标节点离线' }).filter({ hasText: 'mac-mini 构建节点' });
  await expect(offline).toBeVisible();
  await fixture.runner.start();
  await expect(runner).toBeVisible();
  await overview.row(titles.failedDelivery).getByRole('button', { name: titles.failedDelivery }).click();
  await overview.detail.getByRole('button', { name: '子会话' }).click();
  await expect(records.getByRole('list', { name: '投递状态' })).toContainText(fixture.failedRequest.requestId);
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
  await expect(overview.row(titles.archivedChild)).toBeVisible();
  await expect(overview.filters.getByRole('button', { name: '已归档 1', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(overview.search).toBeFocused();
  await captureMainNodeList(page, info, 'main-node-linked-archive-search-1440');
});

test('Main Node overview distinguishes loading, empty data and an unsuccessful read', async ({
  page, local, signedIn: _signedIn,
}) => {
  await page.goto('/main-node');
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  // The disposable Client still has a readable index with an empty project.
  local.data.state.exec('DELETE FROM threads');
  const overview = overviewUI(page);
  const route = '**/api/main-node/*/overview?*';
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
