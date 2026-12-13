import { sub2ApiAdminKey, sub2ApiFixture, sub2ApiGate } from '../sub2api-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('Main Code keeps the redesigned overview and split headers reachable with cached Sub2API usage', async ({
  signedIn: { browserPage: page, usage },
  local,
  monitor,
}, info) => {
  test.setTimeout(60000);
  const workspaceName = 'mac-mini 前端构建与跨节点回归';
  const projectName = 'WorkBuddy 企业版前端与管理后台及跨工作空间交付验收'.repeat(2);
  monitor.service.gateway.store.rename(local.id, workspaceName);
  const projects = await local.control.projects();
  local.control.projects = async () => projects.map((entry) => ({ ...entry, name: projectName }));
  const upstream = await sub2ApiFixture();
  const first = sub2ApiGate();
  upstream.behavior.holdAccounts = first.promise;
  try {
    await page.goto('/main-code');
    const desk = new MainNodeShortcutsPage(page);
    await desk.setMainProject(local.id);
    await page.getByRole('button', { name: '全览', exact: true }).click();
    const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
    const summary = overview.getByRole('button', { name: 'Sub2API 用量', exact: true });
    const toDark = overview.getByRole('button', { name: '切换深色模式', exact: true });
    const toLight = overview.getByRole('button', { name: '切换浅色模式', exact: true });
    const more = overview.getByRole('button', { name: '任务台操作', exact: true });
    const menu = overview.getByRole('dialog', { name: '任务台操作', exact: true });
    const create = overview.getByRole('button', { name: '新建会话', exact: true });
    const exit = overview.getByRole('button', { name: '退出全览', exact: true });
    const topbar = overview.locator('.main-node-overview-header');
    const scope = topbar.getByRole('group', { name: 'Main Node 工作空间和项目', exact: true });
    const theme = page.locator('html');
    await expect(toDark).toBeVisible();
    await expect(summary).toHaveCount(0);
    await more.click();
    await menu.getByRole('button', { name: '系统设置', exact: true }).click();
    await usage.settings.getByRole('tab', { name: 'Sub2API', exact: true }).click();
    await usage.relayName.fill('测试端点');
    await usage.relayAddress.fill(upstream.baseUrl);
    await usage.relayAdminKey.fill(sub2ApiAdminKey);
    await usage.settings.getByRole('button', { name: '保存 Sub2API 配置', exact: true }).click();
    await expect(usage.relayAdminKey).toHaveValue('');
    await usage.closeSettings();

    await expect(summary).toContainText('待采集');
    await summary.click();
    const popup = overview.getByRole('dialog', { name: 'Sub2API 用量', exact: true });
    await expect(popup.getByRole('status')).toHaveText('等待首次采集…');
    await expect.poll(() => upstream.calls.length).toBe(1);
    upstream.behavior.holdAccounts = undefined;
    first.resolve();
    await expect(summary).toContainText('最高');
    await expect(summary).toContainText('5 小时 18.5%');
    await expect(summary).toContainText('7 天 54%');
    const accountRows = popup.getByRole('table', { name: '各订阅账号用量' }).getByRole('row');
    await expect(accountRows.filter({ hasText: 'Codex Plus' })).toContainText('18.5%');
    await expect(accountRows.filter({ hasText: 'Claude OAuth' })).toContainText('54%');
    const collectedAt = await popup.locator('time').getAttribute('datetime');
    expect(Date.parse(collectedAt!)).toBeGreaterThan(0);
    const [triggerBox, moreBox, popupBox] = await Promise.all([
      summary.boundingBox(),
      more.boundingBox(),
      popup.boundingBox(),
    ]);
    const gap = moreBox!.x - (triggerBox!.x + triggerBox!.width);
    expect(gap).toBeGreaterThanOrEqual(4);
    expect(popupBox!.y).toBeGreaterThan(triggerBox!.y + triggerBox!.height);
    await info.attach('desktop geometry', {
      body: JSON.stringify({ triggerBox, moreBox, popupBox, gap }, null, 2),
      contentType: 'application/json',
    });
    await desk.screenshot(info, 'main-code-sub2api-1440-panel');
    await page.keyboard.press('Escape');
    await expect(popup).toBeHidden();
    await expect(summary).toBeFocused();
    const heading = overview.getByRole('heading', { name: '任务全览', exact: true });
    const [headingBox, toggleBox] = await Promise.all([heading.boundingBox(), toDark.boundingBox()]);
    expect(toggleBox!.x).toBeGreaterThan(headingBox!.x + headingBox!.width);
    expect(toggleBox!.x + toggleBox!.width).toBeLessThan(triggerBox!.x);
    await toDark.press('Enter');
    await expect(theme).toHaveAttribute('data-theme', 'dark');
    await expect(toLight).toBeFocused();
    await page.reload();
    await expect(toLight).toBeVisible();
    await expect(theme).toHaveAttribute('data-theme', 'dark');
    await expect(summary).toContainText('7 天 54%');

    await overview.getByRole('button', { name: localTitle, exact: true }).click();
    await expect(overview.getByRole('heading', { name: localTitle, exact: true })).toBeVisible();
    await desk.screenshot(info, 'main-code-sub2api-1440');
    const cachedCalls = upstream.calls.length;
    await more.click();
    await menu.getByRole('button', { name: '用量统计', exact: true }).click();
    const dialog = desk.dialog('usage');
    await dialog.getByRole('button', { name: 'Sub2API', exact: true }).click();
    const plus = usage.subscriptionAccount('Codex Plus');
    await expect(plus).toContainText('1250.50 点');
    await expect(usage.sub2api.locator('time').first()).toHaveAttribute('datetime', collectedAt!);
    await usage.selectSubscriptionType('setup-token');
    await expect(usage.subscriptionAccount('Claude subscription')).toContainText('未知');
    await usage.selectSubscriptionType('oauth');
    await expect(plus).toContainText('18.5%');
    expect(upstream.calls.length).toBe(cachedCalls);
    await desk.screenshot(info, 'main-code-sub2api-1440-usage');

    upstream.behavior.failBatch = true;
    await usage.refreshSub2Api();
    await expect(usage.sub2api.getByText(/暂时无法采集，显示上次成功的数据/)).toBeVisible();
    await expect(plus).toContainText('1250.50 点');
    await desk.closeButton('usage').click();
    await expect(summary).toHaveAccessibleDescription(/采集异常/);
    await summary.click();
    await expect(popup.getByRole('status')).toContainText('HTTP 503');
    await expect(popup.locator('time')).toHaveAttribute('datetime', collectedAt!);
    await popup.getByRole('button', { name: '关闭Sub2API 用量' }).click();
    const split = overview.getByRole('button', { name: '分屏', exact: true });
    const back = overview.getByRole('button', { name: '返回全览列表', exact: true });
    for (const width of [1440, 1120, 761]) {
      await page.setViewportSize({ width, height: 820 });
      await expect(scope.getByText(workspaceName, { exact: true })).toBeVisible();
      await expect(scope.getByText(projectName, { exact: true })).toBeVisible();
      await expect(scope.getByText('在线', { exact: true })).toBeVisible();
      await expect(create).toBeInViewport({ ratio: 1 });
      await desk.screenshot(info, `main-code-overview-${width}-dark`);
      await split.click();
      const controls = [
        back, create, overview.getByRole('button', { name: '主会话列表', exact: true }),
        overview.getByRole('button', { name: '切换到主会话', exact: true }), toLight, summary, more, exit,
      ];
      for (const control of controls) await expect(control).toBeInViewport({ ratio: 1 });
      const boxes = await Promise.all(controls.map(async (control) => (await control.boundingBox())!));
      for (const [index, box] of boxes.entries()) {
        expect(box.height).toBe(36);
        expect(Math.abs(box.y - boxes[0].y)).toBeLessThanOrEqual(1);
        if (index) expect(box.x).toBeGreaterThanOrEqual(boxes[index - 1].x + boxes[index - 1].width);
      }
      expect((await topbar.boundingBox())!.height).toBeLessThanOrEqual(56);
      expect(await overview.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await desk.screenshot(info, `main-code-split-${width}-dark`);
      await create.click();
      const composer = page.getByRole('dialog', { name: '新建会话', exact: true });
      await expect(composer).toBeVisible();
      await expect(composer.getByRole('tab', { selected: true })).toContainText(workspaceName);
      await composer.getByRole('button', { name: '关闭新建会话', exact: true }).click();
      await expect(create).toBeFocused();
      await summary.click();
      await expect(popup.getByRole('table', { name: '各订阅账号用量' })).toBeVisible();
      await popup.getByRole('button', { name: '关闭Sub2API 用量' }).click();
      await back.click();
      await expect(split).toBeVisible();
    }
    await toLight.click();
    await expect(theme).toHaveAttribute('data-theme', 'light');
    await page.reload();
    await expect(toDark).toBeVisible();
    await expect(theme).toHaveAttribute('data-theme', 'light');
    await page.setViewportSize({ width: 1120, height: 820 });
    await desk.screenshot(info, 'main-code-overview-1120-light');
    await exit.click();
    await expect(overview).toBeHidden();
  } finally {
    first.resolve();
    await upstream.close();
  }
});

test('Sub2API remembers the selected account by ID and restores window maxima', async ({
  signedIn: { browserPage: page, usage },
  local,
}, info) => {
  const upstream = await sub2ApiFixture();
  upstream.behavior.resets.set(41, { fiveHour: '2026-11-20T12:35:00Z', sevenDay: '2026-11-26T21:00:00Z' });
  upstream.behavior.resets.set(46, { fiveHour: '2026-11-20T07:00:00Z', sevenDay: '2026-11-22T11:00:00Z' });
  upstream.behavior.resets.set(43, { sevenDay: 'invalid' });
  try {
    await page.clock.setFixedTime(new Date('2026-11-20T08:00:00Z'));
    await usage.open();
    await usage.configureSub2Api(upstream.baseUrl, sub2ApiAdminKey);
    await expect(usage.relayAdminKey).toHaveValue('');
    await usage.closeSettings();
    await expect(usage.subscriptionAccount('Codex Plus')).toContainText('18.5%');
    const desk = new MainNodeShortcutsPage(page);
    await page.goto('/main-node');
    await desk.setMainProject(local.id);
    await page.getByRole('button', { name: '全览', exact: true }).click();
    const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
    const summary = overview.getByRole('button', { name: 'Sub2API 用量', exact: true });
    const popup = overview.getByRole('dialog', { name: 'Sub2API 用量', exact: true });
    const highest = popup.getByRole('radio', { name: '最高' });
    const countdowns = summary.locator('.sub2api-reset');
    const plus = popup.getByRole('radio', { name: /#41/ });
    const preference = () => page.evaluate(() => Object.keys(localStorage)
      .filter((key) => key.startsWith('codex-monitor.sub2api.summary-account.'))
      .map((key) => localStorage.getItem(key)));
    const calls = upstream.calls.length;
    await summary.click();
    await expect(highest).toBeChecked();
    await expect(countdowns).toHaveText(['4h 35m', '2d 3h']);
    await expect(popup.getByRole('row').filter({ hasText: '最高' }).locator('.sub2api-reset')).toHaveText(['4h 35m', '2d 3h']);
    await popup.getByText('Codex Plus', { exact: true }).click();
    await expect(plus).toBeChecked();
    await expect(countdowns).toHaveText(['4h 35m', '6d 13h']);
    await expect(summary).toContainText('Codex Plus');
    await expect(summary).toContainText('5 小时 18.5%');
    await expect(summary).toContainText('7 天 0%');
    await expect(popup.getByRole('radio')).toHaveCount(5);
    expect(await preference()).toEqual([expect.stringMatching(/^[0-9a-f-]+:41$/)]);
    await desk.screenshot(info, 'sub2api-selected');
    await page.reload();
    await expect(summary).toContainText('Codex Plus');
    await expect(countdowns).toHaveText(['4h 35m', '6d 13h']);
    await summary.click();
    await expect(plus).toBeChecked();
    await desk.screenshot(info, 'sub2api-restored');
    await plus.press('ArrowDown');
    await expect(summary).toContainText('Codex backup');
    await expect(countdowns).toHaveText(['–', '–']);
    await expect(summary).toContainText('5 小时 –');
    await expect(summary).toContainText('7 天 –');
    await popup.getByRole('radio', { name: /Claude subscription/ }).check();
    await expect(countdowns).toHaveText(['–', '–']);
    await expect(summary).toContainText('5 小时 –');
    await expect(summary).toContainText('7 天 0%');
    await popup.getByRole('row').filter({ hasText: 'Claude OAuth' }).getByText('54%').click();
    await expect(summary).toContainText('5 小时 0%');
    await expect(countdowns).toHaveText(['现在', '2d 3h']);
    await expect(summary).toContainText('7 天 54%');
    await highest.check();
    await expect(countdowns).toHaveText(['4h 35m', '2d 3h']);
    await expect(summary).toContainText('最高');
    expect(await preference()).toEqual([]);
    await expect(summary).toContainText('5 小时 18.5%');
    await page.reload();
    await expect(summary).toContainText('最高');
    await expect(summary).toContainText('7 天 54%');
    await summary.click();
    await expect(highest).toBeChecked();
    await desk.screenshot(info, 'sub2api-default');
    expect(upstream.calls.length).toBe(calls);
    await plus.check();
    await page.keyboard.press('Escape');

    const refresh = async () => {
      await overview.getByRole('button', { name: '任务台操作' }).click();
      await overview.getByRole('button', { name: '用量统计', exact: true }).click();
      await desk.dialog('usage').getByRole('button', { name: 'Sub2API', exact: true }).click();
      const done = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sub2api/refresh');
      await usage.refreshSub2Api();
      await done;
      await desk.closeButton('usage').click();
    };
    upstream.behavior.accountName = '给开发用的订阅账号'.repeat(4);
    upstream.behavior.fiveHour = 12;
    await refresh();
    await expect(summary).toContainText(upstream.behavior.accountName);
    await expect(summary).toContainText('5 小时 12%');
    await page.setViewportSize({ width: 761, height: 820 });
    await overview.getByRole('button', { name: '分屏', exact: true }).click();
    await expect(summary).toBeInViewport({ ratio: 1 });
    await summary.click();
    await expect(plus).toBeChecked();
    await expect(countdowns).toHaveText(['4h 35m', '6d 13h']);
    expect(await overview.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await desk.screenshot(info, 'sub2api-split-761');
    await page.keyboard.press('Escape');
    await overview.getByRole('button', { name: '返回全览列表' }).click();
    upstream.behavior.failBatch = true;
    await refresh();
    await expect(summary).toHaveAccessibleDescription(/#41.*采集异常/);
    await expect(summary).toContainText('7 天 0%');
    upstream.behavior.failBatch = false;
    upstream.behavior.omitAccount = true;
    await refresh();
    await expect(summary).toContainText('最高');
    await expect(summary).toContainText('7 天 54%');
    await summary.click();
    await expect(plus).toHaveCount(0);
    await expect(highest).toBeChecked();
    expect(await preference()).toEqual([]);
    await page.keyboard.press('Escape');
    upstream.behavior.omitAccount = false;
    await refresh();
    await expect(summary).toContainText('5 小时 12%');
    await expect(summary).toContainText('最高');

    await summary.click();
    await plus.check();
    await page.keyboard.press('Escape');
    const otherTab = await page.context().newPage();
    await otherTab.goto('/main-node');
    const otherSummary = otherTab.getByRole('button', { name: 'Sub2API 用量', exact: true });
    await expect(otherSummary).toContainText(upstream.behavior.accountName);
    await otherSummary.click();
    await otherTab.getByRole('radio', { name: /Claude OAuth/ }).check();
    await otherTab.close();
    expect(await preference()).toEqual([expect.stringMatching(/^[0-9a-f-]+:46$/)]);
    upstream.behavior.omitAccount = true;
    await refresh();
    await expect(summary).toContainText('7 天 54%');
    await page.reload();
    await expect(summary).toContainText('Claude OAuth');
  } finally {
    await upstream.close();
  }
});

test('Sub2API reset countdown advances locally through a tie and expiry without a new request', async ({
  signedIn: { browserPage: page, usage }, local,
}, info) => {
  const upstream = await sub2ApiFixture();
  upstream.behavior.fiveHour = 0;
  upstream.behavior.resets.set(41, { fiveHour: '2026-11-20T08:01:04Z' });
  upstream.behavior.resets.set(46, { fiveHour: '2026-11-20T08:00:04Z', sevenDay: '2026-11-20T08:01:04Z' });
  try {
    await usage.open();
    await usage.configureSub2Api(upstream.baseUrl, sub2ApiAdminKey);
    await expect(usage.relayAdminKey).toHaveValue('');
    await usage.closeSettings();
    await expect(usage.subscriptionAccount('Codex Plus')).toContainText('0%');
    const desk = new MainNodeShortcutsPage(page);
    await page.clock.install({ time: new Date('2026-11-20T07:59:00Z') });
    await page.goto('/main-node');
    await desk.setMainProject(local.id);
    await page.getByRole('button', { name: '全览', exact: true }).click();
    const summary = page.getByRole('button', { name: 'Sub2API 用量', exact: true });
    const popup = page.getByRole('dialog', { name: 'Sub2API 用量', exact: true });
    const resets = summary.locator('.sub2api-reset');
    const row = popup.getByRole('row').filter({ hasText: 'Claude OAuth' });
    await expect(summary).toContainText('最高');
    await page.clock.pauseAt(new Date('2026-11-20T08:00:00Z'));
    const reread = page.waitForResponse((response) => response.url().endsWith('/api/sub2api/summary'));
    await summary.click();
    await reread;
    await expect(resets).toHaveText(['1m', '2m']);
    await expect(row.locator('.sub2api-reset')).toHaveText(['1m', '2m']);
    await desk.screenshot(info, 'sub2api-before-expiry');
    const calls = upstream.calls.length;
    const requests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/sub2api/')) requests.push(request.url());
    });
    await page.clock.runFor(4001);
    await expect(resets).toHaveText(['现在', '1m']);
    await expect(row.locator('.sub2api-reset')).toHaveText(['现在', '1m']);
    await desk.screenshot(info, 'sub2api-after-expiry');
    expect(requests).toEqual([]);
    expect(upstream.calls.length).toBe(calls);
  } finally {
    await upstream.close();
  }
});

test('the overview usage dialog reuses Sub2API configuration and reports', async ({
  signedIn: { browserPage: page },
}) => {
  const upstream = await sub2ApiFixture();
  try {
    await page.goto('/overview?workspace=local&view=all');
    const overviewUrl = page.url();
    const overview = page.getByRole('dialog', { name: '任务全览' });
    await overview.getByRole('button', { name: '更多全览操作' }).click();
    await overview.getByRole('button', { name: '用量统计', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '用量统计', exact: true });
    const relay = dialog.getByRole('region', { name: 'Sub2API 用量', exact: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await dialog.getByRole('button', { name: 'Sub2API', exact: true }).click();
    await expect(relay.getByRole('heading', { name: 'Sub2API 用量' })).toBeInViewport();
    await relay.getByRole('button', { name: '配置 Sub2API', exact: true }).click();
    await relay.getByLabel('端点名称', { exact: true }).fill('测试端点');
    await relay.getByLabel('Sub2API 站点地址').fill(upstream.baseUrl);
    await relay.getByLabel('管理员 Key', { exact: true }).fill(sub2ApiAdminKey);
    await relay.getByRole('button', { name: '保存 Sub2API 配置' }).click();

    const subscription = relay.getByRole('row').filter({ hasText: 'Codex Plus' });
    await expect(subscription.getByText('1250.50 点')).toBeVisible();
    await relay.getByRole('button', { name: 'API Key', exact: true }).click();
    await expect(relay.getByRole('row').filter({ hasText: 'CI runner' })).toContainText('1K');
    await relay.getByRole('button', { name: '调用记录', exact: true }).click();
    const filters = relay.getByRole('form', { name: '筛选 Sub2API 调用记录' });
    await filters.getByLabel('开始日期').fill('2026-11-20');
    await filters.getByLabel('结束日期').fill('2026-11-20');
    await filters.getByRole('button', { name: '查询记录', exact: true }).click();
    await expect(relay.getByRole('table', { name: 'Sub2API 调用记录' })).toContainText('CI runner');
    await expect(dialog.getByLabel('统计工作空间')).toBeInViewport();
    await expect(page).toHaveURL(overviewUrl);
  } finally {
    await upstream.close();
  }
});

test('configure Sub2API and query subscription accounts and API keys', async ({
  signedIn: { usage },
  page,
}) => {
  const upstream = await sub2ApiFixture();
  try {
    await usage.open();
    await usage.configureSub2Api(`${upstream.baseUrl}/v1`, sub2ApiAdminKey);
    await expect(usage.relayAdminKey).toHaveValue('');
    await expect(usage.relayAddress).toHaveValue(upstream.baseUrl);
    await usage.closeSettings();

    const plus = usage.subscriptionAccount('Codex Plus');
    const backup = usage.subscriptionAccount('Codex backup');
    const claudeOAuth = usage.subscriptionAccount('Claude OAuth');
    const plusBalance = plus.getByRole('status', { name: '点数余额' });
    const backupBalance = backup.getByRole('status', { name: '点数余额' });
    const plusResets = plus.getByRole('status', { name: '重置卡' });
    const claudeResets = claudeOAuth.getByRole('status', { name: '重置卡' });
    await expect(plus).toContainText('18.5%');
    await expect(plus.getByTitle('9,354,344 Token')).toHaveText('178 次 · 9.35M Token');
    await expect(plus.getByTitle('2,530,953,480 Token')).toHaveText('19,548 次 · 2.53B Token');
    await expect(backup).toContainText('额度暂不可用');
    await expect(plusBalance).toHaveText('1250.50 点');
    await expect(backupBalance).toHaveText('0 点');
    await expect(plusResets).toHaveText('重置卡可用 2 次');
    await expect(backup.getByRole('status', { name: '重置卡' })).toHaveText('重置卡可用 0 次');
    await expect(claudeResets).toHaveText('重置卡剩余 3 次 · 当前可用 1 次');
    await expect(backup.locator('summary')).toHaveCount(0);

    const plusExpirationList = plus.getByRole('list', { name: '重置卡过期时间' });
    await expect(plusExpirationList).toBeHidden();
    await plus.locator('summary').press('Enter');
    await expect(plusExpirationList).toBeVisible();
    const plusDates = plusExpirationList.locator('time');
    await expect(plusDates).toHaveCount(2);
    await expect(plusDates.first()).toHaveAttribute('datetime', '2026-12-01T20:00:00+08:00');
    await expect(plusDates.last()).toContainText('2027');
    await plus.locator('summary').click();
    await expect(plusExpirationList).toBeHidden();

    upstream.behavior.rejectCredits = true;
    upstream.behavior.legacyClaudeReset = true;
    await usage.refreshSub2Api();
    await expect(plus.getByRole('alert')).toHaveText(
      '沿用上次采集的账号详情。Sub2API 拒绝查询，请检查管理员 Key 的读取权限',
    );
    await expect(plusBalance).toHaveText('1250.50 点');
    await expect(backupBalance).toHaveText('0 点');
    await expect(claudeOAuth.getByRole('alert')).toHaveText(
      '沿用上次采集的账号详情。Sub2API 接口不可用，请检查站点地址和版本',
    );

    upstream.behavior.rejectCredits = false;
    upstream.behavior.legacyClaudeReset = false;
    await page.setViewportSize({ width: 390, height: 844 });
    await usage.refreshSub2Api();
    await expect(plusBalance).toHaveText('1250.50 点');
    await expect(backupBalance).toHaveText('0 点');
    await expect(plusResets).toHaveText('重置卡可用 2 次');
    await expect(claudeResets).toHaveText('重置卡剩余 3 次 · 当前可用 1 次');
    const claudeExpirationList = claudeOAuth.getByRole('list', { name: '重置卡过期时间' });
    await expect(claudeExpirationList).toBeHidden();
    await claudeOAuth.locator('summary').click();
    await expect(claudeExpirationList).toBeVisible();
    await expect(claudeExpirationList.getByRole('listitem')).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );

    await usage.selectSubscriptionType('setup-token');
    const claude = usage.subscriptionAccount('Claude subscription');
    await expect(claude).toContainText('未知');
    await expect(claude.getByRole('status')).toHaveCount(0);
    expect(upstream.calls.some(({ path }) => path === '/accounts/43/claude/reset-credits')).toBe(
      false,
    );

    await usage.showApiKeys();
    const runner = usage.apiKey('CI runner');
    await expect(runner.getByRole('cell').nth(1)).toHaveText('9');
    await expect(runner.getByRole('cell').nth(2)).toHaveText('1K');
    await expect(runner.getByRole('cell').nth(2)).toHaveAttribute('title', '1,000');
    await expect(runner.getByRole('cell').nth(3)).toHaveText('$0.1234');
    await usage.selectKeyPeriod('30');
    await usage.searchKey('#99');
    await expect(usage.apiKey('#99')).toContainText('$0.0000');

    await expect(usage.apiKey('#99')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  } finally {
    await upstream.close();
  }
});

test('query Sub2API call records by date, API Key and model', async ({
  signedIn: { usage },
  page,
}) => {
  const upstream = await sub2ApiFixture();
  try {
    await usage.open();
    await usage.configureSub2Api(upstream.baseUrl, sub2ApiAdminKey);
    await usage.closeSettings();

    await usage.showCallRecords();
    await expect.poll(() => upstream.calls.some(({ path }) => path === '/usage')).toBe(true);
    const startDate = usage.callFilters.getByLabel('开始日期');
    const endDate = usage.callFilters.getByLabel('结束日期');
    const today = await startDate.inputValue();
    await startDate.fill('2026-11-20');
    await endDate.fill('2026-11-19');
    await usage.queryCallRecords();
    await expect(usage.callFilters.getByRole('alert')).toContainText('结束日期不能早于开始日期');
    await endDate.fill('2026-11-20');
    await usage.queryCallRecords();

    const first = usage.callRecords.getByRole('row').nth(1);
    await expect(first).toContainText('CI runner #7');
    await expect(first).toContainText('gpt-6.1-sol');
    await expect(first).toContainText('缓存读取 82,400');
    await expect(first).toContainText('$0.034981');
    const latency = first.getByRole('cell').last();
    await expect(latency.locator('small')).toHaveText(['首字 2.48s', 'TPS 56.5', '192.0.2.21']);
    const speed = latency.getByText('TPS 56.5', { exact: true });
    await expect(speed).toHaveAttribute('title', /输出 token 数 ÷（总耗时 − 首字耗时）/);

    await usage.sub2api.getByRole('button', { name: 'Sub2API 下一页', exact: true }).click();
    await expect(first).toContainText('Editor #8');
    await expect(first).toContainText('$0.000000');
    await expect(first).toContainText('输出 338');
    await expect(latency).toContainText('总耗时 12.60s');
    await expect(latency.locator('small')).toHaveText(['TPS –']);

    await page.setViewportSize({ width: 390, height: 844 });
    await usage.callFilters
      .getByRole('searchbox', { name: 'API Key', exact: true })
      .fill('CI runner');
    const model = usage.callFilters.getByRole('searchbox', { name: '模型', exact: true });
    await model.fill('gpt-6.2-sol');
    await usage.callFilters.getByText('更多筛选', { exact: true }).click();
    await usage.callFilters.getByLabel('请求类型').selectOption('stream');
    await usage.queryCallRecords();
    await expect(usage.callRecords.getByRole('row')).toHaveCount(11);
    await expect(usage.callRecords.getByText('Editor #8')).toHaveCount(0);
    await speed.scrollIntoViewIfNeeded();
    await expect(speed).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    expect(
      await usage.callRecords.evaluate((el) => {
        const container = el.parentElement!;
        return container.scrollWidth > container.clientWidth;
      }),
    ).toBe(true);

    await model.fill('missing-model');
    await usage.queryCallRecords();
    await expect(usage.sub2api.getByText('所选条件下暂无调用记录')).toBeVisible();
    await usage.callFilters.getByRole('button', { name: '重置调用记录筛选' }).click();
    await expect(startDate).toHaveValue(today);
    await expect(model).toHaveValue('');
    await expect(usage.callFilters.getByLabel('请求类型')).toHaveValue('');
  } finally {
    await upstream.close();
  }
});

test('Sub2API manages endpoints, reports both sources and isolates usage on switch', async ({
  signedIn: { browserPage: page, usage },
  local,
}, info) => {
  test.setTimeout(90000);
  const first = await sub2ApiFixture();
  const secondKey = 'secondary-test-admin-key';
  const second = await sub2ApiFixture({ adminKey: secondKey });
  const lateUsage = sub2ApiGate();
  first.behavior.sevenDay = 71;
  second.behavior.fiveHour = 36;
  second.behavior.balance = '20.25';
  second.behavior.keyRequests = 12;
  second.behavior.model = 'secondary-model';
  await page.clock.setFixedTime(new Date('2026-11-20T08:00:00Z'));
  try {
    const desk = new MainNodeShortcutsPage(page);
    await page.goto('/main-code');
    await desk.setMainProject(local.id);
    await page.getByRole('button', { name: '全览', exact: true }).click();
    const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
    const more = overview.getByRole('button', { name: '任务台操作', exact: true });
    const menu = overview.getByRole('dialog', { name: '任务台操作', exact: true });
    const openSettings = async () => {
      await more.click();
      await menu.getByRole('button', { name: '系统设置', exact: true }).click();
      await usage.settings.getByRole('tab', { name: 'Sub2API', exact: true }).click();
    };
    const manage = usage.settings.getByLabel('管理 Sub2API 端点');
    const save = usage.settings.getByRole('button', { name: '保存 Sub2API 配置', exact: true });
    const add = async (name: string, baseUrl: string, key: string) => {
      await usage.relayName.fill(name);
      await usage.relayAddress.fill(baseUrl);
      await usage.relayAdminKey.fill(key);
      await save.click();
      await expect(manage.locator('option:checked')).toHaveText(name);
      await expect(usage.relayAdminKey).toHaveValue('');
    };
    await openSettings();
    await add('开发', first.baseUrl, sub2ApiAdminKey);
    await usage.settings.getByRole('button', { name: '添加端点', exact: true }).click();
    await add('生产', second.baseUrl, secondKey);
    await expect(manage.locator('option')).toHaveText(['开发', '生产']);
    await desk.screenshot(info, 'multi-endpoint-settings-1440');
    await page.setViewportSize({ width: 320, height: 720 });
    await manage.scrollIntoViewIfNeeded();
    await expect(manage).toBeInViewport({ ratio: 1 });
    await expect(usage.relayAddress).toHaveValue(second.baseUrl);
    await desk.screenshot(info, 'multi-endpoint-settings-320');
    await usage.closeSettings();
    await page.setViewportSize({ width: 1440, height: 1000 });

    const summary = overview.getByRole('button', { name: 'Sub2API 用量', exact: true });
    const popup = overview.getByRole('dialog', { name: 'Sub2API 用量', exact: true });
    const row = (name: string) => popup.getByRole('row').filter({ hasText: name });
    await expect(summary).toContainText('5 小时 36%');
    await expect(summary).toContainText('7 天 71%');
    await summary.click();
    await expect(row('最高').getByRole('cell').nth(1)).toContainText('生产');
    await expect(row('最高').getByRole('cell').nth(2)).toContainText('开发');
    const firstRadio = popup.getByRole('radio', { name: /Codex Plus.*开发.*#41/ });
    const secondRadio = popup.getByRole('radio', { name: /Codex Plus.*生产.*#41/ });
    await firstRadio.check();
    await expect(summary).toContainText('5 小时 18.5%');
    await secondRadio.check();
    await expect(summary).toContainText('5 小时 36%');
    await desk.screenshot(info, 'multi-endpoint-overview-1440');
    await page.reload();
    await expect(summary).toContainText('生产 · Codex Plus');
    await summary.click();
    await expect(secondRadio).toBeChecked();
    await page.keyboard.press('Escape');

    await more.click();
    await menu.getByRole('button', { name: '用量统计', exact: true }).click();
    await desk.dialog('usage').getByRole('button', { name: 'Sub2API', exact: true }).click();
    const endpoint = usage.sub2api.getByRole('combobox', { name: 'Sub2API 端点', exact: true });
    const balance = usage.subscriptionAccount('Codex Plus').getByRole('status', { name: '点数余额' });
    await expect(balance).toHaveText('1250.50 点');
    await endpoint.selectOption({ label: '生产' });
    await expect(balance).toHaveText('20.25 点');
    await desk.screenshot(info, 'multi-endpoint-usage-1440');
    await usage.showApiKeys();
    await expect(usage.apiKey('CI runner').getByRole('cell').nth(1)).toHaveText('17');
    await endpoint.selectOption({ label: '开发' });
    await expect(usage.apiKey('CI runner').getByRole('cell').nth(1)).toHaveText('9');

    first.behavior.holdUsage = lateUsage.promise;
    await usage.showCallRecords();
    await expect.poll(() => first.calls.filter(({ path }) => path === '/usage').length).toBe(1);
    const cancelled = page.waitForEvent('requestfailed', (request) =>
      new URL(request.url()).pathname === '/api/sub2api/calls',
    );
    await endpoint.selectOption({ label: '生产' });
    await cancelled;
    await expect(usage.callRecords).toContainText('secondary-model');
    lateUsage.resolve();
    await expect(usage.callRecords.getByRole('row').nth(1)).toContainText('secondary-model');
    await page.setViewportSize({ width: 390, height: 844 });
    await endpoint.scrollIntoViewIfNeeded();
    await expect(endpoint).toBeInViewport({ ratio: 1 });
    await desk.screenshot(info, 'multi-endpoint-usage-390');

    await usage.sub2api.getByRole('button', { name: '订阅账号', exact: true }).click();
    await endpoint.selectOption({ label: '开发' });
    const before = second.calls.length;
    first.behavior.failBatch = true;
    await usage.refreshSub2Api();
    await expect(usage.sub2api.getByRole('status').filter({ hasText: 'HTTP 503' })).toBeVisible();
    await expect(balance).toHaveText('1250.50 点');
    expect(second.calls.length).toBe(before);
    await endpoint.selectOption({ label: '生产' });
    await expect(balance).toHaveText('20.25 点');
    await expect(usage.sub2api.getByText(/HTTP 503/)).toHaveCount(0);
    await desk.closeButton('usage').click();
    await expect(summary).toHaveAccessibleDescription(/采集异常/);
    await summary.click();
    await expect(popup.getByRole('list', { name: '端点采集状态' }).getByRole('listitem')
      .filter({ hasText: '开发' })).toContainText('HTTP 503');
    await expect(secondRadio).toBeChecked();
    const popupBox = (await popup.boundingBox())!;
    expect(popupBox.x).toBeGreaterThanOrEqual(0);
    expect(popupBox.x + popupBox.width).toBeLessThanOrEqual(390);
    expect(await popup.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await desk.screenshot(info, 'multi-endpoint-overview-390-partial-failure');
    await page.keyboard.press('Escape');

    await openSettings();
    await manage.selectOption({ label: '生产' });
    await usage.relayName.fill('备用');
    await save.click();
    await expect(manage.locator('option:checked')).toHaveText('备用');
    await manage.selectOption({ label: '开发' });
    await usage.settings.getByRole('button', { name: '移除配置', exact: true }).click();
    await expect(manage.locator('option')).toHaveText(['备用']);
    await usage.closeSettings();
    await expect(summary).toHaveAccessibleDescription(/备用 · Codex Plus/);
    await summary.click();
    await expect(firstRadio).toHaveCount(0);
    await expect(popup.getByRole('radio', { name: /Codex Plus.*备用.*#41/ })).toBeChecked();
  } finally {
    lateUsage.resolve();
    await Promise.all([first.close(), second.close()]);
  }
});
