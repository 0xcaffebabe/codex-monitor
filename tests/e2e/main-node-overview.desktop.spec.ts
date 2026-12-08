import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { appendExecutions, executionEvent, firstDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import {
  captureMainNodeList,
  observeMainNodeExecutionReads,
  openMainNodeList,
} from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';

test('Main Node overview queries only the parent whose execution records are open', async ({
  page,
  signedIn: _signedIn,
  monitor,
  local,
}, info) => {
  const remoteName = 'mac-mini 执行节点';
  const remoteTitle = '执行会话甲';
  const remote = await monitor.addWorkspace(remoteName, remoteTitle);
  const laterTitle = '第二页的执行会话';
  const later = await monitor.addWorkspace('另一执行节点', laterTitle);
  const unrelated = '其他节点的同路径会话';
  const project = path.join(local.data.root, 'project');
  await monitor.addWorkspace('未关联节点', unrelated, undefined, project);
  local.data.state
    .prepare('UPDATE threads SET title=?, cwd=? WHERE id=?')
    .run('本节点其他项目', path.join(local.data.root, 'other-project'), ids.outside);
  const add = local.data.state.prepare(`
    INSERT INTO threads
      (id, title, cwd, rollout_path, created_at, updated_at, updated_at_ms, archived, tokens_used, source, history_mode)
    VALUES (?, ?, ?, '', ?, ?, ?, 1, 0, 'vscode', 'legacy')
  `);
  const now = Math.floor(Date.now() / 1000);
  local.data.state
    .prepare('UPDATE threads SET updated_at=?, updated_at_ms=? WHERE id=?')
    .run(now - 180, (now - 180) * 1000, ids.archived);
  for (let index = 0; index < 60; index++) {
    add.run(
      randomUUID(),
      `归档主会话 ${index + 1}`,
      project,
      now - index - 60,
      now - index - 60,
      (now - index - 60) * 1000,
    );
  }
  remote.data.append('执行会话甲的初始动态。');
  later.data.append('第二页执行会话的对话内容。');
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

  const reads = observeMainNodeExecutionReads(page);
  const list = await openMainNodeList(page, local.id);
  const listUrl = page.url();
  await list.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  const table = overview.getByRole('table', { name: '主会话表格' });
  const rows = table.locator('tbody tr');
  const otherParent = '检查旧版本会话解析';
  const rowA = table.getByRole('row', { name: new RegExp(localTitle) });
  const rowB = table.getByRole('row', { name: new RegExp(otherParent) });
  const child = { name: '子会话', exact: true };
  await expect(table.getByRole('columnheader')).toHaveText([
    '主会话标题',
    '状态',
    '更新时间',
    '子会话',
  ]);
  await expect(rowA).toHaveCount(1);
  await expect(rowB).toHaveCount(1);
  await expect(rowA.getByRole('button', child)).toHaveAccessibleDescription('11 条执行记录');
  await expect(rowB.getByRole('button', child)).toHaveAccessibleDescription('1 条执行记录');
  for (const excluded of [remoteTitle, laterTitle, unrelated, '本节点其他项目', '内部子代理任务']) {
    await expect(table.getByText(excluded, { exact: true })).toHaveCount(0);
  }
  await expect(overview.locator('.timeline-scroll, .running-overview-pane')).toHaveCount(0);
  await expect(page).toHaveURL(/\/main-node\?overview=1$/);
  expect(reads).toEqual([]);
  await captureMainNodeList(page, info, 'main-node-overview-table');

  const search = overview.getByRole('textbox', { name: '搜索主会话' });
  await search.fill(otherParent);
  await expect(rows).toHaveCount(1);
  await expect(rowB).toBeVisible();
  await search.press('Escape');
  await expect(rowA).toBeVisible();
  expect(reads).toEqual([]);

  const records = overview.getByRole('dialog', { name: '执行记录', exact: true });
  const aButton = rowA.getByRole('button', child);
  await aButton.click();
  await expect(records.getByText(localTitle, { exact: true })).toBeVisible();
  await expect(records.getByText(`${remoteName} / project`, { exact: true })).toBeVisible();
  await expect(records.getByText('执行会话甲的初始动态。', { exact: true })).toBeVisible();
  remote.data.append('执行会话甲的最新动态。');
  await expect(records.getByText('执行会话甲的最新动态。', { exact: true })).toBeVisible();
  expect(new Set(reads.map(({ parentId }) => parentId))).toEqual(new Set([ids.modern]));
  await captureMainNodeList(page, info, 'main-node-overview-child-records');

  await records.getByRole('button', { name: '下一页', exact: true }).click();
  const laterEntry = records.getByRole('button', { name: laterTitle, exact: true });
  await expect(laterEntry).toBeVisible();
  expect(reads).toContainEqual({ parentId: ids.modern, offset: 10 });
  await laterEntry.click();
  const execution = overview.getByRole('dialog', { name: '执行会话详情', exact: true });
  await expect(execution.getByRole('heading', { name: laterTitle })).toBeVisible();
  await expect(execution.getByText('第二页执行会话的对话内容。', { exact: true })).toBeVisible();
  await execution.getByRole('button', { name: '关闭执行会话详情' }).click();
  await expect(laterEntry).toBeFocused();
  await records.getByRole('button', { name: '关闭执行记录' }).click();
  await expect(records).toBeHidden();
  await expect(aButton).toBeFocused();
  const afterA = reads.length;

  const bButton = rowB.getByRole('button', child);
  await bButton.click();
  await expect(records.getByText(otherParent, { exact: true })).toBeVisible();
  await expect(records.getByRole('listitem')).toHaveCount(1);
  await expect(laterEntry).toBeVisible();
  await expect(records.getByRole('button', { name: remoteTitle, exact: true })).toHaveCount(0);
  expect(reads.slice(afterA).map(({ parentId }) => parentId)).toEqual([ids.legacy]);
  await page.keyboard.press('Escape');
  await expect(records).toBeHidden();
  await expect(bButton).toBeFocused();
  const afterB = reads.length;

  await overview.getByRole('button', { name: '已归档', exact: true }).click();
  await expect(rows).toHaveCount(60);
  await overview.getByRole('button', { name: '加载更多会话' }).click();
  await expect(rows).toHaveCount(61);
  const last = table.getByRole('row', { name: /已归档的历史会话/ }).getByRole('button', child);
  await last.scrollIntoViewIfNeeded();
  const scroll = overview.locator('.session-list');
  const position = await scroll.evaluate((element) => element.scrollTop);
  expect(position).toBeGreaterThan(0);
  expect(reads).toHaveLength(afterB);
  await last.click();
  await expect(records.getByText('此主会话暂无已确认的执行记录。')).toBeVisible();
  await records.getByRole('button', { name: '关闭执行记录' }).click();
  await expect(last).toBeFocused();
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(position);

  await overview.getByRole('button', { name: '全部', exact: true }).click();
  await page.goBack();
  await expect(overview).toBeHidden();
  await expect(page).toHaveURL(listUrl);
  await list.getByRole('button', { name: '全览', exact: true }).click();
  await rowB.getByRole('link', { name: otherParent, exact: true }).click();
  await expect(overview).toBeHidden();
  await expect(
    page
      .getByRole('region', { name: '会话详情', exact: true })
      .getByRole('heading', { name: otherParent, exact: true }),
  ).toBeVisible();
  expect(new URL(page.url()).searchParams.get('session')).toBe(ids.legacy);

  await page.goto(`/?workspace=${local.id}&view=all`);
  const workspaceUrl = page.url();
  await page.getByRole('button', { name: '查看运行中的会话' }).click();
  await page.getByRole('button', { name: '全览', exact: true }).click();
  await expect(page).toHaveURL(/\/overview\?/);
  await overview
    .getByRole('navigation', { name: '全览会话' })
    .getByRole('button', { name: new RegExp(unrelated) })
    .click();
  await expect(overview.getByRole('heading', { name: unrelated })).toBeVisible();
  await overview.getByRole('button', { name: '退出全览' }).click();
  await expect(page).toHaveURL(workspaceUrl);
});
