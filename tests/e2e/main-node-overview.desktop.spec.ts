import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { appendContextUsage, appendExecutions, executionEvent, firstDispatch, recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import {
  captureMainNodeList,
  expectAnchoredExecutionRecords,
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
  appendContextUsage(remote.data.home, ids.modern, 42_000, 120_000);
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

  for (const [parentId, node] of [[ids.modern, remote.id], [ids.legacy, later.id]]) {
    recordFixtureDispatch(monitor.service,
      { workspaceId: local.id, sessionId: parentId, turnId: 'turn-1' },
      { workspaceId: node, sessionId: ids.modern, turnId: 'turn-1' });
  }
  const reads = observeMainNodeExecutionReads(page);
  const list = await openMainNodeList(page, local.id);
  const listUrl = page.url();
  await list.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  await overview.getByRole('button', { name: '分屏', exact: true }).click();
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
  await expect(archive).toHaveCount(0);
  await expect(overview.locator('.running-overview-pane')).toHaveCount(2);
  await expect(overview.getByText('2 个运行中', { exact: true })).toBeVisible();
  const location = overview.getByRole('group', { name: 'Main Node 工作空间和项目' });
  await expect(location.getByText('work', { exact: true })).toBeVisible();
  const workspaceLabel = location.getByText('本机工作空间', { exact: true });
  await expect(workspaceLabel).toBeVisible();
  expect(await workspaceLabel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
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
  const context = records.getByRole('button', { name: '上下文用量', exact: true });
  await expect(context).toHaveText('上下文 35%');
  await context.click();
  await expect(records.getByRole('meter', { name: '上下文使用率' })).toHaveAttribute('aria-valuenow', '35');
  await page.keyboard.press('Escape');
  await expect(records.getByRole('meter')).toBeHidden();
  await expect(records).toBeVisible();
  remote.data.append('执行会话甲的最新动态。');
  appendContextUsage(remote.data.home, ids.modern, 108_000, 120_000);
  await expect(records.getByText('执行会话甲的最新动态。', { exact: true })).toBeVisible();
  await expect(context).toHaveText('上下文 90%');
  expect(new Set(reads.map(({ parentId }) => parentId))).toEqual(new Set([ids.modern]));
  await captureMainNodeList(page, info, 'main-node-overview-desktop-children');
  await records.getByRole('button', { name: '下一页', exact: true }).click();
  const laterEntry = records.getByRole('button', { name: laterTitle, exact: true });
  await expect(laterEntry).toBeVisible();
  await expect(records.getByText('上下文 —', { exact: true })).toBeVisible();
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
  await overview.getByRole('button', { name: '分屏', exact: true }).click();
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

test('Main Node mounts only the visible detail page and can load older running parents', async ({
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
    VALUES (?, ?, ?, '', ?, ?, ?, 0, 0, 'vscode', 'legacy')
  `);
  const now = Math.floor(Date.now() / 1000);
  const activeTurn = local.data.hist.prepare('INSERT INTO thread_turns VALUES(?, ?, 1, ?, ?, NULL)');
  activeTurn.run(ids.legacy, 'legacy-running', 'inProgress', now);
  local.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(now * 1000 - 1, ids.legacy);
  const pending = Array.from({ length: 61 }, (_, index) => {
    const id = randomUUID();
    const at = now - index - 60;
    add.run(id, `运行主会话 ${index + 1}`, project, at, at, at * 1000);
    activeTurn.run(id, 'fixture-running', 'inProgress', at);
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
  await overview.getByRole('button', { name: '分屏', exact: true }).click();
  const panes = overview.locator('.running-overview-pane');
  await expect(panes).toHaveCount(3);
  await expect
    .poll(() => [...detailReads].sort())
    .toEqual([ids.modern, ids.legacy, pending[0]].sort());
  const next = overview.getByRole('button', { name: '下一页', exact: true });
  await next.click();
  await expect(panes.getByRole('heading')).toHaveText([
    '运行主会话 2',
    '运行主会话 3',
    '运行主会话 4',
  ]);
  await expect
    .poll(() => [...detailReads].sort())
    .toEqual([ids.modern, ids.legacy, ...pending.slice(0, 4)].sort());
  expect(reads).toEqual([]);

  await overview.getByRole('button', { name: '加载更多会话', exact: true }).click();
  await expect(overview.getByText('4–6 / 63 个会话', { exact: true })).toBeVisible();
  await expect(overview.getByText('63 个运行中', { exact: true })).toBeVisible();
  expect(reads).toEqual([]);
});

test('Main Node overview retains the parent after its last execution ends', async ({
  page, signedIn: _signedIn, local, monitor,
}) => {
  const child = await monitor.addWorkspace('执行节点', '仍在运行的子会话');
  const finishParent = local.data.hist.prepare('UPDATE thread_turns SET status=? WHERE thread_id=?');
  finishParent.run('completed', ids.modern);
  appendExecutions(local.data.home, ids.legacy, executionEvent(child.id, { source: ids.legacy }));
  recordFixtureDispatch(monitor.service,
    { workspaceId: local.id, sessionId: ids.legacy, turnId: 'parent-turn' },
    { workspaceId: child.id, sessionId: ids.modern, turnId: 'turn-1' });
  const list = await openMainNodeList(page, local.id);
  await list.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  await overview.getByRole('button', { name: '分屏', exact: true }).click();
  await expect(overview.getByText('1 个运行中', { exact: true })).toBeVisible();
  await expect(overview.getByRole('heading', { name: otherParent })).toBeVisible();
  await expect(overview.getByRole('heading', { name: localTitle })).toHaveCount(0);
  child.data.hist.prepare('UPDATE thread_turns SET status=? WHERE thread_id=?').run('completed', ids.modern);
  await expect(overview.getByText('0 个运行中', { exact: true })).toBeVisible();
  await expect(overview.getByRole('heading', { name: otherParent })).toBeVisible();
  await overview.getByRole('button', { name: '移出全览', exact: true }).click();
  await expect(overview.getByText('暂无运行中的主会话。')).toBeVisible();
  await expect(overview.locator('.running-overview-pane')).toHaveCount(0);
});

test('execution records anchor to both edges of the Main Node grid and flip above a lower row', async ({
  page, signedIn: _signedIn, local, monitor,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const targetTitle = '核对浮层打开的真实执行会话';
  const worker = await monitor.addWorkspace('执行节点', targetTitle);
  const now = Math.floor(Date.now() / 1000);
  const project = path.join(local.data.root, 'project');
  const add = local.data.state.prepare(`
    INSERT INTO threads
      (id, title, cwd, rollout_path, created_at, updated_at, updated_at_ms, archived, tokens_used, source, history_mode)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'vscode', 'legacy')
  `);
  const active = local.data.hist.prepare('INSERT INTO thread_turns VALUES(?, ?, 1, ?, ?, NULL)');
  const docs = [ids.modern];
  for (let i = 1; i <= 5; i++) {
    const id = randomUUID();
    const at = now - i * 2;
    add.run(id, `浮层验收主会话 ${i}`, project, path.join(local.data.home, 'sessions', `rollout-${id}.jsonl`), at, at, at * 1000);
    active.run(id, 'popup-layout', 'inProgress', at);
    docs.push(id);
  }
  for (const id of docs) {
    appendExecutions(
      local.data.home, id,
      ...Array.from({ length: 9 }, (_, index) => executionEvent(`offline-${index}`, { source: id, at: firstDispatch + index })),
      executionEvent(worker.id, { source: id, at: firstDispatch + 10 }),
    );
  }

  const reads = observeMainNodeExecutionReads(page);
  const list = await openMainNodeList(page, local.id);
  await list.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  await overview.getByRole('button', { name: '分屏', exact: true }).click();
  const panes = overview.locator('.running-overview-pane');
  await expect(panes).toHaveCount(6);
  expect(reads).toEqual([]);
  const records = overview.getByRole('dialog', { name: '执行记录', exact: true });
  const left = panes.nth(0).getByRole('button', children);
  const right = panes.nth(2).getByRole('button', children);
  const lower = panes.nth(3).getByRole('button', children);
  await expect(left).toBeVisible();
  await expect(right).toBeVisible();
  await expect(lower).toBeVisible();
  expect((await left.boundingBox())!.x).toBeLessThan((await right.boundingBox())!.x);
  for (const [panel, trigger, placement] of [
    [0, left, 'below'], [2, right, 'below'],
  ] as const) {
    await trigger.click();
    const title = (await panes.nth(panel).locator('.detail-title-row').getByRole('heading').textContent())!;
    const task = JSON.parse((await panes.nth(panel).getAttribute('data-overview-task'))!) as [string, string];
    await expect(records.getByText(title, { exact: true })).toBeVisible();
    await expect(records.getByRole('listitem')).toHaveCount(10);
    expect(reads.at(-1)).toEqual({ parentId: task[1], offset: 0 });
    await expectAnchoredExecutionRecords(page, trigger, records, placement);
  }
  await captureMainNodeList(page, info, 'main-node-overview-records-right-column');
  await overview.getByRole('heading', { name: '任务全览' }).click();
  await expect(records).toBeHidden();
  await lower.click();
  await expect(records.getByRole('listitem')).toHaveCount(10);
  await expectAnchoredExecutionRecords(page, lower, records, 'above');
  expect(await records.evaluate((element) => {
    element.scrollTop = 100;
    return element.scrollTop;
  })).toBe(100);
  await expect(records.getByRole('button', { name: '关闭执行记录' })).toBeInViewport({ ratio: 1 });
  await captureMainNodeList(page, info, 'main-node-overview-records-above');
  const entry = records.getByRole('button', { name: targetTitle, exact: true });
  await entry.click();
  const child = overview.getByRole('dialog', { name: '执行会话详情', exact: true });
  await expect(child.getByRole('heading', { name: targetTitle, exact: true })).toBeVisible();
  await child.getByRole('button', { name: '关闭执行会话详情' }).click();
  await expect(entry).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(records).toBeHidden();
  await expect(lower).toBeFocused();
  await expect(overview).toBeVisible();
});
