import { expectOverviewWidth, overviewUI } from './main-node-linked-overview-fixture.js';
import { captureMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

for (const [width, height, split] of [[390, 844, false], [320, 720, true]] as const) {
  test(`Main Node creates inside the ${split ? 'split' : 'linked'} overview at ${width}px`, async ({
    page, local, signedIn: _signedIn,
  }, info) => {
    await page.setViewportSize({ width, height });
    await page.goto('/main-node');
    await new MainNodeShortcutsPage(page).setMainProject(local.id);
    const overview = overviewUI(page);
    await overview.open();
    if (split) await overview.dialog.getByRole('button', { name: '分屏', exact: true }).tap();
    else await overview.search.fill(localTitle);
    const create = overview.dialog.getByRole('button', { name: '新建会话', exact: true });
    const form = page.getByRole('dialog', { name: '新建主会话', exact: true });
    const url = page.url();
    await create.tap();
    await expect(form).toBeVisible();
    const bounds = (await form.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    await expectOverviewWidth(page, width);
    await captureMainNodeList(page, info, `main-node-overview-create-${width}`);
    await form.getByRole('button', { name: '关闭新建主会话' }).tap();
    await expect(create).toBeFocused();
    if (!split) await expect(overview.search).toHaveValue(localTitle);
    await expect(page).toHaveURL(url);
    await create.tap();
    const first = `在手机全览创建 ${width} 像素的会话`;
    await form.getByRole('textbox', { name: '发送给 Codex 的消息' }).fill(first);
    await form.getByRole('button', { name: '创建并发送' }).tap();
    await expect(form).toHaveCount(0);
    await expect(overview.dialog.getByRole('heading', { name: first, exact: true })).toBeVisible();
    await expect(page).toHaveURL(url);
    if (!split) {
      await overview.detail.getByRole('button', { name: '返回任务全览' }).tap();
      await expect(overview.search).toHaveValue(localTitle);
    }
  });
}
