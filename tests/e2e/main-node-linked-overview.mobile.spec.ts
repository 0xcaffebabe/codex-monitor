import { captureMainNodeList } from './main-node-sessions-fixture.js';
import {
  expectLinkedLocations, expectOverviewRowLayout, expectOverviewWidth, overviewUI, setupLinkedOverview, titles,
  verifyProgressiveOverview,
} from './main-node-linked-overview-fixture.js';
import { expect, test } from './monitor.js';

for (const width of [320, 390] as const) {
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
  test(`Main Node linked overview and detail return at ${width} CSS pixels`, async ({
    page, local, monitor, signedIn: _signedIn,
  }, info) => {
    test.setTimeout(50000);
    await page.setViewportSize({ width, height });
    await setupLinkedOverview({ page, local, monitor }, route, 24);
    const overview = overviewUI(page);
    await overview.open();
    const parent = overview.row(titles.parent);
    const approval = overview.row(titles.approval);
    await expect(parent.getByText('进行中', { exact: true })).toBeVisible();
    await expect(approval.getByText('待审批', { exact: true })).toBeVisible();
    await expect(overview.row(titles.running)).toBeVisible();
    await expect(overview.row(titles.archivedChild)).toHaveCount(0);
    await overview.childFilters(titles.parent).getByRole('button', { name: '全部', exact: true }).tap();
    await expectLinkedLocations(overview, true);
    await expectOverviewRowLayout(parent);
    await expectOverviewRowLayout(approval);
    await expectOverviewWidth(page, width);
    await captureMainNodeList(page, info, `main-node-linked-overview-${width}`);

    await approval.getByRole('button', { name: titles.approval, exact: true }).tap();
    const back = overview.detail.getByRole('button', { name: '返回任务全览' });
    await expect(back).toBeInViewport();
    await expect(overview.list).toBeHidden();
    await expect(overview.detail.getByRole('heading', { name: titles.approval })).toBeVisible();
    await expect(overview.detail.getByRole('button', { name: '允许本次' })).toBeVisible();
    await expectOverviewWidth(page, width);
    await captureMainNodeList(page, info, `main-node-linked-detail-${width}`);
    await back.tap();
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
    await page.goBack();
    await expect(overview.detail).toHaveCount(0);
    await expect(overview.search).toHaveValue('历史验收');
    await expect(overview.filters.getByRole('button', { name: '已归档 24', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => overview.scroll.evaluate((list) => list.scrollTop)).toBe(position);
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
  });
}
