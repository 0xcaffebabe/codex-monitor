import { appendExecutions, executionEvent, firstDispatch, recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('the Main Node homepage and workspace navigation stay reachable at 320 pixels', async ({
  page,
  signedIn,
  local,
  monitor,
}, info) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/');
  await expect(page).toHaveURL('/main-code');
  await expect(page.getByRole('heading', { name: '尚未配置 Main Node' })).toBeVisible();
  await page.getByRole('link', { name: '返回工作空间' }).tap();
  const { activityHeading, topbar, mainNodeShortcut, workspaceSelector } = signedIn.workspace;
  const menu = topbar.getByRole('button', { name: '打开菜单', exact: true });
  const refresh = topbar.getByRole('button', { name: '刷新数据', exact: true });
  await expect(activityHeading).toBeVisible();
  await expect(mainNodeShortcut).toHaveText('Main Node');
  for (const control of [menu, workspaceSelector, mainNodeShortcut, refresh]) {
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  expect((await mainNodeShortcut.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  const file = info.outputPath('main-node-topbar-mobile.png');
  await page.screenshot({ path: file, animations: 'disabled', scale: 'css' });
  await info.attach('main-node-topbar-mobile', { path: file, contentType: 'image/png' });

  await mainNodeShortcut.tap();
  await expect(page).toHaveURL(/\/main-node$/);
  await expect(page.getByRole('heading', { name: '尚未配置 Main Node' })).toBeVisible();
  await page.getByRole('link', { name: '返回工作空间' }).tap();
  await expect(activityHeading).toBeVisible();

  await page.goto(`/?workspace=${local.id}&session=${ids.modern}`);
  const create = topbar.getByRole('button', { name: '快速新建会话', exact: true });
  const manage = topbar.getByRole('button', { name: '管理工作空间', exact: true });
  for (const control of [menu, create, workspaceSelector, manage, mainNodeShortcut, refresh]) {
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  await mainNodeShortcut.tap();
  await expect(page).toHaveURL(/\/main-node$/);
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  await page.getByRole('button', { name: '任务台操作', exact: true }).tap();
  await signedIn.account.logOut();
  await page.goto('/login');
  await expect(signedIn.account.signInHeading).toBeVisible();
  await signedIn.account.logIn(monitor.credentials);
  await expect(page).toHaveURL('/main-code');

  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  const linkedList = overview.getByRole('region', { name: '主子会话列表' });
  const parent = linkedList.getByRole('button', { name: localTitle, exact: true });
  await expect(parent).toBeVisible();
  await expect(overview.getByRole('button', { name: '分屏', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(parent).toBeVisible();
  await page.goto('/');
  await expect(page).toHaveURL('/main-code');
  await expect(parent).toBeVisible();
  await page.goto('/main-node');
  await expect(parent).toBeVisible();

  const dock = page.getByRole('navigation', { name: '任务导航', exact: true });
  const sessions = dock.getByRole('button', { name: '会话', exact: true });
  await parent.tap();
  await expect(overview.getByRole('heading', { name: localTitle, exact: true })).toBeVisible();
  await expect(linkedList).toBeHidden();
  await overview.getByRole('button', { name: '会话', exact: true }).tap();
  await expect(parent).toBeFocused();
  await expect(page).toHaveURL('/main-node');

  const exit = overview.getByRole('button', { name: '退出全览', exact: true });
  await exit.tap();
  await expect(page).toHaveURL('/main-node?overview=0');
  const list = page.getByRole('region', { name: '主会话列表', exact: true });
  await list.getByRole('link', { name: localTitle, exact: true }).tap();
  await expect(signedIn.session.heading(localTitle)).toBeVisible();
  await sessions.tap();
  await expect(page).toHaveURL('/main-node?overview=0');
  await expect(list.getByRole('button', { name: '全览', exact: true })).toBeVisible();
  await expect(overview).toBeHidden();

  await page.goto('/main-node?overview=1');
  await expect(parent).toBeVisible();
  await exit.tap();
  await expect(page).toHaveURL('/main-node?overview=0');
  await expect(list).toBeVisible();
});

for (const viewport of [
  { width: 320, height: 720 },
  { width: 390, height: 844 },
]) {
  test(`Main Node keeps its timeline and drafts through execution sheets at ${viewport.width} pixels`, async ({
    page,
    signedIn: _signedIn,
    local,
    monitor,
  }, info) => {
    const target = await monitor.addWorkspace('执行节点', '窄屏检查任务');
    target.data.append('这是执行节点的会话内容');
    const created = executionEvent(target.id);
    recordFixtureDispatch(monitor.service,
      { workspaceId: local.id, sessionId: ids.modern, turnId: 'turn-1' },
      { workspaceId: target.id, sessionId: ids.modern, turnId: 'turn-1' },
      created.payload.item.arguments.requestId);
    appendExecutions(
      local.data.home,
      ids.modern,
      created,
      executionEvent(target.id, { target: ids.archived, at: firstDispatch + 1000 }),
      executionEvent(target.id, { target: ids.legacy, at: firstDispatch + 2000 }),
      executionEvent(local.id, { target: ids.legacy, at: firstDispatch + 3000 }),
      executionEvent(target.id, { tool: 'append' }),
      ...Array.from({ length: 8 }, (_, index) =>
        executionEvent(`retired-${index}`, { at: firstDispatch - index - 1 }),
      ),
    );
    await page.setViewportSize(viewport);
    await page.goto('/main-node?overview=0');
    const desk = new MainNodeShortcutsPage(page);
    await desk.setMainProject(local.id);
    await page.reload();
    const list = page.getByRole('region', { name: '主会话列表' });
    const source = list.getByRole('link', { name: localTitle, exact: true });
    await expect(source).toBeInViewport({ ratio: 1 });
    expect((await source.boundingBox())!.y).toBeLessThan(330);
    await expect(source).toHaveAccessibleDescription(/12 条执行记录/);
    await desk.screenshot(info, 'main-node-mobile');
    const listRequest = (url: URL) =>
      /^\/api\/main-node\/[^/]+\/sessions$/.test(url.pathname) && url.searchParams.has('q');
    if (viewport.width === 390) {
      const sessionLink = (await source.getAttribute('href'))!;
      await page.route(listRequest, (route) => route.fulfill({ json: { sessions: [], total: 0 } }));
      await page.goto(sessionLink);
    } else {
      await source.tap();
    }
    const selectedUrl = page.url();
    await expect(list).toBeHidden();
    await expect(desk.heading).toBeHidden();
    await expect(page.getByRole('group', { name: 'Main Node 工作空间和项目' })).toBeHidden();
    const detail = page.getByRole('region', { name: '会话详情', exact: true });
    await expect(detail.getByRole('heading', { name: localTitle, exact: true })).toBeVisible();
    const input = detail.getByRole('textbox', { name: '发送给 Codex 的消息' });
    await expect(input).toBeInViewport();
    await input.fill('窄屏主会话草稿');
    const dock = page.getByRole('navigation', { name: '任务导航' });
    const toolbar = dock.getByRole('button', { name: '子会话', exact: true });
    await expect(detail.getByRole('button', { name: '子会话', exact: true })).toHaveCount(0);
    const back = detail.getByRole('button', { name: '返回会话列表' });
    await expect(toolbar).toHaveAccessibleDescription('12 条执行记录');
    if (viewport.width === 390) await page.unroute(listRequest);
    for (const control of [toolbar, back]) {
      await expect(control).toBeInViewport({ ratio: 1 });
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    const buttons = dock.getByRole('button');
    await expect(buttons).toHaveCount(3);
    const boxes = await buttons.evaluateAll((elements) => elements.map((el) => el.getBoundingClientRect().toJSON()));
    expect(boxes.map(({ y }) => y)).toEqual([boxes[0].y, boxes[0].y, boxes[0].y]);
    expect(boxes[2].right).toBeLessThanOrEqual(viewport.width);
    expect(boxes[2].x).toBeGreaterThanOrEqual(boxes[1].right);
    const timeline = detail.locator('.timeline-scroll');
    const before = (await timeline.boundingBox())!;
    expect(before.y).toBeLessThan(160);
    expect(before.height).toBeGreaterThan(300);
    await desk.screenshot(info, 'main-node-session-mobile');

    const records = page.getByRole('dialog', { name: '执行记录', exact: true });
    await expect(records).toBeHidden();
    await toolbar.tap();
    const expandedEntry = page.locator('.main-node-children-trigger');
    await expect(expandedEntry).toHaveAttribute('aria-expanded', 'true');
    await expect(records).toHaveAccessibleDescription('12 条执行记录');
    await expect(records.getByRole('listitem')).toHaveCount(10);
    await records.getByRole('button', { name: '下一页' }).tap();
    await expect(records.getByRole('listitem')).toHaveCount(2);
    await expect(records).toHaveAccessibleDescription('12 条执行记录');
    await expect(expandedEntry.locator('.main-node-execution-count')).toHaveText('12');
    await records.getByRole('button', { name: '上一页' }).tap();
    const card = records.getByRole('listitem').filter({ hasText: '窄屏检查任务' });
    const record = card.getByRole('button', { name: '窄屏检查任务' });
    await expect(record).toBeVisible();
    const recordsBody = records.locator('.main-node-records-body');
    expect(
      await recordsBody.evaluate((element) => element.scrollHeight > element.clientHeight),
    ).toBe(true);
    await card.scrollIntoViewIfNeeded();
    await expect(record).toBeInViewport({ ratio: 1 });
    expect((await record.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const activity = card.locator('.main-node-record-status time');
    const preview = card.locator('.main-node-record-preview');
    const delivery = card.locator('.main-node-record-delivery time');
    await expect(preview).toHaveText('这是执行节点的会话内容');
    await expect(activity).toHaveText('刚刚');
    await expect(activity).toHaveAttribute('title', /^最后活跃于 /);
    await expect(card.getByText('投递 2 次')).toBeVisible();
    await expect(delivery).toHaveText(/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/);
    await expect(delivery).toHaveAttribute('datetime', new Date(firstDispatch).toISOString());
    await expect(activity).toBeInViewport({ ratio: 1 });
    await expect(delivery).toBeInViewport({ ratio: 1 });
    const activityBox = (await activity.boundingBox())!;
    const statusBox = (await card.getByText('进行中', { exact: true }).boundingBox())!;
    expect(activityBox.x).toBeGreaterThan(statusBox.x + statusBox.width);
    expect(activityBox.y + activityBox.height / 2).toBeCloseTo(statusBox.y + statusBox.height / 2, 0);
    expect(await timeline.boundingBox()).toEqual(before);
    await desk.screenshot(info, 'main-node-execution-records-mobile');
    await record.tap();
    const execution = page.getByRole('dialog', { name: '执行会话详情', exact: true });
    await expect(execution.getByRole('heading', { name: '窄屏检查任务' })).toBeVisible();
    await expect(execution.getByText('这是执行节点的会话内容')).toBeVisible();
    await expect(page).toHaveURL(selectedUrl);
    const closeExecution = execution.getByRole('button', { name: '关闭执行会话详情' });
    await expect(closeExecution).toBeInViewport({ ratio: 1 });
    expect((await closeExecution.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const targetEditor = execution.getByRole('textbox', { name: '发送给 Codex 的消息' });
    await expect(targetEditor).toBeInViewport();
    await targetEditor.fill('窄屏发给执行会话');
    const targetSend = execution.getByRole('button', { name: '追加消息', exact: true });
    await expect(targetSend).toBeInViewport({ ratio: 0.9 });
    await targetSend.tap();
    await expect(execution.getByText('测试回复：窄屏发给执行会话')).toBeVisible();
    expect(target.control.sends).toBe(1);
    expect(local.control.sends).toBe(0);
    await desk.screenshot(info, 'main-node-execution-detail-mobile');
    await closeExecution.tap();
    await expect(execution).toBeHidden();
    await expect(record).toBeFocused();
    await expect(preview).toHaveText('测试回复：窄屏发给执行会话');
    const closeRecords = records.getByRole('button', { name: '关闭执行记录' });
    await expect(closeRecords).toBeInViewport({ ratio: 1 });
    expect((await closeRecords.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await closeRecords.tap();
    await expect(records).toBeHidden();
    await expect(toolbar).toBeFocused();
    await expect(page).toHaveURL(selectedUrl);
    await expect(input).toHaveValue('窄屏主会话草稿');
    const send = detail.getByRole('button', { name: /^(发送消息|追加消息)$/ });
    await expect(send).toBeInViewport({ ratio: 0.9 });
    await send.tap();
    await expect(detail.getByText('测试回复：窄屏主会话草稿')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
    await back.tap();
    await expect(source).toBeVisible();
    await list.getByRole('link', { name: '检查旧版本会话解析', exact: true }).tap();
    await expect(toolbar).toHaveAccessibleDescription('0 条执行记录');
    await toolbar.tap();
    await expect(records.getByText('此主会话暂无已确认的执行记录。')).toBeVisible();
    await records.getByRole('button', { name: '关闭执行记录' }).tap();
    await expect(toolbar).toBeFocused();
    await back.tap();

    await page.getByRole('button', { name: '新建会话', exact: true }).tap();
    await desk.startMainSession.tap();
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
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
  });
}
