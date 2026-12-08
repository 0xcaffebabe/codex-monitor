import path from 'node:path';
import { ids } from '../fixture.js';
import { captureMainNodeList, openMainNodeList } from './main-node-sessions-fixture.js';
import { expect, test } from './monitor.js';

test('Main Node search, long titles and keyboard navigation fit a 320-pixel viewport', async ({
  page,
  signedIn: _signedIn,
  local,
}, info) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const title = '移动端发布回归 '.repeat(12) + '结果确认';
  local.data.state.prepare('UPDATE threads SET title=? WHERE id=?').run(title, ids.modern);
  local.data.state
    .prepare('UPDATE threads SET cwd=? WHERE id=?')
    .run(path.join(local.data.root, 'other-project'), ids.outside);
  const list = await openMainNodeList(page, local.id);
  const search = list.getByRole('textbox', { name: '搜索主会话' });
  const row = list.getByRole('link', { name: title, exact: true });
  await expect(row).toBeVisible();
  const heading = row.getByText(title, { exact: true });
  await expect(heading).toHaveAttribute('title', title);
  expect(await heading.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await captureMainNodeList(page, info, 'main-node-list-320px');

  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await search.fill('结果确认');
  await expect(list.getByRole('link')).toHaveCount(1);
  for (let step = 0; step < 5; step++) await page.keyboard.press('Tab');
  await expect(row).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(list).toBeHidden();
  await expect(page.getByRole('region', { name: '会话详情', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '新建会话', exact: true })).toBeHidden();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '返回会话列表' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(search).toHaveValue('结果确认');
  await expect(row).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});
