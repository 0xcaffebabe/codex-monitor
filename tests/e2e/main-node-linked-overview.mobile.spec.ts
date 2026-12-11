import path from 'node:path';
import { ids } from '../fixture.js';
import { verifyLinkedChildControl } from './main-node-linked-control-fixture.js';
import { verifySlowLinkedDetail } from './main-node-linked-latency-fixture.js';
import { captureMainNodeList } from './main-node-sessions-fixture.js';
import {
  expectLinkedLocations, expectOverviewRowLayout, expectOverviewWidth, longGoalObjective, overviewUI, progressText, setupLinkedOverview, titles,
  readOverviewScroll, setupScrollableOverview, verifyOverviewDeliveryRecovery, verifyOverviewProgress, verifyProgressiveOverview,
} from './main-node-linked-overview-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('linked overview updates the parent row after a later delivery and keeps failed records on mobile', async ({
  page, local, monitor, signedIn: _signedIn,
}) => {
  test.setTimeout(55000);
  await verifyOverviewDeliveryRecovery({ page, local, monitor }, true);
});

test('recent session detail opens across a slow workspace on mobile', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  await verifySlowLinkedDetail({ page, local, monitor }, true, info);
});

test('linked overview child keeps sending across dispatches on mobile', async ({
  page, local, monitor, signedIn: _signedIn,
}) => {
  test.setTimeout(65000);
  await verifyLinkedChildControl({ page, local, monitor }, true);
});

test('mobile linked overview follows the bottom and restores the position after detail', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await setupScrollableOverview({ page, local, monitor }, '/main-code', 12);
  const { overview, parents, added, first } = fixture;
  const tail = overview.row(parents.at(-1)!.title);
  await overview.scroll.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(tail).toBeInViewport({ ratio: 0.98 });
  const before = await readOverviewScroll(overview.scroll);
  expect(before.top).toBeGreaterThan(100);
  expect(Math.abs(before.gap)).toBeLessThanOrEqual(1);
  fixture.addChild();
  await expect(overview.row(added.title)).toContainText('补充报告的最新进展。');
  const refreshed = await readOverviewScroll(overview.scroll);
  expect(refreshed.height).toBeGreaterThan(before.height);
  expect(Math.abs(refreshed.gap)).toBeLessThanOrEqual(1);
  await expect(tail).toBeInViewport({ ratio: 0.98 });
  await captureMainNodeList(page, info, 'mobile-bottom-after-refresh');

  await overview.scroll.evaluate((element) => { element.scrollTop -= 180; });
  const title = parents[7].title;
  const reading = overview.row(title).getByRole('button', { name: title, exact: true });
  await reading.scrollIntoViewIfNeeded();
  const position = await readOverviewScroll(overview.scroll);
  expect(position.top).toBeGreaterThan(0);
  expect(position.gap).toBeGreaterThan(100);
  await reading.tap();
  await expect(overview.detail.getByRole('heading', { name: title })).toBeVisible();
  await expect(overview.list).toBeHidden();
  fixture.complete();
  await expect(overview.scroll.getByText(first.title, { exact: true })).toHaveCount(0);
  await overview.detail.getByRole('button', { name: '返回任务全览' }).tap();
  await expect(overview.list).toBeVisible();
  await expect(reading).toBeFocused();
  const returned = await readOverviewScroll(overview.scroll);
  expect(returned.height).toBeLessThan(position.height);
  expect(returned.top).toBe(position.top);
  await captureMainNodeList(page, info, 'mobile-list-after-return');
});

async function expectDetailDock(
  overview: ReturnType<typeof overviewUI>, showChildren: boolean, safeArea: { top: number; bottom: number },
) {
  const dock = overview.dialog.getByRole('navigation', { name: '任务导航' });
  const buttons = dock.getByRole('button');
  const names = ['会话', '查看运行中的会话', ...(showChildren ? ['子会话'] : [])];
  await expect(buttons).toHaveCount(names.length);
  for (const [index, name] of names.entries()) await expect(buttons.nth(index)).toHaveAccessibleName(name);
  await expect(overview.detail.getByRole('textbox', { name: '发送给 Codex 的消息' })).toBeInViewport({ ratio: 1 });
  const bounds = await dock.evaluate((element) => {
    const detail = element.parentElement!;
    const timeline = detail.querySelector('.timeline-scroll')!.getBoundingClientRect();
    const composer = detail.querySelector('.message-composer')!.getBoundingClientRect();
    const topbar = detail.querySelector('.main-node-detail-topbar')!.getBoundingClientRect();
    const dock = element.getBoundingClientRect();
    const buttons = Array.from(element.querySelectorAll('button'), (button) => button.getBoundingClientRect());
    return {
      top: topbar.top,
      topbarHeight: topbar.height,
      bottom: innerHeight - dock.bottom,
      safePadding: dock.bottom - Math.max(...buttons.map(({ bottom }) => bottom)),
      timelineHeight: timeline.height,
      panesInOrder: timeline.bottom <= composer.top && composer.bottom <= dock.top,
      buttonsInOneRow: buttons.every((button) => button.top === buttons[0].top && button.height >= 44),
    };
  });
  expect(bounds).toMatchObject({
    top: safeArea.top, topbarHeight: 48, bottom: 0, safePadding: safeArea.bottom, panesInOrder: true, buttonsInOneRow: true,
  });
  expect(bounds.timelineHeight).toBeGreaterThan(0);
}

for (const width of [320, 390] as const) {
  test(`overview progress keeps three lines through refresh at ${width} CSS pixels`, async ({
    page, local, monitor, signedIn: _signedIn,
  }, info) => {
    test.setTimeout(50000);
    await verifyOverviewProgress({ page, local, monitor }, info, width);
  });

  test(`Main Node retains workspace rows and retries a timed-out refresh at ${width} CSS pixels`, async ({
    page, local, monitor, signedIn: _signedIn,
  }, info) => {
    test.setTimeout(60000);
    await verifyProgressiveOverview({ page, local, monitor }, info, width);
  });
}

for (const { width, height, route } of [
  { width: 390, height: 844, route: '/main-code' },
  { width: 320, height: 720, route: '/main-node' },
] as const) {
  test(`goal management scrolls inside the mobile linked overview at ${width} CSS pixels`, async ({
    page, local, signedIn: _signedIn,
  }, info) => {
    await page.setViewportSize({ width, height });
    await local.control.goal(ids.modern, 'set', longGoalObjective);
    await page.goto(route);
    await new MainNodeShortcutsPage(page).setMainProject(local.id);
    const overview = overviewUI(page);
    await overview.open();
    await overview.row(localTitle).getByRole('button', { name: localTitle, exact: true }).tap();
    const timeline = overview.detail.locator('.timeline-scroll');
    const edit = overview.detail.getByRole('button', { name: '修改目标', exact: true });
    await expect(edit).toBeInViewport({ ratio: 1 });
    const before = await timeline.evaluate((element) => [element.scrollTop, element.clientHeight]);

    await edit.tap();
    const manager = page.getByRole('dialog', { name: '目标管理', exact: true });
    const save = manager.getByRole('button', { name: '保存修改并执行', exact: true });
    const close = manager.getByRole('button', { name: '关闭目标管理', exact: true });
    await expect(manager).toBeInViewport({ ratio: 1 });
    await expect(close).toBeInViewport({ ratio: 1 });
    await expect(save).not.toBeInViewport();
    await captureMainNodeList(page, info, `goal-dialog-mobile-${width}x${height}`);

    const touch = await page.context().newCDPSession(page);
    const panel = (await manager.boundingBox())!;
    const start = { x: panel.x + 12, y: panel.y + panel.height * 0.86 };
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
    for (const distance of [0.18, 0.36, 0.54, 0.72]) {
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: start.x, y: start.y - panel.height * distance }],
      });
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await touch.detach();
    await expect(save).toBeInViewport({ ratio: 1 });
    await expect(manager.getByRole('textbox', { name: '目标内容' })).toBeInViewport({ ratio: 1 });
    expect(await manager.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await captureMainNodeList(page, info, `goal-dialog-mobile-editor-${width}x${height}`);

    await page.keyboard.press('Escape');
    await expect(manager).toBeHidden();
    await expect(edit).toBeFocused();
    expect(await timeline.evaluate((element) => [element.scrollTop, element.clientHeight])).toEqual(before);
    await edit.tap();
    await close.tap();
    await expect(manager).toBeHidden();
    await expect(edit).toBeFocused();
    await expect(overview.detail.getByRole('heading', { name: localTitle, exact: true })).toBeVisible();
  });

  test(`Main Node linked overview detail dock and return at ${width} CSS pixels`, async ({
    page, local, monitor, signedIn: _signedIn,
  }, info) => {
    test.setTimeout(50000);
    await page.setViewportSize({ width, height });
    const fixture = await setupLinkedOverview({ page, local, monitor }, route, 24);
    local.data.hist.prepare('INSERT INTO thread_turns VALUES(?, ?, 1, ?, ?, NULL)')
      .run(ids.legacy, 'alternate-parent', 'inProgress', Math.floor(Date.now() / 1000));
    const safeArea = width === 390 ? { top: 47, bottom: 34 } : { top: 0, bottom: 0 };
    if (safeArea.bottom) {
      const browser = await page.context().newCDPSession(page);
      await browser.send('Emulation.setSafeAreaInsetsOverride', { insets: safeArea });
      await browser.detach();
    }
    const overview = overviewUI(page);
    await overview.open();
    const overviewUrl = page.url();
    const parent = overview.row(titles.parent);
    const approval = overview.row(titles.approval);
    await expect(parent.getByText('进行中', { exact: true })).toBeVisible();
    await expect(approval.getByText('待审批', { exact: true })).toBeVisible();
    await expect(overview.row(titles.running)).toBeVisible();
    await expect(overview.row(titles.archivedChild)).toHaveCount(0);
    await overview.childFilters(titles.parent).getByRole('button', { name: '全部', exact: true }).tap();
    await expectLinkedLocations(overview, true);
    await expectOverviewRowLayout(parent, true);
    await expectOverviewRowLayout(approval, true);
    await expectOverviewWidth(page, width);
    await captureMainNodeList(page, info, `main-node-linked-overview-${width}`);

    const searchText = 'DSS 人员显示';
    const runningFilter = overview.filters.getByRole('button', { name: /^进行中/ });
    await runningFilter.tap();
    await overview.search.fill(searchText);
    const parentTitle = parent.getByRole('button', { name: titles.parent, exact: true });
    await expect(parentTitle).toBeVisible();
    await expect(overview.row(titles.noChildren)).toHaveCount(0);
    const toggleParent = parent.getByRole('button', { name: /^(展开|折叠)/ });
    await toggleParent.tap();
    await expect(toggleParent).toHaveAttribute('aria-expanded', 'false');
    const parentLocations = parent.locator('.linked-overview-location');
    const expectedLocations = await parentLocations.allTextContents();
    await parentTitle.tap();
    const dock = overview.dialog.getByRole('navigation', { name: '任务导航' });
    const sessions = dock.getByRole('button', { name: '会话', exact: true });
    const showRunning = dock.getByRole('button', { name: '查看运行中的会话' });
    const showChildren = dock.getByRole('button', { name: '子会话', exact: true });
    const back = overview.detail.getByRole('button', { name: '返回任务全览' });
    const editor = overview.detail.getByRole('textbox', { name: '发送给 Codex 的消息' });
    const detailLocations = overview.detail.locator('.detail-heading-meta .detail-summary-project');
    await expect(overview.detail.getByRole('heading', { name: titles.parent })).toBeVisible();
    await expect(detailLocations).toHaveText(expectedLocations);
    await expect(overview.detail.getByRole('button', { name: '子会话', exact: true })).toHaveCount(0);
    await expect(showChildren).toHaveAccessibleDescription('4 条执行记录');
    await expect(showRunning).toHaveAccessibleDescription('2 个运行中的会话');
    await expectDetailDock(overview, true, safeArea);
    await expectOverviewWidth(page, width);
    await captureMainNodeList(page, info, `main-node-linked-parent-dock-${width}`);
    await editor.fill('全览主会话草稿');

    await showChildren.tap();
    const records = overview.dialog.getByRole('dialog', { name: '执行记录', exact: true });
    const runner = records.getByRole('button', { name: titles.running, exact: true });
    const closeRecords = records.getByRole('button', { name: '关闭执行记录' });
    await expect(runner).toBeVisible();
    await closeRecords.tap();
    await expect(showChildren).toBeFocused();
    await showChildren.tap();
    await runner.tap();
    await expect(records).toBeHidden();
    await expect(overview.detail.getByRole('heading', { name: titles.running })).toBeVisible();
    await expect(detailLocations).toHaveText('mac-mini 构建节点 · project');
    await expect(overview.detail.getByText(progressText, { exact: true })).toBeVisible();
    await expect(editor).toHaveValue('');
    await expectDetailDock(overview, false, safeArea);
    await captureMainNodeList(page, info, `main-node-linked-child-dock-${width}`);

    await showRunning.tap();
    const running = overview.dialog.getByRole('dialog', { name: '运行中的会话', exact: true });
    const runningParent = running.getByRole('button', { name: new RegExp(titles.parent) });
    const otherParent = running.getByRole('button', { name: new RegExp(titles.noChildren) });
    await expect(running.locator('.running-sessions-list').getByRole('button')).toHaveCount(2);
    await expect(runningParent).not.toHaveAttribute('aria-current', 'page');
    await running.getByRole('button', { name: '关闭运行中列表' }).tap();
    await expect(showRunning).toBeFocused();
    await showRunning.tap();
    await otherParent.tap();
    await expect(running).toBeHidden();
    await expect(overview.detail.getByRole('heading', { name: titles.noChildren })).toBeVisible();
    await expect(detailLocations).toHaveText('project');
    await expect(editor).toHaveValue('');
    await expect(showChildren).toHaveAccessibleDescription('0 条执行记录');
    await showChildren.tap();
    await expect(records.getByText('此主会话暂无已确认的执行记录。')).toBeVisible();
    await expect(runner).toHaveCount(0);
    await closeRecords.tap();
    await showRunning.tap();
    await expect(otherParent).toHaveAttribute('aria-current', 'page');
    await runningParent.tap();
    await expect(overview.detail.getByRole('heading', { name: titles.parent })).toBeVisible();
    await expect(detailLocations).toHaveText(expectedLocations);
    await expect(showChildren).toHaveAccessibleDescription('4 条执行记录');
    await expect(editor).toHaveValue('全览主会话草稿');
    await back.tap();
    await expect(parentTitle).toBeFocused();
    await expect(overview.search).toHaveValue(searchText);
    await expect(runningFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(toggleParent).toHaveAttribute('aria-expanded', 'false');
    await toggleParent.tap();
    await expect(overview.childFilters(titles.parent).getByRole('button', { name: '全部', exact: true }))
      .toHaveAttribute('aria-pressed', 'true');
    await expect(page).toHaveURL(overviewUrl);
    await overview.search.clear();
    await overview.filters.getByRole('button', { name: /^全部/ }).tap();

    await approval.getByRole('button', { name: titles.approval, exact: true }).tap();
    await expect(back).toBeInViewport();
    await expect(overview.list).toBeHidden();
    await expect(overview.detail.getByRole('heading', { name: titles.approval })).toBeVisible();
    await expect(overview.detail.getByRole('button', { name: '允许本次' })).toBeVisible();
    await expectOverviewWidth(page, width);
    await captureMainNodeList(page, info, `main-node-linked-detail-${width}`);
    await sessions.tap();
    await expect(overview.list).toBeVisible();
    await expect(approval.getByRole('button', { name: titles.approval })).toBeFocused();
    await parent.getByRole('button', { name: /^折叠/ }).tap();
    await expect(approval).toHaveCount(0);
    await expectLinkedLocations(overview, false);
    await overview.filters.getByRole('button', { name: /^已归档/ }).tap();
    await overview.search.fill('历史验收');
    const history = overview.row('历史验收 012').getByRole('button');
    await history.scrollIntoViewIfNeeded();
    const position = await overview.scroll.evaluate((list) => list.scrollTop);
    expect(position).toBeGreaterThan(0);
    await history.tap();
    await expect(overview.detail.getByRole('heading', { name: '历史验收 012' })).toBeVisible();
    await sessions.tap();
    await expect(overview.detail).toHaveCount(0);
    await expect(overview.search).toHaveValue('历史验收');
    await expect(overview.filters.getByRole('button', { name: '已归档 24', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => overview.scroll.evaluate((list) => list.scrollTop)).toBe(position);
    await expect(history).toBeFocused();
    await history.tap();
    await page.goBack();
    await expect(history).toBeFocused();
    await overview.search.fill('归档交付附件');
    const archived = overview.row(titles.archived);
    await expect(archived).toBeVisible();
    await expect(archived.getByRole('button', { name: /^折叠/ })).toHaveAttribute('aria-expanded', 'true');
    await expect(overview.row(titles.archivedChild)).toBeVisible();
    await expectOverviewWidth(page, width);
    await captureMainNodeList(page, info, `main-node-linked-archive-search-${width}`);
    await overview.search.clear();
    await overview.filters.getByRole('button', { name: /^全部/ }).tap();
    await expect(parent.getByRole('button', { name: /^展开/ })).toHaveAttribute('aria-expanded', 'false');
    await expect(approval).toHaveCount(0);

    const longProject = 'GlobalDeliveryReportPreviewAttachmentVerificationAndReleaseAcceptanceForAllWorkspaces';
    fixture.runner.data.state.prepare('UPDATE threads SET cwd=? WHERE id=?')
      .run(path.join(fixture.runner.data.root, longProject), ids.legacy);
    await expect(parentLocations.last()).toHaveText(`mac-mini 构建节点 · ${longProject}`);
    const updatedLocations = await parentLocations.allTextContents();
    await parentTitle.tap();
    await expect(detailLocations).toHaveText(updatedLocations);
    const longLocation = detailLocations.last();
    await expect(longLocation).toBeInViewport({ ratio: 1 });
    const lines = await longLocation.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getClientRects().length;
    });
    expect(lines).toBeGreaterThan(1);
    await expectOverviewWidth(page, width);
    await expectDetailDock(overview, true, safeArea);
    await captureMainNodeList(page, info, `main-node-linked-long-locations-${width}x${height}`);
  });
}
