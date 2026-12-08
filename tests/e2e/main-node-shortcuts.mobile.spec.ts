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
  await expect(desk.trigger('usage')).toBeEnabled();
  await desk.screenshot(info, 'main-node-shortcuts-320px');

  for (const action of ['workspaces', 'usage', 'history', 'create'] as const) {
    const trigger = desk.trigger(action);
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
});
