import { sub2ApiAdminKey, sub2ApiFixture } from '../sub2api-fixture.js';
import { expect, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('390px Main Node shows Sub2API windows and opens the cached accounts by touch', async ({
  signedIn: { browserPage: page, usage },
  local,
}, info) => {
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
    await expect(summary).toContainText('5 小时 18.5%');
    await expect(summary).toContainText('7 天 54%');
    await expect(summary.getByText('Sub2API', { exact: true })).toBeVisible();
    await expect(summary).toBeInViewport({ ratio: 1 });
    await expect(actions).toBeInViewport({ ratio: 1 });
    await expect(overview.getByRole('button', { name: '退出全览', exact: true })).toBeInViewport({
      ratio: 1,
    });
    await desk.screenshot(info, 'main-node-sub2api-390');
    await summary.tap();
    const popup = overview.getByRole('dialog', { name: 'Sub2API 用量', exact: true });
    await expect(popup.getByRole('table', { name: '各订阅账号用量' })).toContainText(
      'Claude subscription',
    );
    await expect(popup.locator('time')).toBeVisible();
    const close = popup.getByRole('button', { name: '关闭Sub2API 用量', exact: true });
    const [triggerBox, popupBox, closeBox, titleBox] = await Promise.all([
      summary.boundingBox(),
      popup.boundingBox(),
      close.boundingBox(),
      overview.getByRole('heading', { name: '任务全览', exact: true }).boundingBox(),
    ]);
    expect(triggerBox!.height).toBeGreaterThanOrEqual(44);
    expect(closeBox!.height).toBeGreaterThanOrEqual(44);
    expect(popupBox!.x).toBeGreaterThanOrEqual(12);
    expect(popupBox!.x + popupBox!.width).toBeLessThanOrEqual(378);
    const titleOffset = Math.abs(
      titleBox!.y + titleBox!.height / 2 - (triggerBox!.y + triggerBox!.height / 2),
    );
    expect(titleOffset).toBeLessThanOrEqual(1);
    expect(await overview.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    await info.attach('390px geometry', {
      body: JSON.stringify({ triggerBox, popupBox, closeBox, titleBox, titleOffset }, null, 2),
      contentType: 'application/json',
    });
    await desk.screenshot(info, 'main-node-sub2api-390-panel');
    await close.tap();
    await expect(summary).toBeFocused();
    await actions.tap();
    await page.getByRole('button', { name: '用量统计', exact: true }).tap();
    await desk.dialog('usage').getByRole('button', { name: 'Sub2API', exact: true }).tap();
    await expect(usage.subscriptionAccount('Codex Plus')).toContainText('1250.50 点');
    await expect(usage.sub2api.locator('time').first()).toBeVisible();
    await desk.screenshot(info, 'main-node-sub2api-390-usage');
    await desk.closeButton('usage').tap();

    await overview.getByRole('button', { name: '分屏', exact: true }).tap();
    const split = page.getByRole('dialog', { name: '任务全览', exact: true });
    const splitSummary = split.getByRole('button', { name: 'Sub2API 用量', exact: true });
    await expect(splitSummary).toContainText('7 天 54%');
    await expect(splitSummary).toBeInViewport({ ratio: 1 });
    await splitSummary.tap();
    await expect(split.getByRole('dialog', { name: 'Sub2API 用量', exact: true })).toContainText(
      'Codex Plus',
    );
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
