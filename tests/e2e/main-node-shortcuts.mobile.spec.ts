import path from 'node:path';
import { appendExecutions, executionEvent } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { captureMainNodeList, openMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('Main Node shortcuts fit and open their dialogs with touch at 320 pixels', async ({
  page,
  signedIn,
  local,
}, info) => {
  const desk = new MainNodeShortcutsPage(page);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/main-node?overview=0');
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
    await expect(page).toHaveURL('/main-node?overview=0');
  }
  await menu.tap();
  await expect(page.getByRole('button', { name: '退出登录', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '系统设置', exact: true }).tap();
  const settings = page.getByRole('dialog', { name: '设置与访问管理' });
  const logout = settings.getByRole('button', { name: '退出登录', exact: true });
  await expect(logout).toBeInViewport({ ratio: 1 });
  const revoked = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/auth/logout' && response.request().method() === 'POST',
  );
  await logout.tap();
  expect((await revoked).ok()).toBe(true);
  await expect(signedIn.account.signInHeading).toBeVisible();
});

for (const width of [320, 390]) {
  test(`the Main Node parent and child topbars open the four shared dialogs at ${width}px`, async ({
    page, signedIn: _signedIn, local, monitor,
  }, info) => {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 844 });
    const child = await monitor.addWorkspace('执行节点', '测试手机全局入口的执行会话');
    const zero = await monitor.addWorkspace('空闲工作空间', '已完成的会话');
    zero.data.hist.prepare('UPDATE thread_turns SET status=? WHERE thread_id=?').run('completed', ids.modern);
    const offline = await monitor.addWorkspace('离线工作空间', '不可用的会话');
    await offline.stop();
    local.data.state.prepare('UPDATE threads SET cwd=? WHERE id=?')
      .run(path.join(local.data.root, 'other-project'), ids.outside);
    local.data.hist.prepare('INSERT INTO thread_turns VALUES(?, ?, 1, ?, ?, NULL)')
      .run(ids.outside, 'other-project-turn', 'inProgress', Math.floor(Date.now() / 1000));
    appendExecutions(local.data.home, ids.modern, executionEvent(child.id));

    const list = await openMainNodeList(page, local.id);
    const row = list.getByRole('link', { name: localTitle, exact: true });
    await expect(row.locator('.main-node-session-projects')).toHaveText('执行节点 / project');
    await row.tap();
    const detail = page.getByRole('region', { name: '会话详情', exact: true });
    const childDetail = page.getByRole('dialog', { name: '执行会话详情', exact: true });
    const topbar = page.locator('.main-node-detail-topbar:visible');
    const desk = new MainNodeShortcutsPage(page);
    const menu = topbar.getByRole('button', { name: '任务台操作', exact: true });
    const dock = page.getByRole('navigation', { name: '任务导航' });
    const detailUrl = page.url();
    for (const showChild of [false, true]) {
      if (showChild) {
        await dock.getByRole('button', { name: '子会话', exact: true }).tap();
        const records = page.getByRole('dialog', { name: '执行记录', exact: true });
        await records.getByRole('button', { name: '测试手机全局入口的执行会话' }).tap();
        await expect(childDetail.getByRole('heading', { name: '测试手机全局入口的执行会话' })).toBeVisible();
      } else {
        await expect(detail.getByRole('button', { name: '展开对话目录' })).toBeInViewport({ ratio: 1 });
        await expect(dock.getByRole('button')).toHaveCount(3);
        await captureMainNodeList(page, info, `main-node-mobile-detail-${width}`);
      }
      for (const action of ['workspaces', 'usage', 'history'] as const) {
        const activeMenu = showChild ? childDetail.getByRole('button', { name: '任务台操作' }) : menu;
        await expect(activeMenu).toBeInViewport({ ratio: 1 });
        await activeMenu.tap();
        await desk.trigger(action).tap();
        const dialog = desk.dialog(action);
        await expect(dialog).toBeVisible();
        if (action === 'workspaces') {
          for (const [name, count] of [
            ['本机工作空间', '2'], ['执行节点', '1'], ['空闲工作空间', '0'], ['离线工作空间', '—'],
          ]) {
            const metrics = dialog.getByRole('group', { name: `${name}整机资源`, exact: true });
            await expect(metrics.locator('.host-running-count')).toHaveText(`运行中 ${count}`);
            await expect(metrics).toHaveCSS('flex-wrap', 'wrap');
            expect(await metrics.evaluate((element) => element.scrollWidth)).toBe(
              await metrics.evaluate((element) => element.clientWidth),
            );
          }
          if (!showChild) await captureMainNodeList(page, info, `workspace-running-counts-${width}`);
          if (showChild && width === 390) {
            local.data.hist.prepare('UPDATE thread_turns SET status=? WHERE thread_id=?')
              .run('completed', ids.outside);
            await expect(dialog.getByRole('group', { name: '本机工作空间整机资源' })
              .locator('.host-running-count')).toHaveText('运行中 1');
          }
        }
        await desk.closeButton(action).tap();
        await expect(dialog).toBeHidden();
        await expect(activeMenu).toBeFocused();
      }
      const activeMenu = showChild ? childDetail.getByRole('button', { name: '任务台操作' }) : menu;
      await activeMenu.tap();
      await page.getByRole('button', { name: '系统设置', exact: true }).tap();
      const settings = page.getByRole('dialog', { name: '设置与访问管理', exact: true });
      await expect(settings.getByRole('button', { name: '退出登录' })).toBeInViewport({ ratio: 1 });
      await page.getByTitle('关闭设置').tap();
      await expect(settings).toBeHidden();
      await expect(page).toHaveURL(detailUrl);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    }
  });
}
