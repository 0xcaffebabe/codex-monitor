import { expect, test } from './monitor.js';

test('settings tabs can be swiped and tapped at 320 pixels', async ({
  page,
  signedIn: _signedIn,
}, info) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole('button', { name: '打开菜单', exact: true }).tap();
  await page.getByRole('button', { name: '设置与访问管理', exact: true }).tap();
  const settings = page.getByRole('dialog', { name: '设置与访问管理', exact: true });
  const tabs = settings.getByRole('tablist');
  const accounts = tabs.getByRole('tab', { name: '访问账户', exact: true });
  const done = settings.getByRole('button', { name: '完成', exact: true });
  await expect(settings).toHaveCSS('width', '292px');
  await expect(settings.getByRole('tabpanel')).toHaveAccessibleName('Main Node');
  await expect(done).toBeInViewport();
  await expect(accounts).not.toBeInViewport();

  const { x, y, width, height } = (await tabs.boundingBox())!;
  const touch = await page.context().newCDPSession(page);
  try {
    await touch.send('Input.synthesizeScrollGesture', {
      x: Math.round(x + width - 20),
      y: Math.round(y + height / 2),
      xDistance: -220,
      speed: 800,
      gestureSourceType: 'touch',
      repeatCount: 2,
      repeatDelayMs: 100,
    });
  } finally {
    await touch.detach();
  }
  await expect(accounts).toBeInViewport({ ratio: 1 });
  await accounts.tap();
  await expect(accounts).toHaveAttribute('aria-selected', 'true');
  await expect(settings.getByRole('tabpanel')).toHaveAccessibleName('访问账户');
  await expect(done).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  const screenshot = info.outputPath('settings-320px.png');
  await settings.screenshot({ path: screenshot, animations: 'disabled' });
  await info.attach('settings-320px', { path: screenshot, contentType: 'image/png' });
  await done.tap();
  await expect(settings).toBeHidden();
});
