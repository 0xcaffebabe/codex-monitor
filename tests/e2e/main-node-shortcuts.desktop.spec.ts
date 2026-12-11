import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ids } from '../fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('the configured Main Node desktop header keeps one row and its actions reachable', async ({
  page,
  signedIn,
  monitor,
}, info) => {
  const name = '用于验证单行标题的工作空间名称'.repeat(4);
  const source = await monitor.addWorkspace(name, '测试桌面任务台项目');
  const desk = new MainNodeShortcutsPage(page);
  await page.goto('/main-node?overview=0');
  await desk.setMainProject(source.id);
  const header = page.locator('.main-node-header');
  const target = header.getByRole('group', { name: 'Main Node 工作空间和项目' });
  const settings = header.getByRole('button', { name: '系统设置', exact: true });
  const logout = header.getByRole('button', { name: '退出登录', exact: true });
  const menu = header.getByRole('button', { name: '任务台操作', exact: true });
  const history = desk.trigger('history');
  for (const width of [1440, 900, 761]) {
    await page.setViewportSize({ width, height: 1000 });
    const actions = width > 1100 ? [history, settings] : [menu];
    await expect(logout).toHaveCount(0);
    const controls = [
      header.getByRole('link', { name: '返回工作空间' }),
      target.getByText('在线', { exact: true }),
      desk.trigger('create'),
      desk.trigger('workspaces'),
      desk.trigger('usage'),
      ...actions,
    ];
    await expect(target).toContainText(name);
    await expect(desk.trigger('create')).toHaveCount(1);
    expect((await header.boundingBox())!.height).toBeLessThanOrEqual(52);
    const headerBox = (await header.boundingBox())!;
    for (const control of controls) {
      await expect(control).toBeInViewport({ ratio: 1 });
      const box = (await control.boundingBox())!;
      expect(Math.abs(box.y + box.height / 2 - (headerBox.y + headerBox.height / 2))).toBeLessThan(
        2,
      );
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    if (width === 900) await desk.screenshot(info, 'main-node-header-900');
  }

  for (const action of ['workspaces', 'usage'] as const) {
    await desk.trigger(action).click();
    await expect(desk.dialog(action)).toBeVisible();
    await desk.closeButton(action).click();
  }
  await menu.click();
  await history.click();
  await expect(desk.dialog('history')).toBeVisible();
  await desk.closeButton('history').click();
  await desk.trigger('create').click();
  await expect(desk.startMainSession).toBeVisible();
  await page.getByRole('button', { name: '选择项目新建', exact: true }).click();
  await expect(desk.dialog('create')).toBeVisible();
  await desk.closeButton('create').click();
  await menu.click();
  await expect(logout).toHaveCount(0);
  await settings.click();
  const dialog = page.getByRole('dialog', { name: '设置与访问管理' });
  await expect(dialog.getByRole('button', { name: '退出登录' })).toBeInViewport({ ratio: 1 });
  const revoked = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/auth/logout' && response.request().method() === 'POST',
  );
  await signedIn.account.logOut();
  expect((await revoked).ok()).toBe(true);
  await expect(signedIn.account.signInHeading).toBeVisible();
});

test('Main Node manages workspaces and opens usage without a configured project', async ({
  page,
  signedIn,
  monitor,
  local,
}, info) => {
  const remote = await monitor.addWorkspace('远程节点', '远程用量会话');
  const desk = new MainNodeShortcutsPage(page);
  await page.goto('/main-code');
  await expect(page.getByRole('heading', { name: '尚未配置 Main Node' })).toBeVisible();

  const manage = desk.trigger('workspaces');
  const manager = desk.dialog('workspaces');
  await manage.click();
  const row = manager.getByRole('article').filter({ hasText: '远程节点' });
  await expect(row.getByText('在线', { exact: true })).toBeVisible();
  await row.getByLabel('远程节点的新名称').fill('远程统计节点');
  await row.getByRole('button', { name: '保存名称' }).click();
  await expect(manager.getByText('远程统计节点', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(manager).toBeHidden();
  await expect(manage).toBeFocused();
  await expect(page).toHaveURL('/main-code');

  const usage = desk.dialog('usage');
  const workspace = usage.getByLabel('统计工作空间');
  const requestLog = usage.getByRole('region', { name: '请求日志' });
  const remoteSession = requestLog.getByRole('button', { name: '远程用量会话', exact: true });
  await desk.trigger('usage').click();
  await workspace.selectOption(local.id);
  await expect(requestLog.getByRole('button', { name: localTitle, exact: true })).toBeVisible();
  await workspace.selectOption({ label: '远程统计节点' });
  await expect(remoteSession).toBeVisible();
  await expect(usage.getByRole('button', { name: 'Sub2API', exact: true })).toBeVisible();
  await desk.screenshot(info, 'main-node-usage');
  await desk.closeButton('usage').click();
  await expect(usage).toBeHidden();
  await expect(desk.trigger('usage')).toBeFocused();
  await expect(page).toHaveURL('/main-code');

  await desk.trigger('usage').click();
  await workspace.selectOption(remote.id);
  await remoteSession.click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/' &&
      url.searchParams.get('workspace') === remote.id &&
      url.searchParams.get('session') === ids.modern,
  );
  await expect(signedIn.session.heading('远程用量会话')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL('/main-code');
  await expect(usage).toBeHidden();
  await expect(desk.heading).toBeVisible();
});

test('Main Node creates and continues sessions in the chosen workspace and keeps its fixed project', async ({
  page,
  signedIn,
  monitor,
  local,
}, info) => {
  const name = '远程操作节点';
  const title = '远程历史会话';
  const remote = await monitor.addWorkspace(name, title);
  remote.data.hist
    .prepare("UPDATE thread_turns SET status='completed',completed_at=? WHERE thread_id=?")
    .run(Math.floor(Date.now() / 1000), ids.modern);
  const disconnected = await monitor.addWorkspace('离线节点', '离线会话');
  await disconnected.stop();
  const alternate = {
    id: randomUUID(),
    name: 'release-project',
    path: path.join(remote.data.root, 'release-project'),
  };
  await mkdir(alternate.path);
  const projects = await remote.control.projects();
  remote.control.projects = async () => [...projects, alternate];

  const desk = new MainNodeShortcutsPage(page);
  await page.goto('/main-node?overview=0');
  await desk.setMainProject(local.id);
  await expect(desk.trigger('create')).toHaveCount(1);
  await expect(desk.startMainSession).toBeHidden();
  await expect(page.getByRole('link', { name: localTitle })).toBeVisible();
  await expect(desk.trigger('usage')).toBeEnabled();
  await desk.screenshot(info, 'main-node-shortcuts-desktop');

  const create = desk.dialog('create');
  const editor = create.getByRole('textbox', { name: '发送给 Codex 的消息' });
  const project = create.getByRole('radio', { name: alternate.name, exact: true });
  const first = '从任务台启动远程发布项目';
  await desk.openProjectSession();
  await expect(create.getByRole('tab', { name: '本机工作空间' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(create.getByRole('tab', { name: /离线节点/ })).toBeDisabled();
  await create.getByRole('tab', { name }).click();
  await project.check();
  await editor.fill(first);
  await desk.closeButton('create').click();
  await expect(create).toBeHidden();
  await expect(desk.trigger('create')).toBeFocused();
  await expect(page).toHaveURL('/main-node?overview=0');

  await desk.openProjectSession();
  await expect(project).toBeChecked();
  await expect(editor).toHaveValue(first);
  await desk.screenshot(info, 'main-node-new-session');
  await create.getByRole('button', { name: '创建并发送' }).click();
  await expect(signedIn.session.message('测试回复：' + first)).toBeVisible();
  await expect(page).toHaveURL(
    (url) => url.pathname === '/' && url.searchParams.get('workspace') === remote.id,
  );
  const createdId = signedIn.session.currentId()!;
  expect(remote.data.state.prepare('SELECT cwd FROM threads WHERE id=?').get(createdId)?.cwd).toBe(
    alternate.path,
  );
  expect(remote.control.creates).toBe(1);
  expect(local.control.creates).toBe(0);
  await page.goBack();
  await expect(create).toBeHidden();
  await expect(desk.heading).toBeVisible();

  const history = desk.dialog('history');
  await desk.trigger('history').click();
  await history.getByLabel('历史会话工作空间').selectOption(remote.id);
  const search = history.getByRole('textbox', { name: '搜索历史会话' });
  await expect(search).toBeVisible();
  await search.fill(title);
  await history.getByRole('button', { name: `继续会话 ${title}（${name}）` }).click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/' &&
      url.searchParams.get('workspace') === remote.id &&
      url.searchParams.get('session') === ids.modern,
  );
  await expect(signedIn.session.heading(title)).toBeVisible();
  await signedIn.session.writeDraft('继续处理远程历史会话');
  await signedIn.session.draft.press('Enter');
  await expect(signedIn.session.message('测试回复：继续处理远程历史会话')).toBeVisible();
  expect(remote.control.sends).toBe(2);
  expect(local.control.sends).toBe(0);

  await page.goBack();
  await expect(history).toBeHidden();
  await desk.openMainSession();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/main-node' &&
      url.searchParams.get('workspace') === local.id &&
      url.searchParams.get('view') === 'new',
  );
  const main = page.getByRole('region', { name: '新建主会话' });
  await expect(main.getByRole('textbox', { name: '发送给 Codex 的消息' })).toBeEmpty();
  await expect(main.getByRole('tablist')).toHaveCount(0);
});

test('Main Node and overview keep administrative actions out of the viewer shortcuts', async ({
  page,
  app,
  monitor,
  local,
}) => {
  const setup = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/auth/setup' && response.ok(),
  );
  const viewer = { username: 'viewer', password: randomUUID() };
  await app.account.setUpOwner(monitor.setupKey, monitor.credentials, '/main-node');
  const { token } = (await (await setup).json()) as { token: string };
  await expect(
    await page.request.post('/api/users', {
      headers: { Authorization: `Bearer ${token}` },
      data: { ...viewer, role: 'viewer' },
    }),
  ).toBeOK();
  const desk = new MainNodeShortcutsPage(page);
  await expect(desk.heading).toBeVisible();
  await app.account.logOut();
  await app.account.logIn(viewer);
  await expect(desk.heading).toBeVisible();
  await expect(desk.toolbar.getByRole('button')).toHaveText(['用量统计', '系统设置']);
  await expect(desk.startMainSession).toHaveCount(0);
  await desk.trigger('usage').click();
  const usage = desk.dialog('usage');
  await expect(usage.getByRole('button', { name: localTitle, exact: true })).toBeVisible();
  await expect(usage.getByRole('button', { name: 'Sub2API', exact: true })).toHaveCount(0);
  await desk.closeButton('usage').click();
  await expect(page).toHaveURL(/\/main-node$/);

  await page.goto(`/overview?workspace=${local.id}`);
  const overview = page.getByRole('dialog', { name: '任务全览' });
  await expect(overview).toBeVisible();
  await expect(overview.getByRole('button', { name: '工作空间', exact: true })).toHaveCount(0);
  await expect(overview.getByRole('button', { name: '新建会话', exact: true })).toHaveCount(0);
  await overview.getByRole('button', { name: '更多全览操作' }).click();
  await expect(overview.getByRole('button', { name: '继续历史会话', exact: true })).toHaveCount(0);
  await overview.getByRole('button', { name: '用量统计', exact: true }).click();
  await expect(usage.getByRole('button', { name: localTitle, exact: true })).toBeVisible();
  await expect(usage.getByRole('button', { name: 'Sub2API', exact: true })).toHaveCount(0);
});
