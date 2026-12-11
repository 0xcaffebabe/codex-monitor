import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { projectId } from '../control-fixture.js';
import { appendExecutions, executionEvent, executionLog, recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { captureMainNodeList, observeMainNodeExecutionReads, openMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('Main Node marks an unselected session until its last approval is answered', async ({
  page, signedIn, local, monitor,
}, info) => {
  const other = await monitor.addWorkspace('另一个节点', '同 ID 的其他会话');
  const list = await openMainNodeList(page, local.id);
  const active = list.getByRole('link', { name: localTitle, exact: true });
  await expect(active).toHaveAccessibleDescription(/进行中/);
  const params = { threadId: ids.modern, turnId: 'turn-1', itemId: 'approvals-fixture' };
  const signal = new AbortController().signal;
  void other.control.approvals.request('item/commandExecution/requestApproval', params, signal);
  const first = local.control.approvals.request('mcpServer/elicitation/request', {
    ...params, mode: 'form', serverName: 'codex_monitor', message: '创建测试执行会话',
    requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'codex_monitor_create_session' },
  }, signal);
  const second = local.control.approvals.request('item/commandExecution/requestApproval', params, signal);
  await expect(active).toHaveAccessibleDescription(/待审批/);
  await expect(active).not.toHaveAttribute('aria-current', 'page');
  await list.getByRole('link', { name: '检查旧版本会话解析', exact: true }).click();
  await expect(active.getByText('待审批', { exact: true })).toBeVisible();
  await list.getByRole('button', { name: '进行中', exact: true }).click();
  await expect(active).toHaveAccessibleDescription(/待审批/);
  await expect(active.getByText('进行中', { exact: true })).toBeVisible();
  await captureMainNodeList(page, info, 'main-node-unselected-approval');

  await active.click();
  await signedIn.session.approval.getByRole('button', { name: '拒绝', exact: true }).first().click();
  await expect(signedIn.session.allowOnce).toHaveCount(1);
  await expect(active).toHaveAccessibleDescription(/待审批/);
  await signedIn.session.approveOnce();
  const decisions = await Promise.all([first, second]);
  assertApprovalResponses(decisions);
  await expect(active.getByText('待审批', { exact: true })).toHaveCount(0);
  await expect(active).toHaveAccessibleDescription(/进行中/);
  expect(other.control.approvals.list(ids.modern)).toHaveLength(1);
});

function assertApprovalResponses(decisions: unknown[]) {
  const [mcp, command] = decisions as [{ action: string }, { decision: string }];
  expect([mcp.action, command.decision].sort()).toEqual(['accept', 'decline']);
}

test('Main Node groups and searches scoped history beyond two pages', async ({
  page,
  signedIn: _signedIn,
  local,
  monitor,
}, info) => {
  const runningTitle = '同步发布清单和构建变更';
  const archivedTitle = '归档的发布回顾';
  const keyword = 'Release-CHECK-012';
  const target = await monitor.addWorkspace('调度节点', runningTitle);
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const otherProject = path.join(target.data.root, 'other-project');
  target.data.state
    .prepare('UPDATE threads SET cwd=?, preview=? WHERE id IN (?, ?)')
    .run(otherProject, keyword, ids.legacy, ids.outside);
  target.data.state.prepare('UPDATE threads SET preview=? WHERE id=?').run(keyword, ids.child);
  local.data.state.prepare('UPDATE threads SET preview=? WHERE id=?').run(keyword, ids.modern);
  target.data.state
    .prepare('UPDATE threads SET title=?, preview=?, updated_at_ms=? WHERE id=?')
    .run(archivedTitle, keyword, now - 40 * day, ids.archived);
  const add = target.data.state.prepare(`
    INSERT INTO threads
      (id, title, cwd, rollout_path, created_at, updated_at, updated_at_ms, archived, tokens_used, source, history_mode)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'vscode', 'legacy')
  `);
  const project = path.join(target.data.root, 'project');
  const recentTitles = ['核对部署前的配置差异', '复查自动化回归结果', '整理发布说明'];
  const pageId = randomUUID();
  appendExecutions(
    target.data.home,
    ids.modern,
    executionEvent(local.id),
    executionEvent(local.id, { tool: 'append' }),
    executionEvent(target.id),
  );
  appendExecutions(
    target.data.home,
    ids.archived,
    executionEvent(local.id, { source: ids.archived, target: randomUUID() }),
  );
  appendExecutions(target.data.home, pageId, executionEvent(target.id, { source: pageId, target: randomUUID() }));
  appendFileSync(executionLog(target.data.home, pageId), '{"type":"event_msg"');
  for (let index = 0; index < 121; index++) {
    const updatedAt = index < recentTitles.length ? now - index : now - Math.ceil(index / 12) * day;
    const stamp = Math.floor(updatedAt / 1000);
    const paged = index === 90;
    add.run(
      paged ? pageId : randomUUID(),
      recentTitles[index] ?? `构建验证记录 ${index + 1}`,
      project,
      paged ? executionLog(target.data.home, pageId) : '',
      stamp,
      stamp,
      updatedAt,
    );
  }

  const list = await openMainNodeList(page, target.id);
  const count = list.locator('.count');
  const running = list.getByRole('link', { name: runningTitle, exact: true });
  const archived = list.getByRole('link', { name: archivedTitle, exact: true });
  const search = list.getByRole('textbox', { name: '搜索主会话' });
  const archivedFilter = list.getByRole('button', { name: '已归档', exact: true });
  const allFilter = list.getByRole('button', { name: '全部', exact: true });
  await expect(page.getByRole('group', { name: 'Main Node 工作空间和项目' })).toContainText(
    '调度节点 / work',
  );
  await expect(page.getByRole('button', { name: '新建会话', exact: true })).toHaveCount(1);
  await expect(count).toHaveText('123 条');
  await expect(list.getByRole('heading', { level: 3 }).nth(0)).toHaveText('正在进行');
  await expect(list.getByRole('heading', { level: 3 }).nth(1)).toHaveText('今天');
  await expect(running).toHaveAccessibleDescription(/进行中/);
  await expect(running).toHaveAccessibleDescription(/2 条执行记录/);
  await expect(list.getByRole('link', { name: recentTitles[0] })).toHaveAccessibleDescription(
    /执行记录条数暂不可读/,
  );
  await expect(running.locator('time')).toHaveText('刚刚');
  await expect(running.locator('time')).toHaveAttribute('datetime', /T/u);
  await expect(list.getByRole('link')).toHaveCount(60);
  await expect(list.getByRole('link', { name: localTitle })).toHaveCount(0);
  await expect(archived).toHaveCount(0);
  await captureMainNodeList(page, info, 'main-node-list-home');

  await list.getByRole('button', { name: '加载更多会话' }).click();
  await expect(list.getByRole('link')).toHaveCount(120);
  await expect(list.getByText('已加载 120 / 123 条')).toBeVisible();
  await expect(archived).toHaveCount(0);
  const paged = list.getByRole('link', { name: '构建验证记录 91', exact: true });
  await expect(paged.locator('.main-node-execution-count')).toHaveText('1+');
  await expect(paged).toHaveAccessibleDescription(/至少 1 条执行记录/);

  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const isSearch = (url: URL) =>
    /^\/api\/main-node\/[^/]+\/sessions$/.test(url.pathname) &&
    url.searchParams.get('q') === keyword.toLowerCase();
  await page.route(isSearch, async (route) => {
    await pending;
    await route.continue();
  });
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  const request = page.waitForRequest((request) => isSearch(new URL(request.url())));
  try {
    await search.fill(` ${keyword.toLowerCase()} `);
    const requested = new URL((await request).url()).searchParams;
    expect(requested.get('project')).toBe(project);
    expect(requested.get('subagents')).toBe('false');
    expect(requested.get('archived')).toBe('all');
    expect(requested.get('limit')).toBe('60');
    await expect(list.getByText('正在读取主会话…')).toBeVisible();
    await expect(count).toHaveText('—');
  } finally {
    release();
  }
  await expect(count).toHaveText('1 条');
  await expect(list.getByRole('link')).toHaveCount(1);
  await expect(archived).toHaveAccessibleDescription(/已归档/u);
  await expect(archived).toHaveAccessibleDescription(/1 条执行记录/u);

  await archived.press('Enter');
  const route = new URL(page.url()).searchParams;
  expect(route.get('workspace')).toBe(target.id);
  expect(route.get('project')).toBe(projectId);
  expect(route.get('session')).toBe(ids.archived);
  await expect(archived).toHaveAttribute('aria-current', 'page');
  const detail = page.getByRole('region', { name: '会话详情', exact: true });
  const archivedHeading = detail.getByRole('heading', { name: archivedTitle, exact: true });
  await expect(archivedHeading).toBeVisible();
  await expect(
    page.getByRole('complementary', { name: '执行记录' }).getByRole('listitem'),
  ).toHaveCount(1);
  await test.step('closing usage preserves the filtered Main Node selection', async () => {
    await archivedFilter.click();
    await expect(archived).toHaveAttribute('aria-current', 'page');
    const detailUrl = page.url();
    const shortcuts = new MainNodeShortcutsPage(page);
    const usage = shortcuts.dialog('usage');
    await shortcuts.trigger('usage').click();
    await expect(usage.getByLabel('统计工作空间')).toHaveValue(target.id);
    await shortcuts.closeButton('usage').click();
    await expect(usage).toBeHidden();
    await expect(shortcuts.trigger('usage')).toBeFocused();
    await expect(page).toHaveURL(detailUrl);
    await expect(search).toHaveValue(` ${keyword.toLowerCase()} `);
    await expect(archivedFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(archived).toHaveAttribute('aria-current', 'page');
    await expect(archivedHeading).toBeVisible();
    await captureMainNodeList(page, info, 'main-node-filtered-after-usage');
  });
  await page.goBack();
  await expect(page).toHaveURL('/main-node?overview=0');
  await expect(search).toHaveValue(` ${keyword.toLowerCase()} `);
  await expect(archived).not.toHaveAttribute('aria-current', 'page');

  await allFilter.click();
  await list.getByRole('button', { name: '清除搜索' }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(count).toHaveText('123 条');
  await archivedFilter.click();
  await expect(count).toHaveText('1 条');
  await expect(archived).toBeVisible();
  await list.getByRole('button', { name: '进行中', exact: true }).click();
  await expect(running).toBeVisible();
  await expect(list.getByRole('link')).toHaveCount(1);
  await expect(count).toHaveText('1 条');
  await running.click();
  await expect(detail.getByRole('heading', { name: runningTitle, exact: true })).toBeVisible();
  await expect(running).toHaveAttribute('aria-current', 'page');
  await allFilter.click();
  await expect(count).toHaveText('123 条');
  await expect(running).toHaveAttribute('aria-current', 'page');
  const editor = detail.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await editor.press('/');
  await expect(editor).toHaveValue('/');
  await editor.fill('');
  await captureMainNodeList(page, info, 'main-node-list-detail');
});

test('Main Node keeps the last read for its filters and resumes a new search on reconnect', async ({
  page,
  signedIn: _signedIn,
  local,
}) => {
  const listApi = (url: URL) => /^\/api\/main-node\/[^/]+\/sessions$/.test(url.pathname);
  await page.route(listApi, async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: {
      ...data,
      sessions: data.sessions.map((session: object) => ({
        ...session, executionCount: undefined, executionActivity: undefined, executionState: 'source-upgrade',
      })),
    } });
  });
  const list = await openMainNodeList(page, local.id);
  const search = list.getByRole('textbox', { name: '搜索主会话' });
  const count = list.locator('.count');
  const active = list.getByRole('link', { name: localTitle });
  const executions = active.locator('.main-node-execution-count');
  await expect(active).toHaveAccessibleDescription(/更新主节点 Client 后可读取执行记录条数/);
  await expect(executions).toHaveText('—');
  await page.unroute(listApi);
  await search.fill(localTitle);
  await expect(count).toHaveText('1 条');
  await expect(active).toHaveAccessibleDescription(/0 条执行记录/);
  await expect(executions).toHaveText('0');
  await local.stop();
  await expect(page.getByText(/节点离线。已加载的记录/u)).toBeVisible();
  await expect(list.getByText('显示上次读取的结果。')).toBeVisible();
  await expect(count).toHaveText('1 条');
  await expect(active).toHaveAccessibleDescription(/上次读取 0 条执行记录/);
  await expect(executions).toHaveText('上次 0');

  await search.fill('旧版本');
  await expect(list.getByText('节点连接后将读取此范围的会话。')).toBeVisible();
  await expect(count).toHaveText('—');
  await expect(list.getByRole('link')).toHaveCount(0);
  await expect(list.getByRole('button', { name: '加载更多会话' })).toHaveCount(0);
  await local.start();
  await expect(list.getByRole('link', { name: '检查旧版本会话解析' })).toBeVisible();
  await expect(count).toHaveText('1 条');

  const isSearch = (url: URL) =>
    listApi(url) &&
    url.searchParams.get('q') === '不存在的历史';
  await page.route(isSearch, (route) => route.fulfill({ status: 503, json: { error: 'fixture' } }));
  await search.fill('不存在的历史');
  await expect(list.getByRole('alert')).toContainText('暂时无法读取主会话。');
  await page.unroute(isSearch);
  await list.getByRole('button', { name: '重试' }).click();
  await expect(list.getByText('没有找到匹配的主会话。')).toBeVisible();
  await expect(count).toHaveText('0 条');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(list.getByRole('link', { name: localTitle })).toBeVisible();
});

test('Main Node rolls up every execution page before filtering and sorting parents', async ({
  page, signedIn: _signedIn, local, monitor,
}) => {
  const first = await monitor.addWorkspace('第一执行节点', '第一项执行');
  const later = await monitor.addWorkspace('第二执行节点', '第二项执行');
  const now = Math.floor(Date.now() / 1000) * 1000;
  const minute = 60_000;
  const completedTime = now - 2 * minute;
  const progressTime = now - minute;
  const otherTitle = '更晚完成的父轮次';
  const complete = (workspace: typeof local, id: string, at: number) => {
    workspace.data.hist.prepare('UPDATE thread_turns SET status=?, completed_at=? WHERE thread_id=?')
      .run('completed', Math.floor(at / 1000), id);
  };
  const touch = (workspace: typeof local, id: string, at: number) => {
    workspace.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(at, id);
  };
  complete(local, ids.modern, now - 20 * minute);
  touch(local, ids.modern, now - 20 * minute);
  touch(local, ids.archived, now - 40 * minute);
  local.data.state.prepare('UPDATE threads SET title=? WHERE id=?').run(otherTitle, ids.legacy);
  local.data.state.prepare('UPDATE threads SET cwd=? WHERE id=?')
    .run(path.join(local.data.root, 'other-project'), ids.outside);
  for (const [workspace, id, at] of [
    [local, ids.legacy, now - 4 * minute], [later, ids.legacy, completedTime],
  ] as const) {
    const stamp = Math.floor(at / 1000);
    workspace.data.hist.prepare('INSERT INTO thread_turns VALUES (?, ?, 1, ?, ?, ?)')
      .run(id, 'finished-turn', 'completed', stamp, stamp);
    touch(workspace, id, at);
  }
  touch(first, ids.modern, now - 6 * minute);
  for (const [node, child, turnId] of [
    [first, ids.modern, 'turn-1'], [later, ids.modern, 'turn-1'], [later, ids.legacy, 'finished-turn'],
  ] as const) {
    recordFixtureDispatch(monitor.service,
      { workspaceId: local.id, sessionId: ids.modern, turnId: 'turn-1' },
      { workspaceId: node.id, sessionId: child, turnId });
  }
  touch(later, ids.modern, now - 3 * minute);
  const addParent = local.data.state.prepare(`
    INSERT INTO threads
      (id, title, cwd, rollout_path, created_at, updated_at, updated_at_ms, archived, tokens_used, source, history_mode)
    VALUES (?, ?, ?, '', ?, ?, ?, 0, 0, 'vscode', 'legacy')
  `);
  const historyTime = now - 10 * minute;
  for (let index = 0; index < 100; index++) {
    addParent.run(randomUUID(), `父会话历史 ${index}`, path.join(local.data.root, 'project'),
      Math.floor(historyTime / 1000), Math.floor(historyTime / 1000), historyTime);
  }
  appendExecutions(
    local.data.home,
    ids.modern,
    executionEvent(first.id, { at: now - 30_000 }),
    ...Array.from({ length: 9 }, (_, index) => executionEvent(`missing-${index}`, { at: now - (index + 1) * minute })),
    executionEvent(later.id, { at: now - 10 * minute }),
    executionEvent(later.id, { target: ids.legacy, at: now - 11 * minute }),
  );

  const list = await openMainNodeList(page, local.id);
  const parent = list.getByRole('link', { name: localTitle, exact: true });
  const firstRow = list.getByRole('link').first();
  const metadata = (container: typeof list) => container.locator('.detail-heading-meta');
  const timestamp = (time: number) => new Date(time).toISOString();
  await expect(firstRow).toHaveAccessibleName(localTitle);
  await expect(parent).toHaveAccessibleDescription(/进行中.*12 条执行记录|12 条执行记录.*进行中/);
  await expect(parent.locator('time')).toHaveAttribute('datetime', timestamp(completedTime));
  await list.getByRole('button', { name: '进行中', exact: true }).click();
  await expect(list.locator('.count')).toHaveText('1 条');
  await parent.click();
  const detail = page.getByRole('region', { name: '会话详情', exact: true });
  await expect(metadata(detail).getByText('进行中', { exact: true })).toBeVisible();
  await expect(metadata(detail).locator('time')).toHaveAttribute('datetime', timestamp(completedTime));
  await expect(metadata(detail).getByRole('timer')).toHaveCount(0);
  const records = page.getByRole('complementary', { name: '执行记录', exact: true });
  await expect(records.getByRole('button', { name: '下一页', exact: true })).toBeEnabled();

  await detail.getByRole('button', { name: '更多会话操作' }).click();
  await detail.getByRole('button', { name: '打开任务全览' }).click();
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  await overview.getByRole('button', { name: '分屏', exact: true }).click();
  const pane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}`, exact: true });
  await expect(metadata(pane).getByText('进行中', { exact: true })).toBeVisible();
  await expect(metadata(pane).locator('time')).toHaveAttribute('datetime', timestamp(completedTime));
  const reads = observeMainNodeExecutionReads(page);

  complete(first, ids.modern, progressTime);
  touch(first, ids.modern, progressTime);
  await expect(metadata(pane).locator('time')).toHaveAttribute('datetime', timestamp(progressTime));
  await expect(metadata(pane).getByText('进行中', { exact: true })).toBeVisible();
  complete(later, ids.modern, now - 3 * minute);
  await expect(metadata(pane).getByText('已完成', { exact: true })).toBeVisible();
  await expect(metadata(pane).locator('time')).toHaveAttribute('datetime', timestamp(progressTime));
  await pane.getByRole('button', { name: '移出全览', exact: true }).click();
  await expect(pane).toHaveCount(0);
  await expect(overview.getByText('暂无运行中的主会话。')).toBeVisible();
  expect(reads).toEqual([]);
  await overview.getByRole('button', { name: '退出全览' }).click();
  await expect(metadata(detail).getByText('已完成', { exact: true })).toBeVisible();
  await expect(metadata(detail).locator('time')).toHaveAttribute('datetime', timestamp(progressTime));
  await expect(parent).toHaveCount(0);
  await list.getByRole('button', { name: '全部', exact: true }).click();
  await expect(firstRow).toHaveAccessibleName(localTitle);
  await expect(list.getByRole('link', { name: otherTitle, exact: true })).toBeVisible();
  await expect(parent.locator('time')).toHaveAttribute('datetime', timestamp(progressTime));
});
