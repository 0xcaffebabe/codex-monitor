import { projectId } from '../control-fixture.js';
import { expect, localTitle, test } from './monitor.js';

test('Main Node supports reading and returning to the task list at 320 pixels', async ({
  page,
  signedIn: _signedIn,
  local,
}, info) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/main-node');
  await page.getByRole('button', { name: '配置工作空间和项目' }).tap();
  const settings = page.getByRole('region', { name: 'Main Node 配置' });
  await settings.getByLabel('Main Node 工作空间').selectOption(local.id);
  await settings.getByLabel('Main Node 项目').selectOption(projectId);
  await settings.getByRole('button', { name: '保存 Main Node' }).tap();
  await expect(page.getByRole('link', { name: localTitle })).toBeVisible();
  await page.getByTitle('关闭设置').tap();
  const file = info.outputPath('main-node-mobile.png');
  await page.screenshot({ path: file, animations: 'disabled' });
  await info.attach('main-node-mobile', { path: file, contentType: 'image/png' });
  await page.getByRole('link', { name: localTitle }).tap();
  await expect(page.getByRole('region', { name: '主会话列表' })).toBeHidden();
  await expect(page.getByRole('region', { name: '会话详情' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.getByRole('link', { name: '返回主会话列表' }).tap();
  await expect(page.getByRole('link', { name: localTitle })).toBeVisible();

  await page.getByRole('link', { name: '新建主会话' }).tap();
  const composer = page.getByRole('region', { name: '新建主会话' });
  await expect(composer.getByLabel('新会话权限')).toBeEnabled();
  await expect(composer.getByRole('button', { name: /^当前分支：/ })).toBeVisible();
  await composer.getByRole('button', { name: '发送设置', exact: true }).tap();
  await expect(composer.getByLabel('新会话模型')).toBeVisible();
  await composer.getByRole('button', { name: '关闭发送设置', exact: true }).tap();
  await composer.getByRole('button', { name: '添加内容', exact: true }).tap();
  await expect(composer.getByRole('button', { name: '添加附件', exact: true })).toBeVisible();
  await composer.getByRole('button', { name: '引用会话', exact: true }).tap();
  await expect(page.getByRole('dialog', { name: '引用会话' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});
