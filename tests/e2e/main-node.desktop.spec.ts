import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { projectId } from '../control-fixture.js';
import { appendExecutions, executionEvent, firstDispatch, recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { fixtureMemoryTopics, writeMemoryIndex } from '../project-memory-fixture.js';
import { captureMemoryPrompt, expectMemoryWidth, fixtureUserMessages, memoryTrigger, openMemoryPicker } from './main-node-memory-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

const mainNode = '/main-node';
const mainHeading = 'Main Node 任务台';
const targetTitle = '发布检查主会话';
const config = (page: Page) => page.getByRole('region', { name: 'Main Node 配置' });

async function saveTarget(page: Page, workspaceId: string) {
  const settings = config(page);
  await settings.getByLabel('Main Node 工作空间').selectOption(workspaceId);
  await settings.getByLabel('Main Node 项目').selectOption(projectId);
  await settings.getByRole('button', { name: '保存 Main Node' }).click();
  await expect(page.getByRole('status').filter({ hasText: '已保存 Main Node 配置' })).toBeVisible();
}

async function screenshot(page: Page, info: TestInfo, name: string) {
  const file = info.outputPath(name + '.png');
  await page.screenshot({ path: file, animations: 'disabled' });
  await info.attach(name, { path: file, contentType: 'image/png' });
}

test('Main Node opens and handles executions in place on the recorded workspace and session', async ({
  page,
  signedIn: _signedIn,
  monitor,
}, info) => {
  const sourceTitle = '接手设置弹窗布局';
  const executionTitle = '加宽设置与访问管理弹窗并加入标签页';
  const source = await monitor.addWorkspace('rt-pc', sourceTitle);
  const target = await monitor.addWorkspace(
    'mac-mini',
    executionTitle,
    undefined,
    path.join(source.data.root, 'codex-monitor'),
  );
  target.data.append('仅 mac-mini 会话有这条执行进展');
  const targetUpdatedAt = Date.now() - 150_000;
  const updateActivity = target.data.state.prepare(
    'UPDATE threads SET updated_at=?,updated_at_ms=? WHERE id=?',
  );
  updateActivity.run(Math.floor(targetUpdatedAt / 1000), targetUpdatedAt, ids.modern);
  updateActivity.run(0, 0, ids.legacy);
  const created = executionEvent(target.id);
  recordFixtureDispatch(monitor.service,
    { workspaceId: source.id, sessionId: ids.modern, turnId: 'turn-1' },
    { workspaceId: target.id, sessionId: ids.modern, turnId: 'turn-1' },
    created.payload.item.arguments.requestId);
  appendExecutions(
    source.data.home,
    ids.modern,
    created,
    executionEvent(target.id, { requestId: created.payload.item.arguments.requestId }),
    executionEvent(target.id, { tool: 'append', at: firstDispatch + 1000 }),
    executionEvent(target.id, { target: ids.legacy, at: firstDispatch - 1000 }),
    executionEvent(source.id, { tool: 'append', at: firstDispatch - 2000 }),
  );
  await page.goto(mainNode + '?overview=0');
  await page.getByRole('button', { name: '配置工作空间和项目' }).click();
  await saveTarget(page, source.id);
  await page.getByTitle('关闭设置').click();
  const list = page.getByRole('region', { name: '主会话列表' });
  const search = list.getByRole('textbox', { name: '搜索主会话' });
  await search.fill(sourceTitle);
  await expect(list.getByRole('link')).toHaveCount(1);
  await expect(list.getByRole('heading', { name: '正在进行', exact: true })).toBeVisible();
  await list.getByRole('link', { name: sourceTitle }).click();

  const records = page.getByRole('complementary', { name: '执行记录' });
  const card = records.getByRole('listitem').filter({
    has: page.getByRole('button', { name: executionTitle, exact: true }),
  });
  const entry = card.getByRole('button', { name: executionTitle, exact: true });
  const status = card.getByText('进行中', { exact: true });
  const preview = card.locator('.main-node-record-preview');
  const activity = card.locator('.main-node-record-status time');
  const delivery = card.locator('.main-node-record-delivery time');
  const deliveryDateTime = new Date(firstDispatch + 1000).toISOString();
  const detail = page.getByRole('region', { name: '会话详情', exact: true });
  await expect(detail.getByText('已接入本机会话。', { exact: true })).toBeVisible();
  await expect(entry).toBeVisible();
  await expect(card.getByText('mac-mini / codex-monitor')).toBeVisible();
  await expect(status).toBeVisible();
  await expect(preview).toHaveText('仅 mac-mini 会话有这条执行进展');
  await expect(activity).toHaveText('2 分钟前');
  await expect(activity).toHaveAttribute('datetime', new Date(targetUpdatedAt).toISOString());
  const exactActivity = await page.evaluate(
    (at) => new Date(at).toLocaleString('zh-CN'),
    targetUpdatedAt,
  );
  await expect(activity).toHaveAttribute('title', `最后活跃于 ${exactActivity}`);
  await expect(card.getByText('投递 2 次')).toBeVisible();
  await expect(delivery).toHaveAttribute('datetime', deliveryDateTime);
  await expect(delivery).toHaveText(/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/);
  const activityBox = (await activity.boundingBox())!;
  const statusBox = (await status.boundingBox())!;
  const deliveryBox = (await delivery.boundingBox())!;
  expect(activityBox.x).toBeGreaterThan(statusBox.x + statusBox.width);
  expect(activityBox.y + activityBox.height / 2).toBeCloseTo(statusBox.y + statusBox.height / 2, 0);
  expect(activityBox.x + activityBox.width).toBeCloseTo(deliveryBox.x + deliveryBox.width, 0);
  expect(activityBox.y + activityBox.height).toBeLessThan(deliveryBox.y);
  await expect(records.getByRole('listitem').getByRole('button')).toHaveText([
    executionTitle,
    '检查旧版本会话解析',
    sourceTitle,
  ]);
  const legacyCard = records.getByRole('listitem').filter({ hasText: '检查旧版本会话解析' });
  await expect(legacyCard.locator('.main-node-record-status')).toContainText('会话状态');
  await expect(legacyCard.locator('.main-node-record-status time')).toHaveCount(0);
  await expect(legacyCard.locator('.main-node-record-preview')).toHaveCount(0);
  await expect(legacyCard.locator('.main-node-record-delivery time')).toBeVisible();
  await expect(records.getByRole('heading', { name: '执行记录' })).toHaveAccessibleDescription(
    '3 条执行记录',
  );
  await expect(list.getByRole('link', { name: sourceTitle })).toHaveAccessibleDescription(
    /3 条执行记录/,
  );
  const readerBox = (await detail.boundingBox())!;
  const listBox = (await list.boundingBox())!;
  expect(listBox.x + listBox.width).toBeLessThanOrEqual(readerBox.x + 1);
  expect((await records.boundingBox())!.x).toBeGreaterThanOrEqual(
    readerBox.x + readerBox.width - 1,
  );

  const shortcuts = new MainNodeShortcutsPage(page);
  const selectedUrl = page.url();
  await shortcuts.trigger('usage').click();
  await expect(shortcuts.dialog('usage')).toBeVisible();
  await shortcuts.closeButton('usage').click();
  await expect(page).toHaveURL(selectedUrl);
  await expect(search).toHaveValue(sourceTitle);
  await expect(entry).toBeVisible();

  const editor = detail.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await editor.fill('核对主会话继续输入');
  await detail.getByRole('button', { name: /^(发送消息|追加消息)$/ }).click();
  await expect(detail.getByText('测试回复：核对主会话继续输入')).toBeVisible();
  expect(source.control.sends).toBe(1);
  expect(target.control.sends).toBe(0);
  await editor.fill('主会话未发送的草稿');
  await screenshot(page, info, 'main-node-execution-records');

  let syncing = true;
  await page.route(
    (url) => url.pathname === `/api/workspaces/${target.id}/sessions/${ids.modern}`,
    (route) =>
      syncing ? route.fulfill({ status: 202, json: { state: 'syncing' } }) : route.continue(),
  );
  const execution = page.getByRole('dialog', { name: '执行会话详情', exact: true });
  const close = execution.getByRole('button', { name: '关闭执行会话详情' });
  const executionEditor = execution.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await entry.press('Enter');
  await expect(page).toHaveURL(selectedUrl);
  await expect(close).toBeFocused();
  await expect(execution.getByText('新会话已创建，正在同步记录…')).toBeVisible();
  await expect(executionEditor).toHaveCount(0);
  syncing = false;
  await expect(execution.getByRole('heading', { name: executionTitle, exact: true })).toBeVisible();
  await expect(execution.getByText('仅 mac-mini 会话有这条执行进展')).toBeVisible();
  await expect(executionEditor).toHaveValue('');
  await executionEditor.fill('发给 mac-mini 的执行会话');
  await execution.getByRole('button', { name: '追加消息', exact: true }).click();
  await expect(execution.getByText('测试回复：发给 mac-mini 的执行会话')).toBeVisible();
  await expect(execution.locator('.detail-heading-meta').getByText('已完成')).toBeVisible();
  expect(target.control.sends).toBe(1);
  expect(source.control.sends).toBe(1);
  await screenshot(page, info, 'main-node-execution-detail');
  await page.keyboard.press('Escape');
  await expect(execution).toBeHidden();
  await expect(entry).toBeFocused();
  await expect(preview).toHaveText('测试回复：发给 mac-mini 的执行会话');
  const latestActivity = Number(
    target.data.hist.prepare("SELECT completed_at FROM thread_turns WHERE thread_id=? AND turn_id='turn-1'").get(ids.modern)!
      .completed_at,
  ) * 1000;
  const latestActivityDateTime = new Date(latestActivity).toISOString();
  await expect(activity).toHaveAttribute('datetime', latestActivityDateTime);
  await expect(activity).toHaveText('刚刚');
  await expect(delivery).toHaveAttribute('datetime', deliveryDateTime);
  await expect(page).toHaveURL(selectedUrl);
  await expect(list.getByRole('link', { name: sourceTitle })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(editor).toHaveValue('主会话未发送的草稿');

  await records.getByRole('button', { name: '检查旧版本会话解析' }).click();
  await expect(execution.getByRole('heading', { name: '检查旧版本会话解析' })).toBeVisible();
  await expect(execution.getByText('请检查历史会话')).toBeVisible();
  await expect(execution.getByText('仅 mac-mini 会话有这条执行进展')).toHaveCount(0);
  await close.click();
  await records.getByRole('button', { name: sourceTitle }).click();
  await expect(execution.getByRole('heading', { name: sourceTitle })).toBeVisible();
  await expect(executionEditor).toHaveValue('');
  await executionEditor.fill('同一会话的执行详情草稿');
  await close.click();
  await expect(editor).toHaveValue('主会话未发送的草稿');
  await search.fill('');
  await list.getByRole('link', { name: '检查旧版本会话解析' }).click();
  await expect(records.getByText('此主会话暂无已确认的执行记录。')).toBeVisible();
  await expect(entry).toHaveCount(0);

  await list.getByRole('link', { name: sourceTitle }).click();
  await expect(card.getByText('已完成', { exact: true })).toBeVisible();
  await entry.click();
  await expect(execution.getByText('测试回复：发给 mac-mini 的执行会话')).toBeVisible();
  await target.stop();
  await expect(execution.getByText('工作空间已离线，等待重新连接。')).toBeVisible();
  await expect(execution.getByText('仅 mac-mini 会话有这条执行进展')).toBeVisible();
  await expect(execution.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
  await close.click();
  await expect(card.getByText('目标节点离线')).toBeVisible();
  await expect(preview).toHaveCount(0);
  await expect(activity).toHaveAttribute('datetime', latestActivityDateTime);
  await entry.click();
  await expect(execution.getByText('工作空间已离线，等待重新连接。')).toBeVisible();
  await close.click();
  await source.stop();
  await expect(records.getByText('主节点离线，显示上次读取的执行记录。')).toBeVisible();
  await expect(activity).toHaveAttribute('datetime', latestActivityDateTime);
  await expect(detail.getByText('测试回复：核对主会话继续输入')).toBeVisible();
});

test('root login opens the Main Code overview and explicit views survive login', async ({
  page,
  signedIn: { account, newSession, session, workspace },
  monitor,
  local,
}) => {
  await page.goto('/main-code');
  await expect(page.getByRole('heading', { name: '尚未配置 Main Node' })).toBeVisible();
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  await account.logOut();
  await expect(account.signInHeading).toBeVisible();
  await page.goto('/');
  await expect(account.signInHeading).toBeVisible();
  await expect(page).toHaveURL('/');
  await account.logIn(monitor.credentials);
  await expect(page).toHaveURL('/main-code');
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  const linkedList = overview.getByRole('region', { name: '主子会话列表' });
  await expect(linkedList.getByRole('button', { name: localTitle, exact: true })).toBeVisible();
  await expect(overview.getByRole('button', { name: '分屏', exact: true })).toBeVisible();
  const exit = overview.getByRole('button', { name: '退出全览', exact: true });
  await exit.click();
  await expect(page).toHaveURL('/main-code?overview=0');
  await page.reload();
  const list = page.getByRole('region', { name: '主会话列表' });
  const row = list.getByRole('link', { name: localTitle, exact: true });
  await expect(row).toBeVisible();
  await expect(overview).toBeHidden();
  await list.getByRole('button', { name: '全览', exact: true }).click();
  await expect(page).toHaveURL('/main-code?overview=1');
  await expect(linkedList).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL('/main-code?overview=0');
  await expect(row).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL('/main-code?overview=1');
  await expect(linkedList).toBeVisible();
  await exit.click();
  await expect(page).toHaveURL('/main-code?overview=0');
  await expect(row).toBeVisible();

  const signInAt = async (url: string) => {
    await account.logOut();
    await page.goto(url);
    await expect(account.signInHeading).toBeVisible();
    await account.logIn(monitor.credentials);
    await expect(page).toHaveURL(url);
  };
  const sessionLink = (await row.getAttribute('href'))!.replace('/main-code', '/main-node');
  await signInAt(sessionLink);
  await expect(session.heading(localTitle)).toBeVisible();
  await expect(overview).toBeHidden();

  await signInAt(sessionLink + '&overview=1');
  await expect(overview.getByRole('heading', { name: localTitle, exact: true })).toBeVisible();
  await exit.click();
  await expect(page).toHaveURL(sessionLink);

  const newMainLink = `/main-code?workspace=${local.id}&project=${projectId}&view=new`;
  await signInAt(newMainLink);
  await expect(page.getByRole('region', { name: '新建主会话', exact: true })).toBeVisible();
  await expect(overview).toBeHidden();

  const workspaceLink = `/?workspace=${local.id}&session=${ids.modern}&view=attention&result=turn-1`;
  await signInAt(workspaceLink);
  await expect(session.heading(localTitle)).toBeVisible();
  await expect(page.getByRole('region', { name: '本轮结果', exact: true })
    .getByRole('button', { name: '定位本轮记录', exact: true })).toBeVisible();

  await signInAt(`/?workspace=${local.id}&view=all`);
  await expect(workspace.sessionListHeading).toBeVisible();
  await signInAt(`/?workspace=${local.id}&view=new`);
  await expect(newSession.draft).toBeVisible();
});

test('the workspace topbar opens Main Node before a project is configured', async ({
  page,
  signedIn,
  monitor,
}, info) => {
  await page.goto('/?view=attention');
  const { activityHeading, topbar, mainNodeShortcut, workspaceSelector } = signedIn.workspace;
  const refresh = topbar.getByRole('button', { name: '刷新数据', exact: true });
  await expect(activityHeading).toBeVisible();
  await expect(workspaceSelector).toBeInViewport({ ratio: 1 });
  await expect(refresh).toBeInViewport({ ratio: 1 });
  await expect(mainNodeShortcut).toBeInViewport({ ratio: 1 });
  await screenshot(page, info, 'main-node-topbar-desktop');
  await mainNodeShortcut.press('Enter');
  await expect(page).toHaveURL(/\/main-node$/);
  await expect(page.getByRole('heading', { name: '尚未配置 Main Node' })).toBeVisible();
  await expect(page.getByRole('button', { name: '配置工作空间和项目' })).toBeVisible();
  await expect(page.getByRole('link', { name: '新建主会话' })).toHaveCount(0);
  await page.getByRole('link', { name: '返回工作空间' }).click();
  await expect(activityHeading).toBeVisible();

  await page.goto('/?workspace=missing');
  await expect(page.getByRole('heading', { name: '工作空间不可用' })).toBeVisible();
  await mainNodeShortcut.click();
  await expect(page).toHaveURL(/\/main-node$/);
  await expect(page.getByRole('heading', { name: '尚未配置 Main Node' })).toBeVisible();

  const remote = await monitor.addWorkspace('用于验证窄屏顶栏的远程工作空间', targetTitle);
  await page.setViewportSize({ width: 761, height: 800 });
  await page.goto(`/?workspace=${remote.id}&session=${ids.modern}`);
  await expect(signedIn.session.heading(targetTitle)).toBeVisible();
  const navigation = topbar.getByRole('button', { name: '切换导航' });
  await expect(navigation).toHaveAttribute('aria-expanded', 'false');
  await navigation.click();
  await expect(navigation).toHaveAttribute('aria-expanded', 'true');
  const manage = topbar.getByRole('button', { name: '管理工作空间' });
  for (const control of [workspaceSelector, manage, mainNodeShortcut, refresh]) {
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  const manageBox = (await manage.boundingBox())!;
  const shortcutBox = (await mainNodeShortcut.boundingBox())!;
  expect(manageBox.x + manageBox.width).toBeLessThanOrEqual(shortcutBox.x);
  await mainNodeShortcut.click();
  await expect(page).toHaveURL(/\/main-node$/);
});

test('Main Node persists a fixed project and creates and continues only on that workspace', { tag: '@quick' }, async ({
  page,
  signedIn,
  monitor,
  local,
}, info) => {
  const target = await monitor.addWorkspace('调度节点', targetTitle);
  const project = path.join(target.data.root, 'project');
  await writeMemoryIndex(project);
  await writeMemoryIndex(path.join(local.data.root, 'project'), [
    { ...fixtureMemoryTopics[0], name: '本机索引中的其他主题' },
  ]);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', project, ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.test');
  git('commit', '--no-gpg-sign', '--allow-empty', '-m', 'Initial');
  git('branch', 'release');
  target.data.state
    .prepare('UPDATE threads SET cwd=? WHERE id=?')
    .run(path.join(target.data.root, 'other-project'), ids.legacy);
  target.data.state
    .prepare('UPDATE threads SET cwd=? WHERE id=?')
    .run(path.join(target.data.root, 'other-project'), ids.outside);

  await page.getByRole('button', { name: '设置与访问管理' }).click();
  await saveTarget(page, target.id);
  await expect(config(page).getByRole('link', { name: '打开 Main Node 任务台' })).toHaveCount(0);
  await page.getByTitle('关闭设置').click();
  await signedIn.workspace.mainNodeShortcut.click();
  await page.getByRole('button', { name: '退出全览', exact: true }).click();
  await expect(page).toHaveURL('/main-node?overview=0');
  await expect(page.getByRole('heading', { name: mainHeading })).toBeVisible();
  const list = page.getByRole('region', { name: '主会话列表' });
  await expect(list.getByRole('link', { name: targetTitle })).toBeVisible();
  await expect(list.getByText('检查旧版本会话解析')).toHaveCount(0);
  await expect(list.getByText(localTitle)).toHaveCount(0);
  await screenshot(page, info, 'main-node-task-desk');

  await page.goto(mainNode + '?session=' + ids.legacy);
  await expect(page.getByText('此会话不属于当前 Main Node 项目。')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '发送给 Codex 的消息' })).toHaveCount(0);
  await new MainNodeShortcutsPage(page).openMainSession();
  const composer = page.getByRole('region', { name: '新建主会话' });
  const editor = page.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await expect(page.getByText('调度节点 / work', { exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: '本机工作空间' })).toHaveCount(0);
  await composer.getByLabel('新会话权限').selectOption('workspace-write-network');
  await composer.getByRole('button', { name: '当前分支：main' }).click();
  const branches = page.getByRole('dialog', { name: '切换 Git 分支' });
  await branches.getByLabel('目标分支').selectOption('release');
  await branches.getByRole('button', { name: '切换分支', exact: true }).click();
  await expect(composer.getByRole('button', { name: '当前分支：release' })).toBeVisible();
  expect(git('branch', '--show-current')).toBe('release');

  const memory = await openMemoryPicker(composer);
  await expectMemoryWidth(page, composer, memory);
  await expect(memory.getByRole('checkbox')).toHaveCount(3);
  const topic = memory.getByRole('checkbox', { name: 'Codex Monitor', exact: true });
  await expect(topic).toBeFocused();
  await expect(topic).toHaveAccessibleDescription(fixtureMemoryTopics[0].scope);
  await topic.press('Space');
  await expect(topic).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(memoryTrigger(composer)).toBeFocused();
  await expect(composer.getByText('已选 Codex Monitor', { exact: true })).toBeVisible();
  await screenshot(page, info, 'main-node-memory-new-1440');

  await composer.getByRole('button', { name: '发送设置', exact: true }).click();
  await composer.getByLabel('新会话模型').selectOption('gpt-6.1-sol');
  await composer.getByLabel('新会话思考级别').selectOption('high');
  await composer.getByRole('button', { name: '关闭发送设置', exact: true }).click();
  const first = '验证发布前检查任务';
  await editor.fill(first);

  const uploads = `/api/workspaces/${target.id}/uploads`;
  const waitForUpload = () =>
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === uploads && response.request().method() === 'POST',
    );
  const fileUpload = waitForUpload();
  await composer.getByLabel('上传图片或文件').setInputFiles({
    name: 'release.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('release checklist'),
  });
  const fileResponse = await fileUpload;
  expect(fileResponse.status()).toBe(201);
  const file = await fileResponse.json();
  const attachments = composer.getByRole('list', { name: '待发送附件' });
  await expect(attachments).toContainText('release.txt');
  await composer.getByRole('button', { name: '添加内容', exact: true }).click();
  await composer.getByRole('button', { name: '引用会话', exact: true }).click();
  const reference = page.getByRole('dialog', { name: '引用会话' });
  const referenceUpload = waitForUpload();
  await reference.getByRole('button', { name: `引用会话 ${localTitle}（本机工作空间）` }).click();
  const referenceResponse = await referenceUpload;
  expect(referenceResponse.status()).toBe(201);
  const exported = await referenceResponse.json();
  await expect(reference).toBeHidden();
  await expect(attachments).toContainText(`会话-本机工作空间-${localTitle}.md`);

  const submission = page.waitForRequest(
    (request) =>
      /^\/api\/main-node\/[^/]+\/sessions$/.test(new URL(request.url()).pathname) &&
      request.method() === 'POST',
  );
  await composer.getByRole('button', { name: '创建并发送' }).click();
  expect((await submission).postDataJSON()).toMatchObject({
    prompt: first,
    attachments: [file.id, exported.id],
    memoryTopicIds: [expect.any(String)],
  });
  await expect(page.getByText('测试回复：' + first)).toBeVisible();
  const createdId = new URL(page.url()).searchParams.get('session')!;
  expect(createdId).not.toBe(ids.modern);
  expect(new URL(page.url()).searchParams.get('workspace')).toBe(target.id);
  expect(target.control.creates).toBe(1);
  expect(target.control.lastCreation).toEqual({
    permissionMode: 'workspace-write-network',
    model: 'gpt-6.1-sol',
    thinking: 'high',
  });
  expect(local.control.creates).toBe(0);
  const [sent] = fixtureUserMessages(target.data, createdId);
  expect(sent).toMatch(/^验证发布前检查任务\n\n附件/);
  expect(sent).toContain('需要更多上下文时，按需查阅与当前需求相关的记忆。路径相对于当前会话的工作目录。');
  for (const value of Object.values(fixtureMemoryTopics[0])) expect(sent).toContain(value);
  expect(sent).not.toContain('memory/dss/');
  expect(sent).not.toContain('memory/cjp-vm-gitee-proxy/');
  await captureMemoryPrompt(info, sent);

  await editor.fill('更新检查结果');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByText('测试回复：更新检查结果')).toBeVisible();
  expect(new URL(page.url()).searchParams.get('session')).toBe(createdId);
  expect(target.control.sends).toBe(2);
  expect(local.control.sends).toBe(0);
  expect(fixtureUserMessages(target.data, createdId)).toEqual([sent, '更新检查结果']);
  await screenshot(page, info, 'main-node-session');

  await page.reload();
  await expect(page.getByText('测试回复：更新检查结果')).toBeVisible();
  await signedIn.account.logOut();
  await signedIn.account.logIn(monitor.credentials);
  await expect(page.getByText('测试回复：更新检查结果')).toBeVisible();
  await page.getByRole('button', { name: '系统设置' }).click();
  await expect(config(page).getByLabel('Main Node 工作空间')).toHaveValue(target.id);
  await expect(config(page).getByLabel('Main Node 项目')).toHaveValue(projectId);
  await config(page).getByRole('button', { name: '清除配置' }).click();
  await expect(page.getByRole('status').filter({ hasText: '已清除 Main Node 配置' })).toBeVisible();
  await page.getByTitle('关闭设置').click();
  await expect(page.getByRole('heading', { name: '尚未配置 Main Node' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: '尚未配置 Main Node' })).toBeVisible();
});

test('Main Node retains loaded history and drafts on disconnect and discards the selection on target changes', async ({
  page,
  signedIn,
  monitor,
  local,
}) => {
  const target = await monitor.addWorkspace('调度节点', targetTitle);
  await page.goto(mainNode + '?overview=0');
  await page.getByRole('button', { name: '配置工作空间和项目' }).click();
  await saveTarget(page, target.id);
  await page.getByTitle('关闭设置').click();
  await page.getByRole('link', { name: targetTitle }).click();
  const originalLink = page.url();
  const send = page.getByRole('button', { name: /^(发送消息|追加消息)$/ });
  const editor = page.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await expect(send).toBeVisible();
  await editor.fill('断线后继续编写');
  await expect(send).toBeEnabled();
  await target.stop();
  await expect(page.getByText(/节点离线。已加载的记录和草稿/)).toBeVisible();
  await expect(
    page.getByRole('region', { name: '主会话列表' }).getByRole('link', { name: targetTitle }),
  ).toBeVisible();
  await expect(editor).toHaveValue('断线后继续编写');
  await expect(send).toBeDisabled();
  await target.start();
  await expect(send).toBeEnabled();
  await expect(editor).toHaveValue('断线后继续编写');

  await page.getByRole('button', { name: '系统设置' }).click();
  await saveTarget(page, local.id);
  await page.getByTitle('关闭设置').click();
  await expect(page).toHaveURL('/main-node?overview=0');
  await expect(page.getByRole('link', { name: localTitle })).toBeVisible();
  await expect(editor).toHaveCount(0);
  await page.goto(originalLink);
  await expect(page.getByText('此链接的会话或目标与当前 Main Node 配置不符。')).toBeVisible();
  await expect(editor).toHaveCount(0);

  local.control.projects = async () => [];
  await page.reload();
  await expect(
    page.getByText('已配置的项目已失效或目录已变更，请在设置中重新选择。'),
  ).toBeVisible();
  await new MainNodeShortcutsPage(page).openMainSession();
  await editor.fill('失效项目的草稿');
  await expect(page.getByRole('button', { name: '创建并发送' })).toBeDisabled();
  expect(local.control.sends).toBe(0);
  expect(target.control.sends).toBe(0);
  await page.goto('/?view=attention');
  await expect(signedIn.workspace.activityHeading).toBeVisible();
});

test('viewers can read the configured project and see when it becomes unavailable', async ({
  page,
  signedIn,
  local,
  monitor,
}) => {
  const executionTitle = '只读用户可查的执行会话';
  const target = await monitor.addWorkspace('执行节点', executionTitle);
  appendExecutions(local.data.home, ids.modern, executionEvent(target.id));
  await page.getByRole('button', { name: '设置与访问管理' }).click();
  const settings = page.getByRole('dialog', { name: '设置与访问管理' });
  await settings.getByRole('tab', { name: '访问账户', exact: true }).click();
  const users = settings.getByRole('tabpanel', { name: '访问账户', exact: true });
  const viewer = { username: 'viewer', password: 'fixture-password-for-viewer' };
  await users.getByLabel('用户名').fill(viewer.username);
  await users.getByLabel('密码').fill(viewer.password);
  await users.getByRole('button', { name: '创建账户' }).click();
  await expect(users.getByText(viewer.username, { exact: true })).toBeVisible();
  await settings.getByRole('tab', { name: 'Main Node', exact: true }).click();
  await expect(config(page)).toBeVisible();
  await page.getByTitle('关闭设置').click();
  await signedIn.account.logOut();
  await signedIn.account.logIn(viewer);
  await page.getByRole('button', { name: '设置与访问管理' }).click();
  await expect(config(page)).toHaveCount(0);
  await page.getByTitle('关闭设置').click();
  await signedIn.workspace.mainNodeShortcut.click();
  await expect(page).toHaveURL(/\/main-node$/);
  await expect(page.getByRole('heading', { name: '尚未配置 Main Node' })).toBeVisible();
  await expect(page.getByText('请联系管理员配置工作空间和项目。')).toBeVisible();
  await expect(page.getByRole('button', { name: '配置工作空间和项目' })).toHaveCount(0);

  await signedIn.account.logOut();
  await signedIn.account.logIn(monitor.credentials);
  await page.getByRole('button', { name: '配置工作空间和项目' }).click();
  await saveTarget(page, local.id);
  await page.getByTitle('关闭设置').click();
  await signedIn.account.logOut();
  await signedIn.account.logIn(viewer);
  const returnToWorkspace = page.getByRole('link', { name: '返回工作空间' });
  await returnToWorkspace.click();
  await signedIn.workspace.mainNodeShortcut.click();
  const linkedOverview = page.getByRole('dialog', { name: '任务全览', exact: true });
  await expect(linkedOverview.getByRole('button', { name: localTitle, exact: true })).toBeVisible();
  await linkedOverview.getByRole('button', { name: '退出全览', exact: true }).click();
  await page.getByRole('link', { name: localTitle }).click();
  await expect(
    page.getByRole('region', { name: '会话详情' }).getByRole('heading', { name: localTitle }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: '发送给 Codex 的消息' })).toHaveCount(0);
  await page.getByRole('button', { name: '系统设置', exact: true }).click();
  await expect(settings.getByRole('tab', { name: 'Main Node', exact: true })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();
  await page.getByTitle('关闭设置').click();
  await expect(page.getByRole('link', { name: '新建主会话' })).toHaveCount(0);

  await page
    .getByRole('complementary', { name: '执行记录' })
    .getByRole('button', { name: executionTitle })
    .click();
  const execution = page.getByRole('dialog', { name: '执行会话详情', exact: true });
  await expect(execution.getByRole('heading', { name: executionTitle })).toBeVisible();
  await expect(execution.getByRole('textbox', { name: '发送给 Codex 的消息' })).toHaveCount(0);
  await execution.getByRole('button', { name: '更多会话操作' }).click();
  await expect(execution.getByRole('group', { name: '项目工具' })).toHaveCount(0);
  await execution.getByRole('button', { name: '会话信息', exact: true }).click();
  const information = page.getByRole('dialog', { name: '会话信息', exact: true });
  await expect(information).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(information).toBeHidden();
  await expect(execution).toBeVisible();
  await execution.getByRole('button', { name: '更多会话操作' }).click();
  await execution.getByRole('button', { name: '打开任务全览' }).click();
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  await overview.getByRole('button', { name: '分屏', exact: true }).click();
  const parent = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}`, exact: true });
  await expect(parent.getByText('已接入本机会话。', { exact: true })).toBeVisible();
  await expect(parent.getByRole('button', { name: /^(发送消息|追加消息)$/ })).toHaveCount(0);
  await expect(overview.getByRole('dialog', { name: '执行记录', exact: true })).toHaveCount(0);
  await expect(overview.getByRole('heading', { name: executionTitle, exact: true })).toHaveCount(0);
  await parent.getByRole('button', { name: '子会话', exact: true }).click();
  const records = overview.getByRole('dialog', { name: '执行记录', exact: true });
  await records.getByRole('button', { name: executionTitle, exact: true }).click();
  const child = overview.getByRole('dialog', { name: '执行会话详情', exact: true });
  await expect(child.getByRole('heading', { name: executionTitle })).toBeVisible();
  await expect(child.getByRole('textbox', { name: '发送给 Codex 的消息' })).toHaveCount(0);
  await child.getByRole('button', { name: '更多会话操作' }).click();
  await expect(child.getByRole('button', { name: '会话信息' })).toBeVisible();
  await expect(child.getByRole('button', { name: '关注通知（团队）' })).toHaveCount(0);
  await expect(child.getByRole('group', { name: '项目工具' })).toHaveCount(0);
  await child.getByRole('button', { name: '关闭更多会话操作' }).click();
  await child.getByRole('button', { name: '关闭执行会话详情' }).click();
  await records.getByRole('button', { name: '关闭执行记录' }).click();
  await overview.getByRole('button', { name: '退出全览' }).click();
  await execution.getByRole('button', { name: '关闭执行会话详情' }).click();

  local.control.projects = async () => [];
  await page.reload();
  await expect(
    page.getByText('已配置的项目已失效或目录已变更，请在设置中重新选择。'),
  ).toBeVisible();
  await expect(
    page.getByRole('region', { name: '会话详情' }).getByRole('heading', { name: localTitle }),
  ).toBeVisible();
  await returnToWorkspace.click();
  await expect(signedIn.workspace.activityHeading).toBeVisible();

  for (const route of [
    { workspace: local.id, tabs: ['本机数据源', '已授权设备', '修改密码'] },
    { workspace: 'missing', tabs: ['已授权设备', '修改密码'] },
  ]) {
    await page.goto(`/?workspace=${route.workspace}&view=all`);
    await page.getByRole('button', { name: '设置与访问管理', exact: true }).click();
    await expect(settings.getByRole('tab')).toHaveText(route.tabs);
    await expect(settings.getByRole('tabpanel')).toHaveAccessibleName(route.tabs[0]);
    await settings.getByRole('button', { name: '完成', exact: true }).click();
  }
});
