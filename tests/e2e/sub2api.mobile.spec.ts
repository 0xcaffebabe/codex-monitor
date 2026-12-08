import { expect, test } from './monitor.js';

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
