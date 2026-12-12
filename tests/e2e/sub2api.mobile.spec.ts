import { sub2ApiAdminKey, sub2ApiFixture } from '../sub2api-fixture.js';
import { expect, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('Main Node keeps the redesigned overview header reachable at 320px and 390px', async ({
  signedIn: { browserPage: page, usage },
  local,
  monitor,
}, info) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 390, height: 844 });
  const workspaceName = 'mac-mini 构建节点';
  const projectName = 'WorkBuddy 企业版前端与管理后台及跨工作空间交付验收';
  monitor.service.gateway.store.rename(local.id, workspaceName);
  const projects = await local.control.projects();
  local.control.projects = async () => projects.map((entry) => ({ ...entry, name: projectName }));
  const upstream = await sub2ApiFixture();
  upstream.behavior.accountName = 'Codex Plus 给开发用的订阅账号';
  upstream.behavior.resets.set(41, { fiveHour: '2026-11-20T12:35:00Z', sevenDay: '2026-11-26T21:00:00Z' });
  upstream.behavior.resets.set(46, { fiveHour: '2026-11-20T07:00:00Z', sevenDay: '2026-11-22T11:00:00Z' });
  await page.clock.setFixedTime(new Date('2026-11-20T08:00:00Z'));
  const browser = await page.context().newCDPSession(page);
  try {
    const desk = new MainNodeShortcutsPage(page);
    await page.goto('/main-node');
    await desk.setMainProject(local.id);
    await page.getByRole('button', { name: '全览', exact: true }).tap();
    const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
    const actions = overview.getByRole('button', { name: '任务台操作', exact: true });
    await actions.tap();
    await page.getByRole('button', { name: '系统设置', exact: true }).tap();
    await usage.settings.getByRole('tab', { name: 'Sub2API', exact: true }).tap();
    await usage.relayAddress.fill(upstream.baseUrl);
    await usage.relayAdminKey.fill(sub2ApiAdminKey);
    await usage.settings.getByRole('button', { name: '保存 Sub2API 配置', exact: true }).tap();
    await expect(usage.relayAdminKey).toHaveValue('');
    await usage.closeSettings();

    const summary = overview.getByRole('button', { name: 'Sub2API 用量', exact: true });
    const toDark = overview.getByRole('button', { name: '切换深色模式', exact: true });
    const toLight = overview.getByRole('button', { name: '切换浅色模式', exact: true });
    const heading = overview.getByRole('heading', { name: '任务全览', exact: true });
    const header = overview.locator('.main-node-overview-header');
    const scope = header.getByRole('group', { name: 'Main Node 工作空间和项目', exact: true });
    const create = header.getByRole('button', { name: '新建会话', exact: true });
    const exit = overview.getByRole('button', { name: '退出全览', exact: true });
    const theme = page.locator('html');
    const popup = overview.getByRole('dialog', { name: 'Sub2API 用量', exact: true });
    const close = popup.getByRole('button', { name: '关闭Sub2API 用量', exact: true });
    for (const { width, height } of [{ width: 320, height: 720 }, { width: 390, height: 844 }]) {
      const insets = { top: 24, bottom: 16, left: 10, right: 10 };
      await browser.send('Emulation.setSafeAreaInsetsOverride', { insets });
      await page.setViewportSize({ width, height });
      await expect(theme).toHaveAttribute('data-theme', 'light');
      await expect(summary).toContainText('5 小时 18.5%');
      await expect(summary).toContainText('7 天 54%');
      await expect(summary.getByText('Sub2API', { exact: true })).toBeVisible();
      const controls = [heading, toDark, summary, actions, exit];
      for (const control of controls) await expect(control).toBeInViewport({ ratio: 1 });
      const boxes = await Promise.all(controls.map(async (control) => (await control.boundingBox())!));
      const [titleBox, toggleBox, triggerBox] = boxes;
      for (const [index, box] of boxes.entries()) {
        expect(Math.abs(box.y + box.height / 2 - (titleBox.y + titleBox.height / 2))).toBeLessThanOrEqual(1);
        if (index) expect(box.x).toBeGreaterThanOrEqual(boxes[index - 1].x + boxes[index - 1].width);
      }
      expect(toggleBox).toMatchObject({ width: 44, height: 44 });
      expect((await actions.boundingBox())!.height).toBe(44);
      expect(triggerBox.height).toBe(44);
      expect(titleBox.y).toBeGreaterThanOrEqual(insets.top);
      expect(titleBox.x).toBeGreaterThanOrEqual(insets.left);
      const exitBox = boxes.at(-1)!;
      expect(exitBox.x + exitBox.width).toBeLessThanOrEqual(width - insets.right);
      expect(await overview.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      const project = scope.getByText(projectName, { exact: true });
      const workspace = scope.getByText(workspaceName, { exact: true });
      await expect(project).toBeVisible();
      await expect(workspace).toBeVisible();
      expect(await project.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
      const connection = scope.getByText('在线', { exact: true });
      await expect(connection).toBeInViewport({ ratio: 1 });
      const [scopeBox, createBox, workspaceBox, projectBox] = await Promise.all([
        scope.boundingBox(), create.boundingBox(), workspace.boundingBox(), project.boundingBox(),
      ]);
      expect(projectBox!.y).toBeGreaterThanOrEqual(workspaceBox!.y + workspaceBox!.height);
      expect(createBox!.height).toBe(44);
      expect(scopeBox!.x + scopeBox!.width).toBeLessThanOrEqual(createBox!.x);
      expect(createBox!.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height);
      await create.tap();
      const composer = page.getByRole('dialog', { name: '新建会话', exact: true });
      await expect(composer).toBeVisible();
      await expect(composer.getByRole('tab', { selected: true })).toContainText(workspaceName);
      await composer.getByRole('button', { name: '关闭新建会话', exact: true }).tap();
      await expect(create).toBeFocused();

      await toDark.tap();
      await expect(theme).toHaveAttribute('data-theme', 'dark');
      await expect(overview.locator('.linked-overview')).toHaveCSS('background-color', 'rgb(32, 32, 32)');
      await page.reload();
      await expect(toLight).toBeInViewport({ ratio: 1 });
      await expect(theme).toHaveAttribute('data-theme', 'dark');
      await expect(summary).toContainText('7 天 54%');
      await desk.screenshot(info, `main-node-theme-${width}-dark`);

      await summary.tap();
      await expect(popup.getByRole('table', { name: '各订阅账号用量' })).toContainText('Claude subscription');
      await expect(popup.locator('time')).toBeVisible();
      await popup.getByText(upstream.behavior.accountName).tap();
      await expect(popup.getByRole('radio', { name: /#41/ })).toBeChecked();
      await expect(summary).toContainText(upstream.behavior.accountName);
      await expect(summary).toContainText('5 小时 18.5%');
      await expect(summary).toContainText('7 天 0%');
      await expect(summary.locator('.sub2api-reset')).toHaveText(['4h 35m', '6d 13h']);
      await expect(popup.getByRole('row').filter({ hasText: 'Claude OAuth' }).locator('.sub2api-reset')).toHaveText(['现在', '2d 3h']);
      const buttonBox = (await summary.boundingBox())!;
      for (const reset of await summary.locator('.sub2api-reset').all()) {
        await expect(reset).toBeInViewport({ ratio: 1 });
        const box = (await reset.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(buttonBox.x);
        expect(box.x + box.width).toBeLessThanOrEqual(buttonBox.x + buttonBox.width);
        expect(box.y + box.height).toBeLessThanOrEqual(buttonBox.y + buttonBox.height);
      }
      for (const element of [header, summary, popup]) {
        expect(await element.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      }
      await desk.screenshot(info, `sub2api-selected-${width}`);
      await popup.getByText('最高', { exact: true }).tap();
      await expect(summary).toContainText('7 天 54%');
      await expect(summary.locator('.sub2api-reset')).toHaveText(['4h 35m', '2d 3h']);
      const [popupBox, closeBox] = await Promise.all([popup.boundingBox(), close.boundingBox()]);
      expect(closeBox!.height).toBeGreaterThanOrEqual(44);
      expect(popupBox!.x).toBeGreaterThanOrEqual(12);
      expect(popupBox!.x + popupBox!.width).toBeLessThanOrEqual(width - 12);
      await info.attach(`${width}px geometry`, {
        body: JSON.stringify({ titleBox, toggleBox, triggerBox, scopeBox, createBox, popupBox, closeBox }, null, 2),
        contentType: 'application/json',
      });
      await close.tap();
      await expect(summary).toBeFocused();

      await actions.tap();
      const menu = overview.getByRole('dialog', { name: '任务台操作', exact: true });
      await expect(menu.getByRole('button', { name: '系统设置', exact: true })).toBeVisible();
      await menu.getByRole('button', { name: '关闭任务台操作' }).tap();
      await toLight.tap();
      await expect(theme).toHaveAttribute('data-theme', 'light');
      await page.reload();
      await expect(toDark).toBeVisible();
      await expect(theme).toHaveAttribute('data-theme', 'light');
      await expect(summary).toContainText('7 天 54%');
      await desk.screenshot(info, `main-node-theme-${width}-light`);

      await exit.tap();
      await expect(overview).toBeHidden();
      await page.getByRole('button', { name: '全览', exact: true }).tap();
      await expect(overview).toBeVisible();
    }
    await actions.tap();
    await page.getByRole('button', { name: '用量统计', exact: true }).tap();
    await desk.dialog('usage').getByRole('button', { name: 'Sub2API', exact: true }).tap();
    await expect(usage.subscriptionAccount('Codex Plus')).toContainText('1250.50 点');
    await expect(usage.sub2api.locator('time').first()).toBeVisible();
    await desk.screenshot(info, 'main-node-sub2api-390-usage');
    await desk.closeButton('usage').tap();

    await expect(overview.getByRole('button', { name: '分屏', exact: true })).toHaveCount(0);
    await expect(summary).toContainText('7 天 54%');
    await summary.tap();
    await expect(popup).toContainText('Codex Plus');
    await close.tap();
    await page.setViewportSize({ width: 320, height: 720 });
    await toDark.tap();
    await local.stop();
    await expect(scope.getByText('离线', { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(create).toBeInViewport({ ratio: 1 });
    await expect(summary).toBeInViewport({ ratio: 1 });
    await desk.screenshot(info, 'main-node-overview-320-offline-dark');
  } finally {
    await browser.detach();
    await upstream.close();
  }
});

test('the mobile usage page opens Sub2API settings and keeps drafts across tabs', async ({
  signedIn: { browserPage, usage, workspace },
}) => {
  await browserPage.setViewportSize({ width: 320, height: 568 });
  await browserPage.getByRole('button', { name: '打开菜单', exact: true }).tap();
  await workspace.navigation.getByRole('button', { name: '用量统计', exact: true }).tap();
  await usage.sub2api.getByRole('button', { name: '配置 Sub2API', exact: true }).tap();

  const sub2api = usage.settings.getByRole('tab', { name: 'Sub2API', exact: true });
  await expect(sub2api).toHaveAttribute('aria-selected', 'true');
  await expect(usage.settings.getByRole('tabpanel')).toHaveAccessibleName('Sub2API');
  await usage.relayAddress.fill('https://relay.example.test');
  await usage.settings.getByRole('tab', { name: 'Main Node', exact: true }).tap();
  await expect(usage.settings.getByRole('tabpanel')).toHaveAccessibleName('Main Node');
  await sub2api.tap();
  await expect(usage.relayAddress).toHaveValue('https://relay.example.test');
  await usage.settings.getByRole('button', { name: '完成', exact: true }).tap();
  await expect(usage.settings).toBeHidden();
});
