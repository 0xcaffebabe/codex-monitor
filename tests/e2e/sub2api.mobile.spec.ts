import { sub2ApiAdminKey, sub2ApiFixture } from '../sub2api-fixture.js';
import { expect, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('Main Node keeps the theme, Sub2API and actions together at 320px and 390px', async ({
  signedIn: { browserPage: page, usage },
  local,
}, info) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 390, height: 844 });
  const upstream = await sub2ApiFixture();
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
    const exit = overview.getByRole('button', { name: '退出全览', exact: true });
    const theme = page.locator('html');
    const popup = overview.getByRole('dialog', { name: 'Sub2API 用量', exact: true });
    const close = popup.getByRole('button', { name: '关闭Sub2API 用量', exact: true });
    for (const { width, height } of [{ width: 320, height: 720 }, { width: 390, height: 844 }]) {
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
      expect(triggerBox.height).toBeGreaterThanOrEqual(44);
      expect(await overview.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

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
      const [popupBox, closeBox] = await Promise.all([popup.boundingBox(), close.boundingBox()]);
      expect(closeBox!.height).toBeGreaterThanOrEqual(44);
      expect(popupBox!.x).toBeGreaterThanOrEqual(12);
      expect(popupBox!.x + popupBox!.width).toBeLessThanOrEqual(width - 12);
      await info.attach(`${width}px geometry`, {
        body: JSON.stringify({ titleBox, toggleBox, triggerBox, popupBox, closeBox }, null, 2),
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
  } finally {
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
