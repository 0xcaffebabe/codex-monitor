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

const otherParent = '检查旧版本会话解析';
const children = { name: '子会话', exact: true };
const more = { name: '更多会话操作', exact: true };

test('Main Node opens multiple parent timelines and queries only the selected parent’s children', async ({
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

  const firstBody = '主会话甲已完成配置读取，正在核对任务台入口。';
  const secondBody = '主会话乙已核对旧版记录，正在整理历史会话。';
  for (let index = 1; index <= 18; index++) local.data.append(`主会话甲的验收进展 ${index}`);
  local.data.append(firstBody);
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
  appendExecutions(local.data.home, ids.legacy, executionEvent(later.id, { source: ids.legacy }), {
    timestamp: new Date().toISOString(),
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: secondBody }],
    },
  });

  const reads = observeMainNodeExecutionReads(page);
  const list = await openMainNodeList(page, local.id);
  const listUrl = page.url();
  await list.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  const paneA = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}`, exact: true });
  const paneB = overview.getByRole('region', {
    name: `本机工作空间 · ${otherParent}`,
    exact: true,
  });
  const archive = overview.getByRole('region', { name: /本机工作空间 · 已归档的历史会话/ });
  const aButton = paneA.locator('.detail-actions').getByRole('button', children);
  const bButton = paneB.locator('.detail-actions').getByRole('button', children);
  await expect(paneA.getByText(firstBody, { exact: true })).toBeInViewport({ ratio: 0.8 });
  await expect(paneB.getByText(secondBody, { exact: true })).toBeInViewport({ ratio: 0.8 });
  await expect(aButton).toHaveAccessibleDescription('11 条执行记录');
  await expect(bButton).toHaveAccessibleDescription('1 条执行记录');
  await expect(aButton).toBeInViewport({ ratio: 1 });
  await expect(bButton).toBeInViewport({ ratio: 1 });
  await expect(
    archive.locator('.detail-heading-meta').getByText('已归档', { exact: true }),
  ).toBeVisible();
  await expect(overview.locator('.running-overview-pane')).toHaveCount(3);
  for (const excluded of [remoteTitle, laterTitle, unrelated, '本节点其他项目', '内部子代理任务']) {
    await expect(overview.getByRole('heading', { name: excluded, exact: true })).toHaveCount(0);
  }
  await expect(page).toHaveURL(/\/main-node\?overview=1$/);
  expect(reads).toEqual([]);
  await captureMainNodeList(page, info, 'main-node-overview-desktop-timelines');

  const timeline = paneA.locator('.timeline-scroll');
  await timeline.hover();
  await page.mouse.wheel(0, -400);
  await expect(paneA.getByRole('button', { name: '回到最新', exact: true })).toBeVisible();
  const position = await timeline.evaluate((element) => element.scrollTop);
  const records = overview.getByRole('dialog', { name: '执行记录', exact: true });
  await aButton.click();
  await expect(records.getByText(localTitle, { exact: true })).toBeVisible();
  await expect(records.getByText(`${remoteName} / project`, { exact: true })).toBeVisible();
  await expect(records.getByText('执行会话甲的初始动态。', { exact: true })).toBeVisible();
  remote.data.append('执行会话甲的最新动态。');
  await expect(records.getByText('执行会话甲的最新动态。', { exact: true })).toBeVisible();
  expect(new Set(reads.map(({ parentId }) => parentId))).toEqual(new Set([ids.modern]));
  await captureMainNodeList(page, info, 'main-node-overview-desktop-children');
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
  await expect.poll(() => timeline.evaluate((element) => element.scrollTop)).toBe(position);
  const afterA = reads.length;

  await bButton.click();
  await expect(records.getByText(otherParent, { exact: true })).toBeVisible();
  await expect(records.getByRole('listitem')).toHaveCount(1);
  await expect(laterEntry).toBeVisible();
  expect(reads.slice(afterA).map(({ parentId }) => parentId)).toEqual([ids.legacy]);
  await page.keyboard.press('Escape');
  await expect(records).toBeHidden();
  await expect(bButton).toBeFocused();
  const afterB = reads.length;

  const message = { name: /^(发送消息|追加消息)$/ };
  const compose = overview.getByRole('dialog', {
    name: `本机工作空间 · ${localTitle}`,
    exact: true,
  });
  const draft = compose.getByRole('textbox', { name: '发送给 Codex 的消息' });
  const prompt = '这是应该发往主会话甲的草稿。';
  await paneA.getByRole('button', message).click();
  await draft.fill(prompt);
  await compose.getByRole('button', { name: '收起消息编辑器' }).click();
  await overview.getByRole('button', { name: '切换到主会话' }).click();
  const navigation = overview.getByRole('navigation', { name: '全览会话' });
  await navigation.getByRole('button', { name: new RegExp(otherParent) }).click();
  await expect(paneA).toHaveCount(0);
  await expect(paneB.getByText(secondBody, { exact: true })).toBeVisible();
  await navigation.getByRole('button', { name: new RegExp(localTitle) }).click();
  await paneA.getByRole('button', message).click();
  await expect(draft).toHaveValue(prompt);
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new RegExp(`^/api/main-node/[^/]+/sessions/${ids.modern}/messages$`).test(
        new URL(response.url()).pathname,
      ),
  );
  await compose.getByRole('button', message).click();
  expect((await submitted).ok()).toBe(true);
  await expect(paneA.getByText(`测试回复：${prompt}`, { exact: true })).toBeVisible();
  expect(local.control.sends).toBe(1);
  expect(remote.control.sends + later.control.sends).toBe(0);
  expect(reads).toHaveLength(afterB);
  await info.attach('main-node-execution-requests', {
    body: JSON.stringify(reads),
    contentType: 'application/json',
  });

  await page.goBack();
  await expect(overview).toBeHidden();
  await expect(page).toHaveURL(listUrl);
  await list.getByRole('button', { name: '全览', exact: true }).click();
  await navigation.getByRole('button', { name: new RegExp(otherParent) }).click();
  await paneB.getByRole('button', more).click();
  await paneB.getByRole('button', { name: '打开会话详情' }).click();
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
  await navigation.getByRole('button', { name: new RegExp(unrelated) }).click();
  await expect(overview.getByRole('heading', { name: unrelated })).toBeVisible();
  await overview.getByRole('button', { name: '退出全览' }).click();
  await expect(page).toHaveURL(workspaceUrl);
});

test('Main Node mounts only the visible detail page and can load older archived parents', async ({
  page,
  signedIn: _signedIn,
  local,
}) => {
  await page.setViewportSize({ width: 1180, height: 600 });
  const project = path.join(local.data.root, 'project');
  local.data.state
    .prepare('UPDATE threads SET cwd=? WHERE id=?')
    .run(path.join(local.data.root, 'other-project'), ids.outside);
  const add = local.data.state.prepare(`
    INSERT INTO threads
      (id, title, cwd, rollout_path, created_at, updated_at, updated_at_ms, archived, tokens_used, source, history_mode)
    VALUES (?, ?, ?, '', ?, ?, ?, 1, 0, 'vscode', 'legacy')
  `);
  const now = Math.floor(Date.now() / 1000);
  const archived = Array.from({ length: 60 }, (_, index) => {
    const id = randomUUID();
    const at = now - index - 60;
    add.run(id, `归档主会话 ${index + 1}`, project, at, at, at * 1000);
    return id;
  });
  const reads = observeMainNodeExecutionReads(page);
  const detailReads = new Set<string>();
  page.on('request', (request) => {
    const match = new URL(request.url()).pathname.match(
      /^\/api\/workspaces\/local\/sessions\/([a-f0-9-]{36})$/,
    );
    if (match && request.method() === 'GET') detailReads.add(match[1]);
  });

  const list = await openMainNodeList(page, local.id);
  await list.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  const panes = overview.locator('.running-overview-pane');
  await expect(panes).toHaveCount(3);
  await expect
    .poll(() => [...detailReads].sort())
    .toEqual([ids.modern, ids.legacy, ids.archived].sort());
  const next = overview.getByRole('button', { name: '下一页', exact: true });
  await next.click();
  await expect(panes.getByRole('heading')).toHaveText([
    '归档主会话 1',
    '归档主会话 2',
    '归档主会话 3',
  ]);
  await expect
    .poll(() => [...detailReads].sort())
    .toEqual([ids.modern, ids.legacy, ids.archived, ...archived.slice(0, 3)].sort());
  expect(reads).toEqual([]);

  await overview.getByRole('button', { name: '加载更多会话', exact: true }).click();
  await expect(overview.getByText('4–6 / 63 个会话', { exact: true })).toBeVisible();
  const filters = overview.getByRole('button', { name: '筛选主会话', exact: true });
  await filters.click();
  const filterDialog = overview.getByRole('dialog', { name: '筛选主会话', exact: true });
  await filterDialog.getByRole('button', { name: '已归档', exact: true }).click();
  await filterDialog.getByRole('textbox', { name: '搜索主会话' }).fill('已归档的历史会话');
  await expect(panes.getByRole('heading')).toHaveText(['已归档的历史会话']);
  await expect(panes.getByText('旧版会话读取成功。', { exact: true })).toBeVisible();
  expect(reads).toEqual([]);
});
