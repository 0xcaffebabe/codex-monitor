import { appendExecutions, executionEvent } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { captureMainNodeList, openMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';

test('Main Node uses the session drawer and keeps child previews accessible at narrow desktop widths', async ({
  page,
  signedIn,
  local,
  monitor,
}, info) => {
  await page.setViewportSize({ width: 900, height: 760 });
  const other = await monitor.addWorkspace('执行节点', '窄宽桌面子会话');
  appendExecutions(local.data.home, ids.modern, executionEvent(other.id));
  const list = await openMainNodeList(page, local.id);
  await page.goto(`/?workspace=${local.id}&view=all`);
  await signedIn.workspace.mainNodeShortcut.click();
  await expect(page).toHaveURL(/\/main-node$/);
  const main = list.getByRole('link', { name: localTitle });
  await main.click();
  const url = page.url();
  const detail = page.getByRole('region', { name: '会话详情', exact: true });
  const heading = detail.getByRole('heading', { name: localTitle });
  const toggle = page.getByRole('button', { name: '切换会话列表' });
  const search = list.getByRole('textbox', { name: '搜索主会话' });
  const children = detail.getByRole('button', { name: '子会话' });
  await expect(heading).toBeVisible();
  await expect(list).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  for (const width of [900, 761]) {
    await page.setViewportSize({ width, height: 760 });
    await expect(toggle).toBeInViewport({ ratio: 1 });
    await expect(children).toBeInViewport({ ratio: 1 });
    await toggle.click();
    await expect(main).toHaveAttribute('aria-current', 'page');
    await expect(main).toBeInViewport({ ratio: 1 });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    if (width === 900) await captureMainNodeList(page, info, 'main-node-desktop-drawer-900');
    await page.getByRole('button', { name: '关闭会话列表', exact: true }).click({
      position: { x: 400, y: 20 },
    });
    await expect(list).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }

  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await main.click();
  await expect(list).toBeHidden();
  await expect(children).toHaveAccessibleDescription('1 条执行记录');
  await children.click();
  const records = page.getByRole('dialog', { name: '执行记录', exact: true });
  await records.getByRole('button', { name: '窄宽桌面子会话' }).click();
  const preview = page.getByRole('dialog', { name: '执行会话详情' });
  await expect(preview.getByRole('heading', { name: '窄宽桌面子会话' })).toBeVisible();
  await preview.getByRole('button', { name: '关闭执行会话详情' }).click();
  await records.getByRole('button', { name: '关闭执行记录' }).click();
  await expect(page).toHaveURL(url);
  await expect(heading).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/main-node$/);
  await expect(main).toBeVisible();
  await page.goBack();
  await expect(signedIn.workspace.sessionListHeading).toBeVisible();
});
