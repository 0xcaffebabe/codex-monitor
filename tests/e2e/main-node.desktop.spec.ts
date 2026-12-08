import path from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { projectId } from '../control-fixture.js';
import { ids } from '../fixture.js';
import { expect, localTitle, test } from './monitor.js';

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

test('the default homepage and Main Node entry work before a project is configured', async ({
  page,
  signedIn,
}) => {
  await page.goto('/');
  await expect(signedIn.workspace.activityHeading).toBeVisible();
  await page.getByRole('button', { name: '设置与访问管理' }).click();
  await config(page).getByRole('link', { name: '打开 Main Node 任务台' }).click();
  await expect(page).toHaveURL(/\/main-node$/);
  await expect(page.getByRole('heading', { name: '尚未配置 Main Node' })).toBeVisible();
  await expect(page.getByRole('link', { name: '新建主会话' })).toHaveCount(0);
  await page.getByRole('link', { name: '返回监控首页' }).click();
  await expect(signedIn.workspace.activityHeading).toBeVisible();
});

test('Main Node persists a fixed project and creates and continues only on that workspace', async ({
  page,
  signedIn,
  monitor,
  local,
}, info) => {
  const target = await monitor.addWorkspace('调度节点', targetTitle);
  target.data.state
    .prepare('UPDATE threads SET cwd=? WHERE id=?')
    .run(path.join(target.data.root, 'other-project'), ids.legacy);
  target.data.state
    .prepare('UPDATE threads SET cwd=? WHERE id=?')
    .run(path.join(target.data.root, 'other-project'), ids.outside);

  await page.getByRole('button', { name: '设置与访问管理' }).click();
  await saveTarget(page, target.id);
  await config(page).getByRole('link', { name: '打开 Main Node 任务台' }).click();
  await expect(page.getByRole('heading', { name: mainHeading })).toBeVisible();
  const list = page.getByRole('region', { name: '主会话列表' });
  await expect(list.getByRole('link', { name: targetTitle })).toBeVisible();
  await expect(list.getByText('检查旧版本会话解析')).toHaveCount(0);
  await expect(list.getByText(localTitle)).toHaveCount(0);
  await screenshot(page, info, 'main-node-task-desk');

  await page.goto(mainNode + '?session=' + ids.legacy);
  await expect(page.getByText('此会话不属于当前 Main Node 项目。')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '发送给 Codex 的消息' })).toHaveCount(0);
  await page.getByRole('link', { name: '新建主会话' }).click();
  const editor = page.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await expect(page.getByText('调度节点 / work', { exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: '本机工作空间' })).toHaveCount(0);
  const first = '验证发布前检查任务';
  await editor.fill(first);
  await page.getByRole('button', { name: '创建并发送' }).click();
  await expect(page.getByText('测试回复：' + first)).toBeVisible();
  const createdId = new URL(page.url()).searchParams.get('session')!;
  expect(createdId).not.toBe(ids.modern);
  expect(new URL(page.url()).searchParams.get('workspace')).toBe(target.id);
  expect(target.control.creates).toBe(1);
  expect(local.control.creates).toBe(0);

  await editor.fill('更新检查结果');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByText('测试回复：更新检查结果')).toBeVisible();
  expect(new URL(page.url()).searchParams.get('session')).toBe(createdId);
  expect(target.control.sends).toBe(2);
  expect(local.control.sends).toBe(0);
  await screenshot(page, info, 'main-node-session');

  await page.reload();
  await expect(page.getByText('测试回复：更新检查结果')).toBeVisible();
  await page.getByRole('button', { name: '退出登录' }).click();
  await signedIn.account.logIn(monitor.credentials);
  await expect(page.getByText('测试回复：更新检查结果')).toBeVisible();
  await page.getByRole('button', { name: '系统设置' }).click();
  await expect(config(page).getByLabel('Main Node 工作空间')).toHaveValue(target.id);
  await expect(config(page).getByLabel('Main Node 项目')).toHaveValue(projectId);
});

test('Main Node retains loaded history and drafts on disconnect and discards the selection on target changes', async ({
  page,
  signedIn,
  monitor,
  local,
}) => {
  const target = await monitor.addWorkspace('调度节点', targetTitle);
  await page.goto(mainNode);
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
  await expect(page).toHaveURL(/\/main-node$/);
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
  await page.getByRole('link', { name: '新建主会话' }).click();
  await editor.fill('失效项目的草稿');
  await expect(page.getByRole('button', { name: '创建并发送' })).toBeDisabled();
  expect(local.control.sends).toBe(0);
  expect(target.control.sends).toBe(0);
  await page.goto('/');
  await expect(signedIn.workspace.activityHeading).toBeVisible();
});

test('viewers can read the configured project and see when it becomes unavailable', async ({
  page,
  signedIn,
  local,
}) => {
  await page.getByRole('button', { name: '设置与访问管理' }).click();
  await saveTarget(page, local.id);
  const users = page.locator('.settings-body > section').filter({
    has: page.getByRole('heading', { name: '访问账户' }),
  });
  const viewer = { username: 'viewer', password: 'fixture-password-for-viewer' };
  await users.getByLabel('用户名').fill(viewer.username);
  await users.getByLabel('密码').fill(viewer.password);
  await users.getByRole('button', { name: '创建账户' }).click();
  await expect(users.getByText(viewer.username, { exact: true })).toBeVisible();
  await config(page).getByRole('link', { name: '打开 Main Node 任务台' }).click();
  await page.getByRole('button', { name: '退出登录' }).click();
  await signedIn.account.logIn(viewer);
  await page.getByRole('link', { name: localTitle }).click();
  await expect(
    page.getByRole('region', { name: '会话详情' }).getByRole('heading', { name: localTitle }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: '发送给 Codex 的消息' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '系统设置' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '新建主会话' })).toHaveCount(0);

  local.control.projects = async () => [];
  await page.reload();
  await expect(
    page.getByText('已配置的项目已失效或目录已变更，请在设置中重新选择。'),
  ).toBeVisible();
  await expect(
    page.getByRole('region', { name: '会话详情' }).getByRole('heading', { name: localTitle }),
  ).toBeVisible();
});
