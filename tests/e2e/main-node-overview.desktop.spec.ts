import path from 'node:path';
import { appendExecutions, executionEvent, firstDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { captureMainNodeList, openMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';

test('Main Node overview follows its project and confirmed execution pages', async ({
  page,
  signedIn: _signedIn,
  monitor,
  local,
}, info) => {
  const remoteName = 'mac-mini 执行节点';
  const remoteTitle = '执行会话中的专属时间线';
  const remote = await monitor.addWorkspace(remoteName, remoteTitle);
  const laterTitle = '第二页的执行会话';
  const later = await monitor.addWorkspace('另一个执行节点', laterTitle);
  const unrelatedTitle = '其他节点的同项目路径会话';
  await monitor.addWorkspace(
    '未关联节点',
    unrelatedTitle,
    undefined,
    path.join(local.data.root, 'project'),
  );
  local.data.hist
    .prepare('UPDATE thread_turns SET status=?, completed_at=? WHERE thread_id=?')
    .run('completed', Math.floor(Date.now() / 1000), ids.modern);
  local.data.state
    .prepare('UPDATE threads SET title=?, cwd=? WHERE id=?')
    .run('本节点其他项目', path.join(local.data.root, 'other-project'), ids.outside);
  remote.data.append('这条进展只属于远端执行会话。');
  appendExecutions(
    local.data.home,
    ids.modern,
    executionEvent(remote.id, { at: firstDispatch + 1000 }),
    ...Array.from({ length: 9 }, (_, index) =>
      executionEvent(`retired-${index}`, { at: firstDispatch + index + 1 }),
    ),
    executionEvent(later.id),
  );
  appendExecutions(local.data.home, ids.legacy, executionEvent(later.id, { source: ids.legacy }));

  const list = await openMainNodeList(page, local.id);
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  const close = overview.getByRole('button', { name: '退出全览' });
  const pickerTrigger = overview.getByRole('button', { name: '选择主会话' });
  const mainPane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}` });
  const remotePane = overview.getByRole('region', { name: `${remoteName} · ${remoteTitle}` });
  const laterPane = overview.getByRole('region', { name: `另一个执行节点 · ${laterTitle}` });
  const switcher = overview.getByRole('navigation', { name: '全览会话' });
  const more = { name: '更多会话操作', exact: true };
  const openOverview = { name: '打开任务全览', exact: true };

  const listUrl = page.url();
  await list.getByRole('button', { name: '全览', exact: true }).click();
  await expect(pickerTrigger).toBeVisible();
  await page.goBack();
  await expect(overview).toBeHidden();
  await expect(page).toHaveURL(listUrl);

  await list.getByRole('link', { name: localTitle, exact: true }).click();
  const mainUrl = page.url();
  const detail = page.getByRole('region', { name: '会话详情', exact: true });
  const originalEditor = detail.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await originalEditor.fill('保留原主会话草稿');
  await detail.getByRole('button', more).click();
  await detail.getByRole('button', openOverview).click();
  await expect(page).toHaveURL(/\/main-node\?.*overview=1/);
  await expect(mainPane.locator('.detail-heading-meta').getByText('进行中', { exact: true })).toBeVisible();
  await expect(mainPane.getByText('已接入本机会话。', { exact: true })).toBeVisible();
  await expect(switcher.getByRole('button')).toHaveCount(2);
  await expect(switcher.getByRole('button', { name: new RegExp(laterTitle) })).toHaveCount(0);
  await expect(overview.getByText(unrelatedTitle, { exact: true })).toHaveCount(0);
  await captureMainNodeList(page, info, 'main-node-overview-focus');

  await switcher.getByRole('button', { name: new RegExp(remoteTitle) }).click();
  await expect(remotePane.getByText('这条进展只属于远端执行会话。', { exact: true })).toBeVisible();
  await overview.getByRole('button', { name: '切换到分屏' }).click();
  await expect(mainPane).toBeVisible();
  await expect(remotePane).toBeVisible();
  const executionPager = overview.getByRole('navigation', { name: '全览执行会话分页' });
  const executionPage = executionPager.getByText('执行会话第 1 页', { exact: true });
  await expect(executionPage).toBeInViewport({ ratio: 1 });
  expect((await executionPage.boundingBox())!.height).toBeLessThanOrEqual(24);
  await captureMainNodeList(page, info, 'main-node-overview-grid');
  await remotePane.getByRole('button', { name: /^(发送消息|追加消息)$/ }).click();
  const compose = page.getByRole('dialog', { name: `${remoteName} · ${remoteTitle}`, exact: true });
  const prompt = '只发给远端执行节点的隔离验收消息';
  await compose.getByRole('textbox', { name: '发送给 Codex 的消息' }).fill(prompt);
  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname ===
        `/api/workspaces/${remote.id}/sessions/${ids.modern}/messages`,
  );
  await compose.getByRole('button', { name: /^(发送消息|追加消息)$/ }).click();
  expect((await sent).ok()).toBe(true);
  await expect(remotePane.getByText(`测试回复：${prompt}`)).toBeVisible();
  expect(remote.control.sends).toBe(1);
  expect(local.control.sends).toBe(0);
  await overview.getByRole('button', { name: '切换到主会话' }).click();
  await expect(remotePane).toBeVisible();
  await executionPager.getByRole('button', { name: '下一页执行会话' }).click();
  await switcher.getByRole('button', { name: new RegExp(laterTitle) }).click();
  await expect(laterPane).toBeVisible();

  await pickerTrigger.click();
  const picker = overview.getByRole('dialog', { name: '选择主会话' });
  const mains = picker.getByRole('list', { name: '主会话' });
  await expect(mains.getByRole('button')).toHaveCount(3);
  await expect(mains.getByText('内部子代理任务')).toHaveCount(0);
  await expect(mains.getByText('本节点其他项目')).toHaveCount(0);
  await expect(mains.getByText(unrelatedTitle)).toHaveCount(0);
  await mains.getByRole('button', { name: /查看主会话 检查旧版本会话解析/ }).click();
  await expect(overview.getByRole('heading', { name: '检查旧版本会话解析' })).toBeVisible();
  await expect(switcher.getByRole('button', { name: new RegExp(laterTitle) })).toBeVisible();
  await expect(switcher.getByRole('button', { name: new RegExp(remoteTitle) })).toHaveCount(0);
  await close.click();
  await expect(page).toHaveURL(mainUrl);
  await expect(originalEditor).toHaveValue('保留原主会话草稿');

  const records = page.getByRole('complementary', { name: '执行记录', exact: true });
  await records.getByRole('button', { name: '下一页', exact: true }).click();
  const openLater = records.getByRole('button', { name: laterTitle, exact: true });
  await openLater.click();
  const execution = page.getByRole('dialog', { name: '执行会话详情', exact: true });
  await expect(execution.getByRole('heading', { name: laterTitle })).toBeVisible();
  const executionEditor = execution.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await executionEditor.fill('保留第二页执行会话草稿');
  await execution.getByRole('button', more).click();
  await execution.getByRole('button', openOverview).click();
  await expect(laterPane.getByRole('heading', { name: laterTitle })).toBeVisible();
  await close.click();
  await expect(executionEditor).toHaveValue('保留第二页执行会话草稿');
  await execution.getByRole('button', { name: '关闭执行会话详情' }).click();
  await expect(openLater).toBeFocused();
  await expect(page).toHaveURL(mainUrl);

  await detail.getByRole('button', more).click();
  await detail.getByRole('button', openOverview).click();
  await switcher.getByRole('button', { name: new RegExp(remoteTitle) }).click();
  await remotePane.getByRole('button', more).click();
  await remotePane.getByRole('button', { name: '打开会话详情' }).click();
  await expect(execution.getByRole('heading', { name: remoteTitle })).toBeVisible();
  await expect(overview).toBeHidden();
  await expect(page).toHaveURL(mainUrl);

  await page.goto(`/?workspace=${local.id}&view=all`);
  const workspaceUrl = page.url();
  await page.getByRole('button', { name: '查看运行中的会话' }).click();
  await page.getByRole('button', { name: '全览', exact: true }).click();
  await expect(page).toHaveURL(/\/overview\?/);
  await switcher.getByRole('button', { name: new RegExp(unrelatedTitle) }).click();
  await expect(overview.getByRole('heading', { name: unrelatedTitle })).toBeVisible();
  await close.click();
  await expect(page).toHaveURL(workspaceUrl);
});
