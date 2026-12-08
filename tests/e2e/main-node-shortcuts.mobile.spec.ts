import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('Main Node shortcuts fit and open their dialogs with touch at 320 pixels', async ({
  page,
  signedIn,
  local,
}, info) => {
  const desk = new MainNodeShortcutsPage(page);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/main-node');
  await desk.setMainProject(local.id);
  const menu = desk.toolbar.getByRole('button', { name: '任务台操作', exact: true });
  const create = page.getByRole('button', { name: '新建会话', exact: true });
  await expect(create).toHaveCount(1);
  await expect(desk.startMainSession).toBeHidden();
  await desk.screenshot(info, 'main-node-shortcuts-320px');

  for (const action of ['workspaces', 'usage', 'history', 'create'] as const) {
    await (action === 'create' ? create : menu).tap();
    const trigger =
      action === 'create'
        ? page.getByRole('button', { name: '选择项目新建', exact: true })
        : desk.trigger(action);
    await expect(trigger).toBeInViewport({ ratio: 1 });
    expect((await trigger.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await trigger.tap();
    await expect(desk.dialog(action)).toBeVisible();
    await expect(desk.closeButton(action)).toBeInViewport({ ratio: 1 });
    expect(await signedIn.session.hasHorizontalOverflow()).toBe(false);
    await desk.closeButton(action).tap();
    await expect(desk.dialog(action)).toBeHidden();
    await expect(page.getByRole('link', { name: localTitle })).toBeVisible();
    await expect(page).toHaveURL(/\/main-node$/);
  }
  await menu.tap();
  await page.getByRole('button', { name: '系统设置', exact: true }).tap();
  await expect(page.getByRole('dialog', { name: '设置与访问管理' })).toBeVisible();
  await page.getByTitle('关闭设置').tap();
  await menu.tap();
  await page.getByRole('button', { name: '退出登录', exact: true }).tap();
  await expect(signedIn.account.signInHeading).toBeVisible();
});
