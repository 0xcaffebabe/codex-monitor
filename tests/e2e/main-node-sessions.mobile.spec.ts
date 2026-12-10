import path from 'node:path';
import { appendExecutions, executionEvent, recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { captureMainNodeList, openMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';

test('Main Node shows pending approvals and filters by session status at 320 pixels', async ({
  page, signedIn: _signedIn, local,
}, info) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const list = await openMainNodeList(page, local.id);
  const row = list.getByRole('link', { name: '检查旧版本会话解析', exact: true });
  await expect(row).toBeVisible();
  const signal = new AbortController();
  const reply = local.control.approvals.request('item/commandExecution/requestApproval', {
    threadId: ids.legacy, turnId: 'mobile-turn', itemId: 'mobile-approval', command: 'git status',
  }, signal.signal);
  await expect(row.getByText('待审批', { exact: true })).toBeVisible();
  await expect(row).toHaveAccessibleDescription(/待审批/);
  await expect(row).not.toHaveAccessibleDescription(/进行中/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await captureMainNodeList(page, info, 'main-node-approval-320px');
  const runningRead = page.waitForResponse((response) => {
    const { pathname, searchParams } = new URL(response.url());
    return /^\/api\/main-node\/[^/]+\/sessions$/.test(pathname) && searchParams.get('status') === 'running';
  });
  await list.getByRole('button', { name: '进行中', exact: true }).click();
  await runningRead;
  await expect(list.getByRole('link', { name: localTitle, exact: true })).toBeVisible();
  await expect(row).toHaveCount(0);
  signal.abort();
  await reply;
});

test('Main Node search, long titles and keyboard navigation fit a 320-pixel viewport', async ({
  page,
  signedIn: _signedIn,
  local,
}, info) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const title = '移动端发布回归 '.repeat(12) + '结果确认';
  local.data.state.prepare('UPDATE threads SET title=? WHERE id=?').run(title, ids.modern);
  local.data.state
    .prepare('UPDATE threads SET cwd=? WHERE id=?')
    .run(path.join(local.data.root, 'other-project'), ids.outside);
  const list = await openMainNodeList(page, local.id);
  const search = list.getByRole('textbox', { name: '搜索主会话' });
  const row = list.getByRole('link', { name: title, exact: true });
  await expect(row).toBeVisible();
  const heading = row.getByText(title, { exact: true });
  await expect(heading).toHaveAttribute('title', title);
  expect(await heading.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await captureMainNodeList(page, info, 'main-node-list-320px');

  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await search.fill('结果确认');
  await expect(list.getByRole('link')).toHaveCount(1);
  for (let step = 0; step < 5; step++) await page.keyboard.press('Tab');
  await expect(row).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(list).toBeHidden();
  await expect(page.getByRole('region', { name: '会话详情', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '新建会话', exact: true })).toBeHidden();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '返回会话列表' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(search).toHaveValue('结果确认');
  await expect(row).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test('Main Node mobile running entry refreshes when an execution starts and finishes', async ({
  page, signedIn: _signedIn, local, monitor,
}) => {
  const worker = await monitor.addWorkspace('远端执行节点', '远端执行会话');
  const now = Math.floor(Date.now() / 1000) * 1000;
  const parentTime = now - 20 * 60_000;
  const runningTime = now - 3 * 60_000;
  const finishedTime = now - 45_000;
  for (const [workspace, time] of [[local, parentTime], [worker, 8.64e15 + 1]] as const) {
    workspace.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(time, ids.modern);
  }
  const complete = (workspace: typeof local, time: number) => {
    workspace.data.hist.prepare('UPDATE thread_turns SET status=?, completed_at=? WHERE thread_id=?')
      .run('completed', Math.floor(time / 1000), ids.modern);
  };
  complete(local, parentTime);
  const list = await openMainNodeList(page, local.id);
  await expect(list.getByRole('link', { name: localTitle }).locator('time'))
    .toHaveAttribute('datetime', new Date(parentTime).toISOString());
  const running = page.getByRole('button', { name: '查看运行中的会话' });
  await expect(running).toHaveAccessibleDescription('0 个运行中的会话');
  await running.click();
  const dialog = page.getByRole('dialog', { name: '运行中的会话', exact: true });
  const parent = dialog.getByRole('button', { name: new RegExp(localTitle) });
  await expect(parent).toHaveCount(0);

  appendExecutions(local.data.home, ids.modern, executionEvent(worker.id));
  recordFixtureDispatch(monitor.service,
    { workspaceId: local.id, sessionId: ids.modern, turnId: 'turn-1' },
    { workspaceId: worker.id, sessionId: ids.modern, turnId: 'turn-1' });
  await expect(parent).toContainText('20 分钟前');
  worker.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(runningTime, ids.modern);
  await expect(parent).toContainText('3 分钟前');
  await parent.click();
  const header = page.getByRole('region', { name: '会话详情', exact: true }).locator('.detail-heading-meta');
  await expect(header.getByText('进行中', { exact: true })).toBeVisible();
  await expect(header.locator('time')).toHaveAttribute('datetime', new Date(runningTime).toISOString());
  await expect(running).toHaveAccessibleDescription('1 个运行中的会话');
  complete(worker, finishedTime);
  worker.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(finishedTime, ids.modern);
  await expect(header.getByText('已完成', { exact: true })).toBeVisible();
  await expect(header.locator('time')).toHaveAttribute('datetime', new Date(finishedTime).toISOString());
  await expect(running).toHaveAccessibleDescription('0 个运行中的会话');
});
