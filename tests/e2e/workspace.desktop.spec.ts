import { appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Locator } from '@playwright/test';
import type { AttentionSnapshot } from '../../src/attention-types.js';
import { ids } from '../fixture.js';
import { expect, localTitle, test } from './monitor.js';

async function openOverviewPaneActions(pane: Locator) {
  await pane.getByRole('button', { name: '更多会话操作' }).click();
  return pane.getByRole('dialog', { name: '更多会话操作' });
}

async function openOverviewEditor(pane: Locator) {
  await pane.getByRole('button', { name: /^(追加|发送)消息$/ }).click();
  const editor = pane.locator('dialog.overview-compose-dialog');
  await expect(editor).toBeVisible();
  return editor;
}

async function saveOverviewDraft(pane: Locator, text: string) {
  const editor = await openOverviewEditor(pane);
  await editor.getByRole('textbox').fill(text);
  await editor.getByRole('button', { name: '收起消息编辑器' }).click();
}

async function expectOverviewDraft(pane: Locator, text: string) {
  const editor = await openOverviewEditor(pane);
  await expect(editor.getByRole('textbox')).toHaveValue(text);
  await editor.getByRole('button', { name: '收起消息编辑器' }).click();
}

test('the desktop dock stays fixed on usage and opens a running session across workspaces', async ({
  signedIn: { browserPage: page, session, usage, workspace },
  monitor,
}) => {
  const remoteName = '运行中的远程工作空间';
  const remoteTitle = '正在处理远程会话';
  const remote = await monitor.addWorkspace(remoteName, remoteTitle);
  const viewport = { width: 1440, height: 720 };
  await page.setViewportSize(viewport);
  await usage.open();

  const dock = page.getByRole('navigation', { name: '会话快捷入口' });
  const trigger = dock.getByRole('button', { name: '查看运行中的会话' });
  const dialog = page.getByRole('dialog', { name: '运行中的会话' });
  await expect(trigger).toHaveText('2');
  const bounds = (await trigger.boundingBox())!;
  const dashboard = page.locator('.usage-dashboard');
  const dashboardBounds = (await dashboard.boundingBox())!;
  expect(dashboardBounds.x + dashboardBounds.width).toBe(viewport.width);
  expect(viewport.width - bounds.x - bounds.width).toBeLessThan(16);
  await dashboard.evaluate((element) => (element.scrollTop = element.scrollHeight));
  await expect.poll(() => dashboard.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await trigger.boundingBox()).toEqual(bounds);

  await trigger.click();
  await expect(dialog.getByRole('button', { name: new RegExp(localTitle) })).toBeVisible();
  const dialogBounds = (await dialog.boundingBox())!;
  expect(dialogBounds.x + dialogBounds.width).toBeLessThan(bounds.x);
  const close = dialog.getByRole('button', { name: '关闭运行中列表' });
  const closeBounds = (await close.boundingBox())!;
  expect(closeBounds.y - dialogBounds.y).toBeLessThanOrEqual(10);
  expect(
    dialogBounds.x + dialogBounds.width - closeBounds.x - closeBounds.width,
  ).toBeLessThanOrEqual(16);
  const remoteSession = dialog.getByRole('button', { name: new RegExp(remoteTitle) });
  await expect(remoteSession).toContainText(remoteName);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.click();
  await close.click();
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.click();
  await remoteSession.click();
  await expect(dialog).toBeHidden();
  await expect(workspace.workspaceSelector).toHaveValue(remote.id);
  await expect(session.heading(remoteTitle)).toBeVisible();
  await trigger.click();
  await expect(remoteSession).toHaveAttribute('aria-current', 'page');
});

test('the desktop running dialog shows sessions absent from a successful activity response', async ({
  signedIn: { browserPage: page, session, workspace },
  monitor,
}) => {
  const remoteName = '远程运行工作空间';
  const remoteTitle = '已进入运行状态的远程会话';
  const remote = await monitor.addWorkspace(remoteName, remoteTitle);
  const activityPath = `/api/workspaces/${remote.id}/sessions/attention`;
  await page.route(
    (url) => url.pathname === activityPath,
    async (route) => {
      const response = await route.fetch();
      const snapshot: AttentionSnapshot = await response.json();
      snapshot.running = [];
      snapshot.counts.running = 0;
      await route.fulfill({ response, json: snapshot });
    },
  );

  try {
    const activity = page.waitForResponse(
      (response) => new URL(response.url()).pathname === activityPath && response.ok(),
    );
    await workspace.openSession(localTitle);
    await expect(session.heading(localTitle)).toBeVisible();
    await expect(workspace.sessionRow(remoteTitle)).toBeVisible();
    await activity;

    await page.getByRole('button', { name: '查看运行中的会话' }).click();
    const dialog = page.getByRole('dialog', { name: '运行中的会话' });
    const remoteRow = dialog.getByRole('button', { name: new RegExp(remoteTitle) });
    await expect(remoteRow).toBeInViewport({ timeout: 4000 });
    await expect(remoteRow).toContainText(remoteName);
    await expect(dialog.getByRole('status')).toHaveCount(0);
    await remoteRow.click();
    await expect(dialog).toBeHidden();
    await expect(workspace.workspaceSelector).toHaveValue(remote.id);
    await expect(session.heading(remoteTitle)).toBeVisible();
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('overview shortcuts open usage and workspace management over an expanded session', async ({
  signedIn: { browserPage: page },
  monitor,
}) => {
  const remoteName = '远程工作空间';
  const remoteTitle = '远程会话';
  const remote = await monitor.addWorkspace(remoteName, remoteTitle);
  await page.goto('/overview?workspace=local&view=all');
  const overviewUrl = page.url();
  const overview = page.getByRole('dialog', { name: '任务全览' });
  const pane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}` });
  const remotePane = overview.getByRole('region', { name: `${remoteName} · ${remoteTitle}` });
  await overview.getByRole('button', { name: '切换到分屏' }).click();
  await expect(remotePane).toBeVisible();
  await (await openOverviewPaneActions(pane)).getByRole('button', { name: '放大此会话' }).click();
  const more = overview.getByRole('button', { name: '更多全览操作' });
  const usageTrigger = overview.getByRole('button', { name: '用量统计', exact: true });
  const usage = page.getByRole('dialog', { name: '用量统计', exact: true });
  const tokens = usage.locator('.usage-stat').filter({ hasText: '消耗 Tokens' }).locator('strong');
  const workspaceSelect = usage.getByLabel('统计工作空间');
  const range = usage.getByLabel('统计时间范围');

  await more.click();
  await usageTrigger.click();
  await expect(workspaceSelect).toHaveValue('local');
  await expect(tokens).toHaveText(/^\d/);
  await expect(usage.getByRole('button', { name: localTitle, exact: true })).toBeVisible();
  await range.selectOption('7d');
  await usage.getByLabel('筛选用量模型').selectOption('gpt-6.1-sol');
  await workspaceSelect.selectOption(remote.id);
  await expect(range).toHaveValue('7d');
  await expect(usage.getByLabel('筛选用量模型')).toHaveValue('');
  await expect(usage.getByRole('button', { name: remoteTitle, exact: true })).toBeVisible();
  await expect(usage.getByRole('button', { name: localTitle, exact: true })).toHaveCount(0);
  await expect(tokens).toHaveText(/^\d/);
  await page.keyboard.press('Escape');
  await expect(usage).toBeHidden();
  await expect(more).toBeFocused();
  await expect(remotePane).toBeHidden();
  await expect(page).toHaveURL(overviewUrl);

  const workspaceTrigger = overview.getByRole('button', { name: '工作空间', exact: true });
  const manager = page.getByRole('dialog', { name: '管理工作空间' });
  await workspaceTrigger.click();
  for (const name of ['本机工作空间', remoteName]) {
    const row = manager.getByRole('article').filter({ hasText: name });
    await expect(row.getByText('在线', { exact: true })).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await expect(manager).toBeHidden();
  await expect(workspaceTrigger).toBeFocused();
  await expect(remotePane).toBeHidden();
  await expect(page).toHaveURL(overviewUrl);

  await page.setViewportSize({ width: 390, height: 844 });
  await more.click();
  await usageTrigger.click();
  await expect(tokens).toHaveText(/^\d/);
  await usage.getByRole('button', { name: '关闭用量统计' }).click();
  await workspaceTrigger.click();
  await manager.getByRole('button', { name: '关闭工作空间管理' }).click();
  await expect(remotePane).toBeHidden();

  await more.click();
  await usageTrigger.click();
  await workspaceSelect.selectOption(remote.id);
  await usage.getByRole('button', { name: remoteTitle, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`workspace=${remote.id}.*session=${ids.modern}`));
  await expect(page.getByRole('heading', { name: remoteTitle, exact: true })).toBeVisible();
});

test('the overview opens session information and usage for the selected pane', async ({
  signedIn: { browserPage: page },
  monitor,
}) => {
  const remoteName = '远程会话信息工作空间';
  const remoteTitle = '远程会话信息测试';
  const remote = await monitor.addWorkspace(remoteName, remoteTitle);
  await appendFile(
    path.join(remote.data.home, 'sessions', `rollout-${ids.modern}.jsonl`),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.1-sol', effort: 'xhigh' } }) + '\n',
  );
  await page.goto('/overview?workspace=local&view=all');
  const overviewUrl = page.url();
  const overview = page.getByRole('dialog', { name: '任务全览' });
  const remotePane = overview.getByRole('region', { name: `${remoteName} · ${remoteTitle}` });
  const remoteTrigger = remotePane.getByRole('button', { name: '更多会话操作' });
  const info = page.getByRole('dialog', { name: '会话信息' });
  const usage = info.getByRole('button', { name: /会话用量/ });
  const effort = info.locator('dl > div').filter({ hasText: '思考级别' }).locator('dd');

  await overview.getByRole('button', { name: '切换到分屏' }).click();
  await (await openOverviewPaneActions(remotePane)).getByRole('button', { name: '放大此会话' }).click();
  const usageResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname.endsWith('/usage') && url.searchParams.get('session') === ids.modern;
  });
  await (await openOverviewPaneActions(remotePane)).getByRole('button', { name: '会话信息' }).click();
  expect(new URL((await usageResponse).url()).pathname).toBe(`/api/workspaces/${remote.id}/usage`);
  await expect(info.locator('.detail-full-title')).toHaveText(remoteTitle);
  await expect(info.getByText(remoteName, { exact: true })).toBeVisible();
  await expect(info.getByText(ids.modern, { exact: true })).toBeVisible();
  await expect(effort).toHaveText('更高（xhigh）');
  await expect(info.getByText('最后活跃', { exact: true })).toBeVisible();
  await expect(info.getByText('上下文压缩', { exact: true })).toBeVisible();
  await expect(usage).toContainText('tokens');
  await usage.click();
  await expect(info.getByText('模型请求')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(info).toBeHidden();
  await expect(remoteTrigger).toBeFocused();
  await expect(page).toHaveURL(overviewUrl);

  await (await openOverviewPaneActions(remotePane)).getByRole('button', { name: '恢复分屏' }).click();
  const localPane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}` });
  await (await openOverviewPaneActions(localPane)).getByRole('button', { name: '会话信息' }).click();
  await expect(info.locator('.detail-full-title')).toHaveText(localTitle);
  await expect(effort).toHaveText('未知');
  await expect(info.getByText('本机工作空间', { exact: true })).toBeVisible();
  await info.getByRole('button', { name: '关闭会话信息' }).click();
  await expect(info).toBeHidden();
  await expect(overview).toBeVisible();
  await expect(page).toHaveURL(overviewUrl);
});

test('the overview previews linked files from the workspace of each pane', async ({
  signedIn: { browserPage: page },
  monitor,
  local,
}) => {
  const remoteName = '远程文件工作空间';
  const remoteTitle = '预览会话文件';
  const remote = await monitor.addWorkspace(remoteName, remoteTitle);
  const filename = 'overview-preview.txt';
  const message = `查看[结果日志](<../${filename}#L2>)或[网页](https://example.com/docs)。`;
  await writeFile(path.join(local.data.root, filename), '第一行\n本机文件内容\n');
  await writeFile(path.join(remote.data.root, filename), '第一行\n远程文件内容\n');
  local.data.append(message);
  remote.data.append(message);

  await page.goto('/overview?workspace=local&view=all');
  const overviewUrl = page.url();
  const overview = page.getByRole('dialog', { name: '任务全览' });
  const remotePane = overview.getByRole('region', { name: `${remoteName} · ${remoteTitle}` });
  const preview = page.getByRole('dialog', { name: '文件预览' });
  const targetLine = preview.locator('[data-target-line]');

  await overview.getByRole('button', { name: '切换到分屏' }).click();
  await (await openOverviewPaneActions(remotePane)).getByRole('button', { name: '放大此会话' }).click();
  await expect(remotePane.getByRole('link', { name: '网页' })).toHaveAttribute(
    'href',
    'https://example.com/docs',
  );
  const remoteLink = remotePane.getByRole('button', { name: '结果日志' });
  await remoteLink.click();
  await expect(preview.getByRole('heading', { name: filename })).toBeVisible();
  await expect(preview).toContainText(`${remoteName} · 第 2 行`);
  await expect(targetLine).toContainText('远程文件内容');
  await expect(targetLine).toHaveClass(/highlighted/);
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await expect(remoteLink).toBeFocused();
  await expect(page).toHaveURL(overviewUrl);

  await (await openOverviewPaneActions(remotePane)).getByRole('button', { name: '恢复分屏' }).click();
  const localPane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}` });
  await localPane.getByRole('button', { name: '结果日志' }).click();
  await expect(targetLine).toContainText('本机文件内容');
  await preview.getByRole('button', { name: '关闭文件预览' }).click();
  await expect(preview).toBeHidden();
  await expect(overview).toBeVisible();
  await expect(page).toHaveURL(overviewUrl);
});

test('the overview URL survives reload and follows browser navigation', async ({
  signedIn: { browserPage: page, usage },
  context,
}) => {
  await usage.open();
  await expect(page.locator('.usage-dashboard')).toBeVisible();
  const dashboardUrl = page.url();
  const trigger = page.getByRole('button', { name: '查看运行中的会话' });
  const overview = page.getByRole('dialog', { name: '任务全览' });
  const pane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}` });
  await trigger.click();
  await page.getByRole('button', { name: '全览', exact: true }).click();
  await expect(page).toHaveURL(/\/overview\?/);
  await expect(pane).toBeVisible();

  await page.reload();
  await expect(page).toHaveURL(/\/overview\?/);
  await expect(pane).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(dashboardUrl);
  await expect(overview).toBeHidden();
  await expect(page.locator('.usage-dashboard')).toBeVisible();
  await page.goForward();
  await expect(pane).toBeVisible();
  await overview.getByRole('button', { name: '退出全览' }).click();
  await expect(page).toHaveURL(dashboardUrl);

  const direct = await context.newPage();
  await direct.setViewportSize({ width: 390, height: 844 });
  await direct.goto(new URL('/overview', page.url()).href);
  const directOverview = direct.getByRole('dialog', { name: '任务全览' });
  const directPane = directOverview.getByRole('region', { name: `本机工作空间 · ${localTitle}` });
  await expect(directPane).toBeVisible();
  await (await openOverviewPaneActions(directPane)).getByRole('button', { name: '展开对话目录' }).click();
  const mobileOutline = directOverview.getByRole('complementary', { name: '对话目录' });
  await expect(mobileOutline.getByRole('button', { name: '定位第 1 次提问' })).toBeVisible();
  await direct.keyboard.press('Escape');
  await expect(mobileOutline).toBeHidden();
  await expect(directPane.getByRole('button', { name: '更多会话操作' })).toBeFocused();
  await expect(directOverview).toBeVisible();
  await direct.reload();
  await expect(directPane).toBeVisible();
  await (await openOverviewPaneActions(directPane)).getByRole('button', { name: '打开会话详情' }).click();
  await expect(direct).toHaveURL(/\/\?[^#]*session=/);
  await expect(directOverview).toBeHidden();
  await expect(direct.getByRole('heading', { name: localTitle, exact: true })).toBeVisible();
  await direct.goBack();
  await expect(directPane).toBeVisible();
  await directOverview.getByRole('button', { name: '退出全览' }).click();
  await expect(direct).toHaveURL(/\/\?workspace=/);
  await expect(directOverview).toBeHidden();
});

test('scrolling up in the overview loads earlier messages and keeps the viewport in place', async ({
  signedIn: { browserPage: page },
  local,
}) => {
  const message = (n: number) => `全览分页消息 ${String(n).padStart(3, '0')}`;
  for (let n = 1; n <= 100; n++) local.data.append(message(n));

  await page.getByRole('button', { name: '查看运行中的会话' }).click();
  await page.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览' });
  const output = overview
    .getByRole('region', { name: `本机工作空间 · ${localTitle}` })
    .getByRole('region', { name: '会话时间线' });
  await expect(output.getByText(message(100))).toBeInViewport();
  await expect(output.getByText(message(21))).toHaveCount(0);

  const anchor = output.locator('.message').filter({ hasText: message(61) });
  const offset = await anchor.evaluate((element) => {
    const output = element.closest('.timeline-scroll')!;
    output.scrollTop = 0;
    return element.getBoundingClientRect().top - output.getBoundingClientRect().top;
  });
  await expect(output.getByText(message(21))).toBeAttached();
  await expect(output.getByText(message(1))).toHaveCount(0);
  const anchorOffset = () =>
    anchor.evaluate(
      (element) => element.getBoundingClientRect().top - element.closest('.timeline-scroll')!.getBoundingClientRect().top,
    );
  expect(await anchorOffset()).toBeCloseTo(offset, 0);

  local.data.append(message(101));
  await expect(output.getByText(message(101))).toBeAttached();
  await expect(output.getByText(message(21))).toBeAttached();
  expect(await anchorOffset()).toBeCloseTo(offset, 0);

  await output.evaluate((element) => (element.scrollTop = 0));
  await expect(output.getByText(message(1))).toBeAttached();
  await expect(output.getByRole('button', { name: '加载更早的记录' })).toHaveCount(0);
  await overview.getByRole('button', { name: '回到最新' }).click();
  await expect(output.getByText(message(101))).toBeInViewport();
});

test('the running overview keeps reordered panes and their drafts with the right sessions', async ({
  signedIn: { browserPage: page },
  monitor,
}) => {
  await monitor.addWorkspace('排序工作空间甲', '排序任务甲');
  await monitor.addWorkspace('排序工作空间乙', '排序任务乙');
  const trigger = page.getByRole('button', { name: '查看运行中的会话' });
  await expect(trigger).toHaveText('3');
  await trigger.click();
  await page.getByRole('button', { name: '全览', exact: true }).click();

  const overview = page.getByRole('dialog', { name: '任务全览' });
  await overview.getByRole('button', { name: '切换到分屏' }).click();
  const headings = overview.getByRole('heading', { level: 3 });
  await expect(headings).toHaveCount(3);
  const [first, middle, last] = await headings.allTextContents();
  const handle = overview.getByRole('button', { name: `调整 ${first} 的顺序` });
  const draftPane = overview.getByRole('region', { name: new RegExp(` · ${first}$`) });
  await saveOverviewDraft(draftPane, '排序后保留这条草稿');

  const source = (await handle.boundingBox())!;
  const target = (await headings.last().boundingBox())!;
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 8 });
  await expect(overview.locator('[data-drag-state="target"] h3')).toHaveText(last);
  await page.mouse.up();
  await expect(headings).toHaveText([middle, last, first]);
  await expectOverviewDraft(draftPane, '排序后保留这条草稿');

  await handle.focus();
  await handle.press('ArrowLeft');
  await expect(headings).toHaveText([middle, first, last]);
  await expect(handle).toBeFocused();

  await page.reload();
  await expect(headings).toHaveText([middle, first, last]);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(headings).toHaveText([middle, first]);
  const touchSource = (await handle.boundingBox())!;
  const touchTarget = (await headings.first().boundingBox())!;
  const touch = await page.context().newCDPSession(page);
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: touchSource.x + touchSource.width / 2, y: touchSource.y + touchSource.height / 2 },
    ],
  });
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [
      { x: touchTarget.x + touchTarget.width / 2, y: touchTarget.y + touchTarget.height / 2 },
    ],
  });
  await expect(overview.locator('[data-drag-state="target"] h3')).toHaveText(middle);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(headings).toHaveText([first, middle]);
});

test('overview focus mode preserves reading position and highlights questions and approvals', async ({
  signedIn: { browserPage: page },
  monitor,
  local,
}) => {
  const remoteName = '等待处理工作空间';
  const remoteTitle = '需要确认的会话';
  const remote = await monitor.addWorkspace(remoteName, remoteTitle);
  for (let index = 0; index < 38; index++) local.data.append(`全览阅读位置 ${index}`);
  await page.route(`**/api/workspaces/${remote.id}/sessions/attention`, async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    const session = { ...snapshot.running[0], status: 'waiting' };
    snapshot.running = [];
    snapshot.approvals.requests = [{ id: 'overview-approval', threadId: session.id, session, title: '确认执行' }];
    snapshot.questions = [{
      id: 'overview-question', session, title: '如何继续', questions: [{ text: '选择范围', options: ['本次', '全部'] }],
    }];
    await route.fulfill({ response, json: snapshot });
  });
  await page.goto('/overview?workspace=local&view=all');
  const overview = page.getByRole('dialog', { name: '任务全览' });
  const list = overview.getByRole('navigation', { name: '全览会话' });
  const localRow = list.getByRole('button', { name: new RegExp(localTitle) });
  const remoteRow = list.getByRole('button', { name: new RegExp(remoteTitle) });
  await expect(remoteRow).toContainText('待审批 · 待答复');
  await expect(overview.getByRole('region', { name: '会话时间线' })).toHaveCount(1);
  await localRow.click();
  const localPane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}` });
  const remotePane = overview.getByRole('region', { name: `${remoteName} · ${remoteTitle}` });
  const timeline = localPane.getByRole('region', { name: '会话时间线' });
  await expect(localPane.getByRole('button', { name: '上下文用量', exact: true })).toBeVisible();
  await expect(timeline.getByText('全览阅读位置 37', { exact: true })).toBeVisible();
  await timeline.hover();
  await page.mouse.wheel(0, -400);
  await expect(localPane.getByRole('button', { name: '回到最新' })).toBeVisible();
  const scrollTop = await timeline.evaluate((element) => element.scrollTop);
  expect(scrollTop).toBeGreaterThan(0);
  await saveOverviewDraft(localPane, '切换会话后继续编辑');

  await remoteRow.click();
  await expect(localPane).toBeHidden();
  await expect(remotePane.getByRole('button', { name: '待审批', exact: true })).toBeVisible();
  await remotePane.getByRole('button', { name: '待答复问题', exact: true }).click();
  const questions = remotePane.getByRole('dialog', { name: '待答复问题' });
  await expect(questions.getByText('选择范围', { exact: true })).toBeVisible();
  await expect(questions.getByText('请在 等待处理工作空间 的 Codex 客户端答复。')).toBeVisible();
  await page.keyboard.press('Escape');
  await localRow.click();
  await expect(timeline).toBeVisible();
  await expect.poll(() => timeline.evaluate((element) => element.scrollTop)).toBe(scrollTop);
  await expect(localPane.getByRole('button', { name: '回到最新' })).toBeVisible();

  await overview.getByRole('button', { name: '切换到分屏' }).click();
  await expect(overview.getByRole('region', { name: '会话时间线' })).toHaveCount(2);
  await expectOverviewDraft(localPane, '切换会话后继续编辑');
  await page.reload();
  await expect(overview.getByRole('button', { name: '切换到主会话' })).toBeVisible();
  // Reload starts another attention poll. Let its route finish before context teardown.
  await page.unrouteAll({ behavior: 'wait' });
});

test('long overview titles leave the pane controls clickable', async ({
  signedIn: { browserPage: page },
  monitor,
}) => {
  const workspace = '远程工作空间';
  const title = `# Files mentioned by the user: codex-clipboard-${'a'.repeat(180)}.png`;
  await monitor.addWorkspace(workspace, title);
  const trigger = page.getByRole('button', { name: '查看运行中的会话' });
  await expect(trigger).toHaveText('2');
  await trigger.click();
  await page.getByRole('button', { name: '全览', exact: true }).click();

  await page.getByRole('button', { name: '切换到分屏' }).click();
  const pane = page.getByRole('region', { name: `${workspace} · ${title}` });
  const heading = pane.getByRole('heading', { name: title });
  await saveOverviewDraft(pane, '测试长标题下的发送按钮');

  const contextUsage = pane.getByRole('button', { name: '上下文用量', exact: true });
  const append = pane.getByRole('button', { name: '追加消息' });
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await heading.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    await expect(contextUsage).toHaveText('上下文 —');
    await expect(contextUsage).toBeInViewport({ ratio: 1 });
    await contextUsage.click();
    const usage = pane.getByRole('dialog', { name: '上下文用量' });
    await expect(usage).toBeInViewport();
    await usage.getByRole('button', { name: '关闭上下文用量' }).click();
    await expect(contextUsage).toBeFocused();
    await expect(pane.getByRole('button', { name: '打开会话详情' })).toBeHidden();
    const menu = await openOverviewPaneActions(pane);
    await menu.getByRole('button', { name: '打开会话详情' }).click({ trial: true });
    await menu.getByRole('button', { name: '关闭更多会话操作' }).click();
    const appendLabel = append.getByText('追加消息');
    if (width > 420) await expect(appendLabel).toBeVisible();
    else await expect(appendLabel).toBeHidden();
    await append.click({ trial: true });
  }
});

test('running overview follows and sends messages independently across workspaces', async ({
  signedIn: { browserPage: page, workspace },
  local,
  monitor,
  context,
}) => {
  const remote = await monitor.addWorkspace('远程全览工作空间', '远程全览任务');
  const third = await monitor.addWorkspace('第三个全览工作空间', '第三个全览任务');
  const trigger = page.getByRole('button', { name: '查看运行中的会话' });
  await expect(trigger).toHaveText('3');
  await trigger.click();
  await page.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览' });
  const localPane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}` });
  const remotePane = overview.getByRole('region', { name: '远程全览工作空间 · 远程全览任务' });
  const thirdPane = overview.getByRole('region', { name: '第三个全览工作空间 · 第三个全览任务' });
  await overview.getByRole('button', { name: '切换到分屏' }).click();
  await expect(overview.getByRole('region', { name: '会话时间线' })).toHaveCount(3);
  await expect(remotePane.locator('.message').first()).toBeVisible();
  const info = remotePane.getByRole('dialog', { name: '会话信息' });
  const lastActive = info.locator('time[datetime]').first();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const localTools = localPane.locator('.activity-group').filter({ hasText: '2 次工具调用' });
  await expect(localTools).not.toHaveAttribute('open');
  await localTools.locator(':scope > summary').click();
  await expect(localTools.getByLabel('执行失败')).toBeVisible();
  const command = localTools.locator('.tool-card').filter({ hasText: 'npm test' });
  await command.locator('summary').click();
  await expect(command.locator('pre')).toHaveText('npm test');
  await command.getByRole('button', { name: '复制工具调用' }).click();
  await expect(overview.getByText('已复制到剪贴板')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('npm test');
  await saveOverviewDraft(localPane, '本机分屏草稿');
  await saveOverviewDraft(remotePane, '远程分屏草稿');
  local.data.append('来自本机的实时进展');
  remote.data.hist.prepare('INSERT INTO thread_realtime_items VALUES(?,?,?,?,?)').run(
    ids.modern,
    'overview-realtime-tool',
    99,
    Date.now(),
    JSON.stringify({ type: 'commandExecution', command: 'echo remote-only', status: 'inProgress' }),
  );
  const remoteProgressAt = Date.now();
  remote.data.hist.prepare('INSERT INTO thread_realtime_items VALUES(?,?,?,?,?)').run(
    ids.modern,
    'overview-realtime-progress',
    100,
    remoteProgressAt,
    JSON.stringify({ type: 'agentMessage', text: '来自远程的实时进展', phase: 'commentary' }),
  );
  await expect(localPane.getByText('来自本机的实时进展')).toBeVisible();
  await expect(remotePane.getByText('来自远程的实时进展')).toBeVisible();
  await (await openOverviewPaneActions(remotePane)).getByRole('button', { name: '会话信息' }).click();
  await expect(lastActive).toHaveAttribute('datetime', new Date(remoteProgressAt).toISOString());
  await info.getByRole('button', { name: '关闭会话信息' }).click();
  await expect(command.locator('pre')).toBeVisible();
  const remoteTools = remotePane.locator('.activity-group').filter({ hasText: '正在执行' });
  await remoteTools.locator(':scope > summary').click();
  await expect(remoteTools.locator('.tool-preview')).toHaveText('echo remote-only');
  await expect(remoteTools.getByLabel('执行中')).toBeVisible();
  await expect(localPane.getByText('echo remote-only')).toHaveCount(0);
  await expectOverviewDraft(localPane, '本机分屏草稿');
  await expectOverviewDraft(remotePane, '远程分屏草稿');

  const localContext = localPane.getByRole('button', { name: '上下文用量', exact: true });
  const remoteContext = remotePane.getByRole('button', { name: '上下文用量', exact: true });
  await expect(localContext).toHaveAccessibleDescription(/上下文窗口上限未知/);
  await expect(remoteContext).toHaveAccessibleDescription(/上下文窗口上限未知/);
  await (await openOverviewPaneActions(remotePane)).getByRole('button', { name: '放大此会话' }).click();
  await expect(localPane).toBeHidden();
  await remoteContext.click();
  const usageDetails = remotePane.getByRole('dialog', { name: '上下文用量' });
  await expect(usageDetails.getByText('上下文窗口上限未知')).toBeVisible();
  await appendFile(
    path.join(remote.data.home, 'sessions', `rollout-${ids.modern}.jsonl`),
    JSON.stringify({
      type: 'event_msg',
      timestamp: new Date().toISOString(),
      payload: {
        type: 'token_count',
        info: { model_context_window: 200000, last_token_usage: { total_tokens: 150000 } },
      },
    }) + '\n',
  );
  await expect(usageDetails.getByRole('meter')).toHaveText('已用 75.0%');
  await expect(usageDetails.getByText('150,000 / 200,000 tokens')).toBeVisible();
  await expect(remoteContext).toHaveAccessibleDescription(/已用 75\.0%/);
  await expect(remoteContext).toHaveText('上下文 75%');
  await expect(remoteContext.locator('circle[pathLength]')).toHaveAttribute('stroke-dasharray', '75 100');
  await page.keyboard.press('Escape');
  await expect(usageDetails).toBeHidden();
  await expect(remoteContext).toHaveText('上下文 75%');
  await expect(localPane).toBeHidden();
  await expectOverviewDraft(remotePane, '远程分屏草稿');
  await page.keyboard.press('Escape');
  await expect(localContext).toHaveAccessibleDescription(/上下文窗口上限未知/);
  const localEditor = await openOverviewEditor(localPane);
  await expect(localEditor.getByRole('textbox')).toHaveValue('本机分屏草稿');
  await expect(localEditor.getByRole('button', { name: '上下文用量' }))
    .toHaveAccessibleDescription(/上下文窗口上限未知/);
  await localEditor.getByRole('button', { name: '收起消息编辑器' }).click();

  await page.setViewportSize({ width: 800, height: 500 });
  await expect(overview.getByRole('region', { name: '会话时间线' })).toHaveCount(2);
  await overview.getByRole('button', { name: '下一页' }).click();
  await expect(overview.getByRole('region', { name: '会话时间线' })).toHaveCount(1);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(thirdPane).toBeVisible();
  await expectOverviewDraft(localPane, '本机分屏草稿');
  await expectOverviewDraft(remotePane, '远程分屏草稿');

  await (await openOverviewEditor(localPane)).getByRole('button', { name: '追加消息', exact: true }).click();
  await (await openOverviewEditor(remotePane)).getByRole('button', { name: '追加消息', exact: true }).click();
  await expect(localPane.getByText('测试回复：本机分屏草稿')).toBeVisible();
  await expect(remotePane.getByText('测试回复：远程分屏草稿')).toBeVisible();
  expect(local.control.sends).toBe(1);
  expect(remote.control.sends).toBe(1);
  expect(third.control.sends).toBe(0);
  await expect(workspace.workspaceSelector).toHaveValue(local.id);

  await page.keyboard.press('Escape');
  await expect(overview).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('creating from the overview adds a remote session pane even before attention sync', async ({
  signedIn: { browserPage: page, workspace },
  local,
  monitor,
}) => {
  const remoteName = '远程新建工作空间';
  const remote = await monitor.addWorkspace(remoteName, '已有远程会话');
  await page.route(`**/api/workspaces/${remote.id}/sessions/attention`, async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    snapshot.running = snapshot.running?.filter(({ id }: { id: string }) => id === ids.modern);
    await route.fulfill({ response, json: snapshot });
  });
  const trigger = page.getByRole('button', { name: '查看运行中的会话' });
  await expect(trigger).toHaveText('2');
  await trigger.click();
  await page.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览' });
  const start = overview.getByRole('button', { name: '新建会话', exact: true });
  const editor = overview.getByRole('dialog', { name: '新建会话', exact: true });
  const localPane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}` });
  await overview.getByRole('button', { name: '切换到分屏' }).click();
  await saveOverviewDraft(localPane, '原会话草稿');
  await start.click();
  await expect(editor.locator('.overview-compose-header')).toHaveCSS('padding-inline', '16px');
  await expect(editor.locator('.new-session-workspaces')).toHaveCSS('padding-inline', '16px');
  await expect(editor.locator('.new-session-projects')).toHaveCSS('padding-inline', '16px');
  await expect(editor.locator('.new-session-composer')).toHaveCSS('padding-inline', '16px');
  const dialogBounds = (await editor.boundingBox())!;
  const formBounds = (await editor.locator('.prompt-form').boundingBox())!;
  expect(dialogBounds.y + dialogBounds.height - formBounds.y - formBounds.height).toBeCloseTo(17);
  await expect(editor.getByRole('tab', { name: '本机工作空间' })).toHaveAttribute('aria-selected', 'true');
  await editor.getByRole('tab', { name: remoteName }).click();
  await expect(editor.getByRole('radio', { name: 'work', exact: true })).toBeChecked();
  const prompt = '从全览启动远程会话';
  const input = editor.getByRole('textbox', { name: '发送给 Codex 的消息' });
  const send = editor.getByRole('button', { name: '创建并发送' });
  await input.fill(prompt);
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: viewport.width, height: 500 });
  await send.click({ trial: true });
  await page.setViewportSize(viewport);
  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();
  await expect(start).toBeFocused();
  await start.click();
  await expect(input).toHaveValue(prompt);

  let rejectCreation = true;
  await page.route(`**/api/workspaces/${remote.id}/sessions`, (route) => {
    if (route.request().method() !== 'POST' || !rejectCreation) return route.fallback();
    rejectCreation = false;
    return route.fulfill({ status: 400, json: { error: '暂时无法创建' } });
  });
  await send.click();
  await expect(editor.getByRole('alert')).toHaveText('暂时无法创建');
  await expect(input).toHaveValue(prompt);
  await expect(overview.getByRole('region', { name: `${remoteName} · ${prompt}` })).toHaveCount(0);
  await send.click();

  await expect(editor).toBeHidden();
  await expect(overview).toBeVisible();
  const pane = overview.getByRole('region', { name: `${remoteName} · ${prompt}` });
  await expect(pane.getByText(`测试回复：${prompt}`)).toBeVisible();
  await expectOverviewDraft(localPane, '原会话草稿');
  await expect(overview.getByRole('region', { name: '会话时间线' })).toHaveCount(3);
  expect(remote.control.creates).toBe(1);
  expect(local.control.creates).toBe(0);
  await (await openOverviewPaneActions(pane)).getByRole('button', { name: '打开会话详情' }).click();
  await expect(workspace.workspaceSelector).toHaveValue(remote.id);
  await page.unrouteAll({ behavior: 'wait' });
});

test('the overview continues an existing remote session without adding duplicate panes', async ({
  signedIn: { browserPage: page, workspace },
  monitor,
  local,
}) => {
  const remoteName = '远程历史工作空间';
  const title = '远程历史开发任务';
  const remote = await monitor.addWorkspace(remoteName, title);
  remote.data.hist
    .prepare("UPDATE thread_turns SET status='completed',completed_at=? WHERE thread_id=?")
    .run(Math.floor(Date.now() / 1000), ids.modern);

  await page.getByRole('button', { name: '查看运行中的会话' }).click();
  await page.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览' });
  const more = overview.getByRole('button', { name: '更多全览操作' });
  const open = overview.getByRole('button', { name: '继续历史会话', exact: true });
  const picker = overview.getByRole('dialog', { name: '继续历史会话' });
  const search = picker.getByRole('textbox', { name: '搜索历史会话' });
  const row = picker.getByRole('button', { name: `继续会话 ${title}（${remoteName}）` });
  const pane = overview.getByRole('region', { name: `${remoteName} · ${title}` });
  await expect(pane).toHaveCount(0);

  await more.click();
  await open.click();
  await expect(search).toBeFocused();
  await picker.getByRole('combobox', { name: '历史会话工作空间' }).selectOption(remote.id);
  await expect(picker.getByRole('list', { name: '可继续的会话' })).toBeVisible();
  await expect(picker.getByRole('button', { name: /已归档的历史会话|内部子代理任务/ })).toHaveCount(0);
  await search.fill(title);
  await expect(row).toBeEnabled();
  await row.click();
  await expect(picker).toBeHidden();
  await expect(more).toBeFocused();
  await expect(pane.getByRole('region', { name: '会话时间线' })).toBeVisible();

  await more.click();
  await open.click();
  await row.click();
  await expect(pane).toHaveCount(1);

  await overview.getByRole('button', { name: '切换到分屏' }).click();
  const runningPane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}` });
  await expect(runningPane).toBeVisible();
  await expect(runningPane.getByRole('button', { name: '移出全览' })).toHaveCount(0);
  const paneActions = pane.getByRole('button', { name: '更多会话操作', exact: true });
  const closePane = pane.getByRole('button', { name: '移出全览' });
  const menu = await openOverviewPaneActions(pane);
  await expect(menu.getByRole('button', { name: '移出全览' })).toHaveCount(0);
  await menu.getByRole('button', { name: '关闭更多会话操作' }).click();
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 320, height: viewport.height });
  await expect(closePane).toBeInViewport({ ratio: 1 });
  const closeBox = (await closePane.boundingBox())!;
  const actionsBox = (await paneActions.boundingBox())!;
  expect(closeBox.x).toBeGreaterThanOrEqual(actionsBox.x + actionsBox.width);
  await closePane.click();
  await expect(pane).toHaveCount(0);
  await expect(runningPane).toBeVisible();

  await page.setViewportSize(viewport);
  await overview.getByRole('button', { name: '切换到主会话' }).click();
  await more.click();
  await open.click();
  await row.click();

  const message = '从全览继续这条历史会话';
  const editor = await openOverviewEditor(pane);
  await editor.getByRole('textbox').fill(message);
  const sent = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/workspaces/${remote.id}/sessions/${ids.modern}/messages` &&
    response.request().method() === 'POST',
  );
  await editor.getByRole('button', { name: '发送消息', exact: true }).click();
  expect((await sent).ok()).toBe(true);
  await expect(pane.getByText(`测试回复：${message}`)).toBeVisible();
  await expect(overview).toBeVisible();
  await expect(workspace.workspaceSelector).toHaveValue(local.id);
  expect(remote.control.sends).toBe(1);
  expect(remote.control.creates).toBe(0);
  expect(local.control.sends).toBe(0);
});

test('the overview composer opens below the pane header and retains its draft and controls', async ({
  signedIn: { browserPage: page },
  local,
  monitor,
}) => {
  const remote = await monitor.addWorkspace('远程编辑工作空间', '远程编辑任务');
  await writeFile(path.join(remote.data.root, 'project', 'remote-notes.txt'), 'remote notes');
  await expect(page.getByRole('button', { name: '查看运行中的会话' })).toHaveText('2');
  await page.getByRole('button', { name: '查看运行中的会话' }).click();
  await page.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览' });
  const pane = overview.getByRole('region', { name: '远程编辑工作空间 · 远程编辑任务' });
  const expand = pane.getByRole('button', { name: /^(追加|发送)消息$/ });
  const composer = page.getByRole('dialog', { name: '远程编辑工作空间 · 远程编辑任务' });
  const input = composer.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await overview.getByRole('navigation', { name: '全览会话' }).getByRole('button', { name: /远程编辑任务/ }).click();
  await expect(pane.getByRole('button', { name: '快捷操作' })).toHaveCount(0);
  await expect(pane.getByRole('textbox')).toHaveCount(0);
  const expandBounds = (await expand.boundingBox())!;
  const headingBounds = (await pane.getByRole('heading').boundingBox())!;
  expect(Math.abs(expandBounds.y - headingBounds.y)).toBeLessThan(20);
  await expand.click();
  await expect(input).toBeFocused();
  await input.fill('远程编辑草稿');
  const paneBounds = (await pane.boundingBox())!;
  const composerBounds = (await composer.boundingBox())!;
  const inputBounds = (await input.boundingBox())!;
  expect(composerBounds.width).toBeLessThan(720);
  expect(composerBounds.height).toBeLessThan(260);
  expect(composerBounds.x).toBeGreaterThan(paneBounds.x);
  expect(composerBounds.x + composerBounds.width).toBeLessThan(paneBounds.x + paneBounds.width);
  expect(composerBounds.y).toBeCloseTo(expandBounds.y + expandBounds.height + 8, 0);
  expect(inputBounds.height).toBeLessThan(100);

  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 500 });
  await expect(input).toBeFocused();
  await expect(input).toBeInViewport();
  await expect.poll(async () => {
    const bounds = (await composer.boundingBox())!;
    return bounds.y + bounds.height;
  }).toBeLessThanOrEqual(500);
  await page.setViewportSize(viewport);

  await expect(composer.getByRole('button', { name: '上下文用量' })).toBeVisible();
  await expect(composer.getByRole('button', { name: '发送设置' })).toBeVisible();

  await composer.getByRole('button', { name: '快捷操作' }).click();
  await composer.getByRole('button', { name: '目标', exact: true }).click();
  await expect(composer.getByRole('dialog', { name: '目标管理' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(composer.getByRole('dialog', { name: '目标管理' })).toBeHidden();

  await composer.getByRole('button', { name: '添加内容' }).click();
  await composer.getByRole('button', { name: '引用会话', exact: true }).click();
  const reference = composer.getByRole('dialog', { name: '引用会话' });
  await expect(reference.getByRole('textbox')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(reference).toBeHidden();

  await composer.getByRole('button', { name: '添加内容' }).click();
  await composer.getByRole('button', { name: '项目文件' }).click();
  const files = page.getByRole('dialog', { name: '选择项目文件' });
  await expect(files.getByRole('checkbox', { name: '选择文件 remote-notes.txt' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(files).toBeHidden();
  await expect(input).toBeVisible();

  const upload = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/workspaces/${remote.id}/uploads` &&
    response.request().method() === 'POST',
  );
  await composer.getByLabel('上传图片或文件').setInputFiles({
    name: 'draft.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('attachment content'),
  });
  expect((await upload).status()).toBe(201);
  await expect(composer.getByText('draft.txt', { exact: true })).toBeVisible();
  await input.fill('修改后的远程编辑草稿');
  await page.keyboard.press('Escape');
  await expect(composer).toBeHidden();
  await expect(expand).toBeFocused();
  await expect(pane.getByRole('textbox')).toHaveCount(0);
  await expand.click();
  await expect(input).toHaveValue('修改后的远程编辑草稿');
  await expect(composer.getByText('draft.txt', { exact: true })).toBeVisible();
  await page.mouse.click(composerBounds.x - 5, composerBounds.y);
  await expect(composer).toBeHidden();
  await expect(expand).toBeFocused();
  await expand.click();
  await page.route(`**/api/workspaces/${remote.id}/sessions/${ids.modern}/messages`, (route) =>
    route.fulfill({ status: 400, json: { error: '暂时无法发送' } }), { times: 1 });
  await composer.getByRole('button', { name: '追加消息' }).click();
  await expect(composer.getByRole('alert')).toHaveText('暂时无法发送');
  await composer.getByRole('button', { name: '收起消息编辑器' }).click();
  const failed = pane.getByRole('button', { name: '查看发送错误' });
  await expect(failed).toHaveAccessibleDescription(/暂时无法发送/);
  await failed.click();
  await expect(input).toHaveValue('修改后的远程编辑草稿');
  await composer.getByRole('button', { name: '追加消息' }).click();
  await expect(composer).toBeHidden();
  await expect(expand).toBeFocused();
  await expect(overview.getByText(/Codex 已接收/)).toBeVisible();
  const newEditor = await openOverviewEditor(pane);
  await expect(newEditor.getByRole('textbox')).toHaveValue('');
  await newEditor.getByRole('button', { name: '收起消息编辑器' }).click();
  expect(remote.control.sends).toBe(1);
  expect(local.control.sends).toBe(0);
  await expect(overview).toBeVisible();
});

test('a slow workspace leaves other session lists visible and refreshing', async ({
  app: { browserPage: page, account, workspace },
  monitor,
  local,
}) => {
  const remoteName = '响应缓慢的工作空间';
  const remoteTitle = '远程工作空间会话';
  const remote = await monitor.addWorkspace(remoteName, remoteTitle);
  let requested = false;
  let respond!: () => void;
  const waiting = new Promise<void>((resolve) => {
    respond = resolve;
  });
  await page.route(
    (url) =>
      url.pathname === `/api/workspaces/${remote.id}/sessions` &&
      url.searchParams.get('status') === 'all',
    async (route) => {
      requested = true;
      await waiting;
      await route.fulfill({ status: 503, json: { error: '工作空间已离线' } });
    },
    { times: 1 },
  );

  try {
    await account.setUpOwner(monitor.setupKey, monitor.credentials, `/?workspace=${local.id}&view=all`);
    await expect.poll(() => requested).toBe(true);
    await expect(workspace.sessionRow(localTitle)).toBeVisible({ timeout: 4000 });
    await expect(workspace.sessionRow(remoteTitle)).toHaveCount(0);

    const updatedTitle = '本机工作空间更新后的会话';
    local.data.state.prepare('UPDATE threads SET title=? WHERE id=?').run(updatedTitle, ids.modern);
    await expect(workspace.sessionRow(updatedTitle)).toBeVisible({ timeout: 5000 });

    respond();
    const warning = page.getByText(`${remoteName}（加载失败）`, { exact: true });
    await expect(warning).toBeVisible();
    await expect(workspace.sessionRow(updatedTitle)).toBeVisible();
    await expect(workspace.sessionRow(remoteTitle)).toBeVisible();
    await expect(warning).toHaveCount(0);
  } finally {
    respond();
  }
});

test('sidebar projects browse all workspaces and open the selected workspace for an identical path', async ({
  signedIn: { browserPage: page, workspace },
  monitor,
  local,
}) => {
  const projectPath = path.join(local.data.root, 'project');
  const remoteTitle = '远程项目会话';
  const remoteName = '远程工作空间';
  const remote = await monitor.addWorkspace(remoteName, remoteTitle, undefined, projectPath);
  const remoteGroup = workspace.projectGroup(remoteName);
  const remoteProject = remoteGroup.getByRole('button', { name: '项目：project' });
  const localProject = workspace.projectGroup('本机工作空间').getByRole('button', { name: '项目：project' });

  await expect(workspace.projectScope).toHaveValue('');
  await expect(localProject).toBeVisible();
  await expect(remoteProject).toBeVisible();
  await workspace.projectScope.selectOption(remote.id);
  await expect(localProject).toHaveCount(0);
  await expect(workspace.workspaceSelector).toHaveValue(local.id);
  await workspace.projectScope.selectOption('');

  const toggleNavigation = page.getByRole('button', { name: '切换导航' });
  const preview = page.getByRole('tooltip');
  await toggleNavigation.click();
  await remoteProject.hover();
  await expect(preview).toContainText(remoteName);
  await expect(preview).toContainText(/\d+ 个会话/);
  await preview.getByText(projectPath, { exact: true }).hover();
  await expect(preview).toBeVisible();

  await localProject.hover();
  await expect(preview).toContainText('本机工作空间');
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();

  await remoteProject.click();
  await expect(workspace.workspaceSelector).toHaveValue(remote.id);
  await expect(workspace.sessionScope).toHaveValue(remote.id);
  await expect(remoteProject).toHaveAttribute('aria-current', 'page');
  await expect(localProject).not.toHaveAttribute('aria-current', 'page');
  await expect(workspace.sessionRow(remoteTitle)).toBeVisible();
  await expect(workspace.sessionRow(localTitle)).toHaveCount(0);
  await expect(preview).toBeHidden();
  await toggleNavigation.click();

  await workspace.showArchivedSessions();
  await expect(page.getByRole('heading', { name: 'project', exact: true })).toBeVisible();
  await expect(workspace.sessionRow('已归档的历史会话')).toHaveCount(1);
  expect(Object.fromEntries(new URL(page.url()).searchParams)).toMatchObject({
    workspace: remote.id,
    scope: remote.id,
    project: projectPath,
    status: 'archived',
  });
  await page.goBack();
  await expect(workspace.workspaceSelector).toHaveValue(local.id);
  await expect(workspace.sessionListHeading).toBeVisible();

  await remote.stop();
  await expect(remoteGroup.getByText('离线', { exact: true })).toBeVisible();
  await expect(localProject).toBeVisible();
  await remote.start();
  await expect(remoteGroup.getByText('离线', { exact: true })).toBeHidden();
  await expect(remoteProject).toBeVisible();
});

test('two clients with the same session ID isolate draft, history and message delivery', async ({
  signedIn: { session, workspace },
  monitor,
  local,
}) => {
  const remoteTitle = '第二个工作空间的会话';
  const other = await monitor.addWorkspace('第二个工作空间', remoteTitle);
  await session.open(local.id, ids.modern);
  const draft = '本机工作空间的草稿';
  await session.writeDraft(draft);

  await workspace.switchTo(other.id);
  await workspace.openSession(remoteTitle);
  await expect(session.heading(remoteTitle)).toBeVisible();
  expect(session.currentId()).toBe(ids.modern);
  await expect(session.draft).toBeEmpty();
  const message = '只发给第二个工作空间';
  await session.sendMessage(message);
  await expect(session.message(`测试回复：${message}`)).toBeVisible();

  await workspace.switchTo(local.id);
  await workspace.openSession(localTitle);
  await expect(session.heading(localTitle)).toBeVisible();
  await expect(session.draft).toHaveValue(draft);
  await expect(session.timeline).not.toContainText(message);
  expect(local.control.sends).toBe(0);
  expect(other.control.sends).toBe(1);
});

test('workspace process cleanup groups candidates and requires an explicit selection', async ({
  signedIn: { browserPage: page },
  monitor,
}) => {
  const name = '进程清理测试工作空间';
  const target = await monitor.addWorkspace(name, '测试会话');
  const endpoint = `/api/workspaces/${target.id}/sessions/process-cleanup`;
  const completed = {
    session: { id: ids.modern, title: '前端预览', project: '前端项目', status: 'completed' },
    revision: 'completed-revision',
    processes: [{ pid: 4310, name: 'node.exe', token: 'front' }],
  };
  const failed = {
    session: { id: ids.legacy, title: '失败的脚本', project: '服务项目', status: 'failed' },
    revision: 'failed-revision',
    processes: [
      { pid: 4312, name: 'python.exe', token: 'back' },
      { pid: 4314, name: 'node.exe', token: 'watch' },
    ],
  };
  if (process.platform !== 'win32' || process.arch === 'ia32') {
    await page.route((url) => url.pathname === '/api/workspaces', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const item of body.workspaces) {
        if (item.id === target.id) item.workspaceProcessCleanup = true;
      }
      await route.fulfill({ response, json: body });
    });
  }
  await page.route((url) => url.pathname === endpoint, async (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { groups: [completed, failed], truncated: false } });
    await route.fulfill({ json: { results: [
      { pid: 4310, status: 'stopped' }, { pid: 4312, status: 'stopped' },
    ] } });
  });
  await page.getByRole('button', { name: '管理工作空间' }).click();
  const row = page.getByRole('article').filter({ hasText: name });
  await row.getByRole('button', { name: '清理残留进程' }).click();
  const dialog = page.getByRole('dialog', { name: '清理残留进程' });
  const front = dialog.getByRole('group', { name: completed.session.title });
  const back = dialog.getByRole('group', { name: failed.session.title });
  await expect(front.getByText('已完成')).toBeVisible();
  await expect(back.getByText('执行失败')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '终止所选（0）' })).toBeDisabled();
  await front.getByRole('checkbox', { name: /全部进程/ }).check();
  await back.getByRole('checkbox', { name: /python\.exe.*4312/ }).check();
  const submitted = page.waitForRequest((req) =>
    req.method() === 'POST' && new URL(req.url()).pathname === endpoint,
  );
  await dialog.getByRole('button', { name: '终止所选（2）' }).click();
  expect((await submitted).postDataJSON()).toEqual({
    groups: [
      { sessionId: ids.modern, revision: completed.revision, processes: [{ pid: 4310, token: 'front' }] },
      { sessionId: ids.legacy, revision: failed.revision, processes: [{ pid: 4312, token: 'back' }] },
    ],
  });
  await expect(dialog.getByRole('status')).toHaveText('已终止 2 个进程。');
});

test('an admin can copy the full connection command for an existing remote workspace', async ({
  signedIn: { browserPage: page },
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const manage = page.getByRole('button', { name: '管理工作空间' });
  const dialog = page.getByRole('dialog', { name: '管理工作空间' });
  const commandField = dialog.getByRole('textbox', { name: 'Client 启动命令' });
  await manage.click();
  await dialog.getByLabel('添加工作空间').fill('远程电脑');
  await dialog.getByRole('button', { name: '添加', exact: true }).click();
  await expect(commandField).toHaveValue(/^npm run client -- /);
  const expectedCommand = await commandField.inputValue();
  await dialog.getByRole('button', { name: '关闭工作空间管理' }).click();
  await manage.click();
  await expect(commandField).toHaveCount(0);

  const remoteRow = dialog.getByRole('article').filter({ hasText: '远程电脑' });
  const copy = remoteRow.getByRole('button', { name: '复制连接命令' });
  const localRow = dialog.getByRole('article').filter({ hasText: '本机工作空间' });
  await expect(localRow.getByRole('button', { name: '复制连接命令' })).toHaveCount(0);

  await page.route(
    '**/api/workspaces/*/connection-key',
    (route) => route.fulfill({ status: 503, json: { error: '暂时无法读取连接命令' } }),
    { times: 1 },
  );
  await copy.click();
  await expect(remoteRow.getByRole('alert')).toHaveText('暂时无法读取连接命令');

  await copy.click();
  await expect(remoteRow.getByRole('button', { name: '已复制' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expectedCommand);
});

test('workspace management triggers client updates from the workspace heading', async ({
  signedIn: { browserPage: page },
  monitor,
}) => {
  const name = '更新测试电脑';
  const remote = await monitor.addWorkspace(name, '远程会话');
  const dialog = page.getByRole('dialog', { name: '管理工作空间' });
  const batch = dialog.getByRole('button', { name: '一键更新客户端', exact: true });
  let updating = false;
  await page.route('**/api/workspaces', async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    const workspace = data.workspaces.find((item: { id: string }) => item.id === remote.id);
    workspace.clientUpdateSupported = true;
    if (updating) workspace.clientUpdate = { phase: 'pulling' };
    await route.fulfill({ response, json: data });
  });
  await page.route(`**/api/workspaces/${remote.id}/update`, async (route) => {
    expect(route.request().method()).toBe('POST');
    await expect(batch).toBeDisabled();
    updating = true;
    await route.fulfill({ status: 202, json: { ok: true } });
  });
  await page.getByRole('button', { name: '管理工作空间' }).click();
  const row = dialog.getByRole('article').filter({ hasText: name });
  const heading = row.locator('.client-heading');
  const update = heading.getByRole('button', { name: '更新并重启' });
  await expect(dialog.getByRole('switch', { name: '隐私工作', exact: true })).toHaveCount(0);
  await expect(update).toBeEnabled();
  await expect(batch).toBeEnabled();
  const confirmation = page.getByRole('dialog', { name: '更新客户端' });
  await update.click();
  await expect(confirmation).toHaveAccessibleDescription(
    `客户端「${name}」的部署代码将重置到 Git 上游。本地已跟踪文件的改动和仅在本地的提交会被丢弃，客户端重启时将短暂离线。`,
  );
  await expect(confirmation.getByRole('button', { name: '取消' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirmation).toBeHidden();
  await expect(update).toBeFocused();
  expect(updating).toBe(false);
  await update.click();
  await confirmation.getByRole('button', { name: '确认更新' }).click();
  await expect(confirmation).toBeHidden();
  await expect(row.getByRole('status')).toHaveText('正在拉取更新');
  await expect(update).toBeDisabled();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(update).toBeVisible();
  const narrowHeading = (await heading.boundingBox())!;
  const narrowUpdate = (await update.boundingBox())!;
  expect(narrowUpdate.x + narrowUpdate.width).toBeLessThan(narrowHeading.x + narrowHeading.width);
});

test('workspace management shows system uptime next to the Windows client version', async ({
  signedIn: { browserPage: page },
  monitor,
}) => {
  test.skip(process.platform !== 'win32', 'System uptime requires a Windows client');
  const name = '开机时长测试电脑';
  const remote = await monitor.addWorkspace(name, '远程会话');
  await page.getByRole('button', { name: '管理工作空间' }).click();
  const dialog = page.getByRole('dialog', { name: '管理工作空间' });
  const row = dialog.getByRole('article').filter({ has: page.getByText(name, { exact: true }) });
  const details = row.locator('.client-details');
  const uptime = details.getByText(/^开机时长 /);
  await expect(uptime).toHaveText(/^开机时长 (不足 1|(?:\d+ 天 )?(?:\d+ 小时 )?\d+) 分钟$/);
  const versionBox = await details.getByText(/^客户端版本 /).boundingBox();
  const uptimeBox = await uptime.boundingBox();
  expect(uptimeBox!.x).toBeGreaterThan(versionBox!.x + versionBox!.width);
  expect(uptimeBox!.y).toBe(versionBox!.y);

  await remote.stop();
  await expect(uptime).toHaveCount(0);
});
