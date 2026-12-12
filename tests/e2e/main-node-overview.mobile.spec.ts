import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Locator } from '@playwright/test';
import { appendContextUsage, appendExecutions, executionEvent, recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import {
  captureMainNodeList,
  observeMainNodeExecutionReads,
  openMainNodeList,
} from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';

const more = { name: '更多会话操作', exact: true };
const outlineButton = { name: '展开对话目录', exact: true };

async function checkHeader(
  detail: Locator,
  width: number,
  title: string,
  back: string,
  location: string,
) {
  const header = detail.locator('.detail-header');
  const row = header.locator('.detail-heading-row');
  const heading = row.getByRole('heading', { name: title, exact: true });
  await expect(heading).toHaveAttribute('title', title);
  await expect(heading).toBeInViewport({ ratio: 1 });
  expect(await heading.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  const titleBox = (await heading.boundingBox())!;
  for (const name of [back, outlineButton.name, more.name]) {
    const button = row.getByRole('button', { name, exact: true });
    await expect(button).toBeInViewport({ ratio: 1 });
    const box = (await button.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.y).toBeLessThan(titleBox.y + titleBox.height);
    expect(box.y + box.height).toBeGreaterThan(titleBox.y);
  }
  await expect(row.getByText('进行中', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(row.getByText(location, { exact: true })).toBeInViewport({ ratio: 1 });
  const timer = row.getByRole('timer');
  await expect(timer).toBeInViewport({ ratio: 1 });
  await expect(timer).toHaveText(/^\d{2,}:\d{2}:\d{2}$/);
  expect((await header.boundingBox())!.height).toBeLessThanOrEqual(75);
  const dimensions = await row.evaluate((element) => {
    const meta = element.querySelector('.detail-heading-meta')!;
    return [
      element.scrollWidth - element.clientWidth,
      meta.scrollWidth - meta.clientWidth,
      document.documentElement.scrollWidth,
    ];
  });
  expect(dimensions).toEqual([0, 0, width]);
}

async function jumpToFirstPrompt(detail: Locator, outline: Locator, prompt: string) {
  await detail.getByRole('button', outlineButton).tap();
  await expect(outline.getByText(prompt, { exact: true })).toBeVisible();
  await outline.getByRole('button', { name: '定位第 1 次提问' }).tap();
  await expect(outline).toBeHidden();
  await expect(detail.getByText(prompt, { exact: true })).toBeVisible();
  await expect(detail.getByRole('button', outlineButton)).toBeFocused();
}

test('Main Node opens off-page and archived overview links on mobile', async ({
  page,
  signedIn: _signedIn,
  local,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const project = path.join(local.data.root, 'project');
  const now = Math.floor(Date.now() / 1000);
  local.data.state.prepare('UPDATE threads SET updated_at=?, updated_at_ms=? WHERE id=?')
    .run(now, now * 1000, ids.modern);
  local.data.state
    .prepare('UPDATE threads SET updated_at=?, updated_at_ms=? WHERE id=?')
    .run(now - 120, (now - 120) * 1000, ids.legacy);
  local.data.state
    .prepare('UPDATE threads SET cwd=? WHERE id=?')
    .run(path.join(local.data.root, 'other-project'), ids.outside);
  const insert = local.data.state.prepare(`
    INSERT INTO threads
      (id, title, cwd, rollout_path, created_at, updated_at, updated_at_ms, archived, tokens_used, source, history_mode)
    VALUES (?, ?, ?, '', ?, ?, ?, 0, 0, 'vscode', 'legacy')
  `);
  const active = local.data.hist.prepare('INSERT INTO thread_turns VALUES(?, ?, 1, ?, ?, NULL)');
  active.run(ids.legacy, 'linked-running', 'inProgress', now - 120);
  for (let index = 0; index < 60; index++) {
    const at = now - index - 1;
    const id = randomUUID();
    insert.run(id, `较新的运行主会话 ${index + 1}`, project, at, at, at * 1000);
    active.run(id, 'fixture-running', 'inProgress', at);
  }

  const list = await openMainNodeList(page, local.id);
  await expect(list.getByText('63 条', { exact: true })).toBeVisible();
  await expect(list.getByRole('link', { name: /检查旧版本会话解析/ })).toHaveCount(0);
  const detailReads = new Set<string>();
  page.on('request', (request) => {
    const match = new URL(request.url()).pathname.match(
      /^\/api\/workspaces\/local\/sessions\/([a-f0-9-]{36})$/,
    );
    if (match && request.method() === 'GET') detailReads.add(match[1]);
  });
  const reads = observeMainNodeExecutionReads(page);
  const url = new URL('/main-node', page.url());
  url.search = new URLSearchParams({ workspace: local.id, session: ids.legacy, overview: '1' }).toString();
  await page.goto(url.toString());

  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  const linkedList = overview.getByRole('region', { name: '主子会话列表', exact: true });
  const detail = overview.getByRole('region', { name: '会话详情', exact: true });
  const dock = overview.getByRole('navigation', { name: '任务导航', exact: true });
  const sessions = dock.getByRole('button', { name: '会话', exact: true });
  await expect(overview.getByRole('heading', { name: '检查旧版本会话解析', exact: true })).toBeVisible();
  await expect(detail.getByText('旧版会话读取成功。', { exact: true })).toBeVisible();
  expect(detailReads).toEqual(new Set([ids.legacy]));
  expect(reads).toEqual([]);
  await dock.getByRole('button', { name: '子会话', exact: true }).tap();
  const records = overview.getByRole('dialog', { name: '执行记录', exact: true });
  await expect(records.getByText('此主会话暂无已确认的执行记录。')).toBeVisible();
  expect(reads).toEqual([{ parentId: ids.legacy, offset: 0 }]);
  await records.getByRole('button', { name: '关闭执行记录' }).tap();
  await sessions.tap();
  await expect(linkedList).toBeVisible();
  await expect(overview.getByRole('button', { name: '分屏', exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(url.toString());

  url.searchParams.set('session', ids.archived);
  await page.goto(url.toString());
  await expect(detail.getByRole('heading', { name: '已归档的历史会话', exact: true })).toBeVisible();
  await detail.getByRole('button', { name: '返回任务全览', exact: true }).tap();
  await expect(linkedList).toBeVisible();
  expect(reads).toEqual([{ parentId: ids.legacy, offset: 0 }]);

  url.searchParams.set('session', ids.outside);
  await page.goto(url.toString());
  await expect(detail.getByText('此会话不属于当前 Main Node 项目。')).toBeVisible();
  await sessions.tap();
  await expect(linkedList).toBeVisible();
});

test('Main Node returns from desktop split to the active session and then to the mobile list', async ({
  page, signedIn: _signedIn, local,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  local.data.hist.prepare('INSERT INTO thread_turns VALUES(?, ?, 1, ?, ?, NULL)')
    .run(ids.legacy, 'fixture-running', 'inProgress', Math.floor(Date.now() / 1000));
  await openMainNodeList(page, local.id);
  await page.goto('/main-code');
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  const list = overview.getByRole('region', { name: '主子会话列表', exact: true });
  const first = list.getByRole('button', { name: localTitle, exact: true });
  const split = overview.getByRole('button', { name: '分屏', exact: true });
  await first.click();
  await split.click();
  const panes = overview.locator('.running-overview-pane');
  const other = '检查旧版本会话解析';
  const active = panes.filter({ has: page.getByRole('heading', { name: other, exact: true }) });
  await expect(panes.filter({ has: page.getByRole('heading', { name: localTitle, exact: true }) })).toBeVisible();
  await active.getByRole('button', more).click();
  await active.getByRole('button', { name: '放大此会话', exact: true }).click();
  await expect(panes).toHaveCount(1);
  await expect(active.getByText('旧版会话读取成功。', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 760, height: 844 });
  const detail = overview.getByRole('region', { name: '会话详情', exact: true });
  await expect(detail.getByRole('heading', { name: other, exact: true })).toBeVisible();
  await expect(detail.getByText('旧版会话读取成功。', { exact: true })).toBeVisible();
  await expect(panes).toHaveCount(0);
  await expect(list).toBeHidden();
  await overview.getByRole('navigation', { name: '任务导航', exact: true })
    .getByRole('button', { name: '会话', exact: true }).tap();
  await expect(first).toBeFocused();
  await expect(split).toHaveCount(0);
  await expect(page).toHaveURL('/main-code');

  await page.setViewportSize({ width: 761, height: 844 });
  await expect(split).toBeVisible();
  await expect(panes).toHaveCount(0);
  await split.click();
  await expect(panes.first()).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(list).toBeVisible();
  await expect(detail).toHaveCount(0);
  await expect(split).toHaveCount(0);
});

for (const width of [320, 390]) {
  test(`Main Node overview reads one parent at a time and loads its children on demand at ${width}px`, async ({
    page,
    signedIn: _signedIn,
    local,
    monitor,
  }, info) => {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 844 });
    const mainTitle = '主会话甲核验窄屏切换条的长中文标题与原会话正文';
    const otherTitle = 'ParentBOverviewSessionWithALongUnbrokenEnglishTitle';
    const workspaceName = '主节点';
    const project = 'overview-project-with-a-long-name-for-mobile-navigation';
    const source = await monitor.addWorkspace(
      workspaceName,
      mainTitle,
      undefined,
      path.join(local.data.root, project),
    );
    const mainBody = '手机全览从当前主会话的真实对话开始。';
    source.data.state.prepare('UPDATE threads SET title=? WHERE id=?').run(otherTitle, ids.legacy);
    source.data.state.prepare('UPDATE threads SET archived=0 WHERE id=?').run(ids.archived);
    const active = source.data.hist.prepare('INSERT INTO thread_turns VALUES(?, ?, 1, ?, ?, NULL)');
    for (const id of [ids.legacy, ids.archived])
      active.run(id, 'fixture-running', 'inProgress', Math.floor(Date.now() / 1000));
    source.data.append(mainBody);
    const targetTitle = '跨空间执行会话';
    const target = await monitor.addWorkspace('执行工作空间', targetTitle);
    target.data.append('跨空间子会话的最新动态。');
    appendContextUsage(target.data.home, ids.modern, 23_250, 100_000);
    appendExecutions(source.data.home, ids.modern, executionEvent(target.id));
    recordFixtureDispatch(monitor.service,
      { workspaceId: source.id, sessionId: ids.modern, turnId: 'turn-1' },
      { workspaceId: target.id, sessionId: ids.modern, turnId: 'turn-1' });
    source.data.state
      .prepare('UPDATE threads SET cwd=? WHERE id=?')
      .run(path.join(source.data.root, 'other-project'), ids.outside);
    const reads = observeMainNodeExecutionReads(page);
    await openMainNodeList(page, source.id);
    await page.goto('/main-node');
    const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
    const list = overview.getByRole('region', { name: '主子会话列表', exact: true });
    const parentA = list.getByRole('button', { name: mainTitle, exact: true });
    const parentB = list.getByRole('button', { name: otherTitle, exact: true });
    const detail = overview.getByRole('region', { name: '会话详情', exact: true });
    const dock = overview.getByRole('navigation', { name: '任务导航', exact: true });
    const sessions = dock.getByRole('button', { name: '会话', exact: true });
    const children = dock.getByRole('button', { name: '子会话', exact: true });
    const back = detail.getByRole('button', { name: '返回任务全览', exact: true });
    await expect(list.locator('.linked-overview-standalone').first()).toBeVisible();
    await parentA.scrollIntoViewIfNeeded();
    await expect(parentA).toBeInViewport();
    await expect(overview.getByRole('button', { name: '分屏', exact: true })).toHaveCount(0);

    await parentA.tap();
    await expect(detail.getByText(mainBody, { exact: true })).toBeInViewport();
    await expect(list).toBeHidden();
    await expect(detail.getByRole('heading', { name: otherTitle, exact: true })).toHaveCount(0);
    for (const button of [children, back, detail.getByRole('button', more)]) {
      await expect(button).toBeInViewport({ ratio: 1 });
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    const dimensions = await detail.locator('.detail-heading-row').evaluate((element) => ({
      headingOverflow: element.scrollWidth - element.clientWidth,
      pageWidth: document.documentElement.scrollWidth,
    }));
    expect(dimensions).toEqual({ headingOverflow: 0, pageWidth: width });
    expect(reads).toEqual([]);
    await captureMainNodeList(page, info, 'main-node-overview-timeline-' + width);

    const records = overview.getByRole('dialog', { name: '执行记录', exact: true });
    const closeRecords = records.getByRole('button', { name: '关闭执行记录', exact: true });
    await children.tap();
    const entry = records.getByRole('button', { name: targetTitle, exact: true });
    await expect(records.getByText('跨空间子会话的最新动态。')).toBeVisible();
    await expect(records.getByRole('button', { name: '上下文用量', exact: true })).toHaveText('上下文 23.3%');
    expect(reads).toEqual([{ parentId: ids.modern, offset: 0 }]);
    await entry.tap();
    await expect(records).toBeHidden();
    await expect(detail.getByRole('heading', { name: targetTitle, exact: true })).toBeVisible();
    await sessions.tap();
    await expect(parentA).toBeFocused();

    await parentB.scrollIntoViewIfNeeded();
    await expect(parentB).toBeInViewport();
    await parentB.tap();
    await expect(detail.getByText('旧版会话读取成功。', { exact: true })).toBeVisible();
    await expect(detail.getByRole('heading', { name: mainTitle, exact: true })).toHaveCount(0);
    expect(reads).toEqual([{ parentId: ids.modern, offset: 0 }]);
    await captureMainNodeList(page, info, 'main-node-overview-switched-' + width);
    await children.tap();
    await expect(records.getByText('此主会话暂无已确认的执行记录。')).toBeVisible();
    expect(reads).toEqual([{ parentId: ids.modern, offset: 0 }, { parentId: ids.legacy, offset: 0 }]);
    await closeRecords.tap();
    await expect(children).toBeFocused();
    await back.tap();
    await expect(parentB).toBeFocused();
    await overview.getByRole('button', { name: '退出全览', exact: true }).tap();
    await expect(page).toHaveURL('/main-node?overview=0');
    await expect(page.getByRole('region', { name: '主会话列表', exact: true })).toBeVisible();
  });

  test(`Main Node mobile session headers operate on the active session at ${width}px`, async ({
    page,
    signedIn: _signedIn,
    local,
    monitor,
  }, info) => {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 844 });
    const mainTitle = '主会话的长标题：跟踪任务台与会话详情的响应式布局，保持顶栏控制可触达';
    const targetTitle = '执行会话的长标题：检查跨空间会话的目录、项目工具和团队关注是否正确';
    const targetName = '远程执行工作空间';
    const target = await monitor.addWorkspace(targetName, targetTitle);
    const targetProject = path.join(target.data.root, 'project');
    const targetQuestion = '请检查远端项目中的测试文件。';
    const targetChange = 'This isolated change belongs in the execution workspace.';
    execFileSync('git', ['init', '-q'], { cwd: targetProject });
    await writeFile(path.join(targetProject, 'target.txt'), targetChange + '\n');
    target.data.hist
      .prepare('UPDATE thread_items SET item_json=? WHERE thread_id=? AND item_id=?')
      .run(
        JSON.stringify({
          type: 'userMessage',
          id: 'user-1',
          content: [{ type: 'text', text: targetQuestion }],
        }),
        ids.modern,
        'user-1',
      );
    const updatedAt = Date.now() - 120_000;
    local.data.state.prepare('UPDATE threads SET title=?, updated_at=?, updated_at_ms=? WHERE id=?')
      .run(mainTitle, Math.floor(updatedAt / 1000), updatedAt, ids.modern);
    local.data.hist.prepare('INSERT INTO thread_turns VALUES(?, ?, 1, ?, ?, NULL)')
      .run(ids.legacy, 'alternate-parent', 'inProgress', Math.floor(Date.now() / 1000));
    appendExecutions(local.data.home, ids.modern, executionEvent(target.id));
    recordFixtureDispatch(monitor.service,
      { workspaceId: local.id, sessionId: ids.modern, turnId: 'turn-1' },
      { workspaceId: target.id, sessionId: ids.modern, turnId: 'turn-1' });
    const reads = observeMainNodeExecutionReads(page);

    const list = await openMainNodeList(page, local.id);
    await list.getByRole('link', { name: mainTitle, exact: true }).tap();
    const mainUrl = page.url();
    const main = page.getByRole('region', { name: '会话详情', exact: true });
    const mainOutline = page.getByRole('complementary', { name: '对话目录' });
    await checkHeader(main, width, mainTitle, '返回会话列表', 'project');
    await expect(main.locator('.detail-heading-meta > time')).toHaveText('2 分钟前');
    await captureMainNodeList(page, info, `main-node-main-header-${width}px`);
    await jumpToFirstPrompt(main, mainOutline, '请开发一个实时会话监控应用。');
    const mainDraft = main.getByRole('textbox', { name: '发送给 Codex 的消息' });
    await mainDraft.fill('主会话的手机草稿');
    const sessionInfo = page.getByRole('dialog', { name: '会话信息', exact: true });
    await main.getByRole('button', more).tap();
    await main.getByRole('button', { name: '会话信息', exact: true }).tap();
    await expect(sessionInfo.getByText('本机工作空间', { exact: true })).toBeVisible();
    await expect(sessionInfo.getByText(mainTitle, { exact: true })).toBeVisible();
    await sessionInfo.getByRole('button', { name: '关闭会话信息' }).tap();

    const children = page.getByRole('navigation', { name: '任务导航' })
      .getByRole('button', { name: '子会话', exact: true });
    await children.tap();
    const records = page.getByRole('dialog', { name: '执行记录', exact: true });
    const targetEntry = records.getByRole('button', { name: targetTitle, exact: true });
    await targetEntry.tap();
    const execution = page.getByRole('dialog', { name: '执行会话详情', exact: true });
    await checkHeader(execution, width, targetTitle, '关闭执行会话详情', `${targetName} · project`);
    await captureMainNodeList(page, info, `main-node-execution-header-${width}px`);
    await jumpToFirstPrompt(
      execution,
      execution.getByRole('complementary', { name: '对话目录' }),
      targetQuestion,
    );

    await execution.getByRole('button', more).tap();
    await execution.getByRole('button', { name: '会话信息', exact: true }).tap();
    await expect(sessionInfo.getByText(targetName, { exact: true })).toBeVisible();
    await expect(sessionInfo.getByText(targetProject, { exact: true })).toBeVisible();
    await sessionInfo.getByRole('button', { name: '关闭会话信息' }).tap();
    await execution.getByRole('button', more).tap();
    await execution.getByRole('button', { name: '查看工作区变更', exact: true }).tap();
    const diff = page.getByRole('dialog', { name: '工作区变更', exact: true });
    await expect(
      diff.getByRole('table', { name: '逐行代码差异' }).getByText(targetChange),
    ).toBeVisible();
    await diff.getByRole('button', { name: '关闭代码变更' }).tap();

    await execution.getByRole('button', more).tap();
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === '/api/notifications/watches',
    );
    const watch = execution.getByRole('button', { name: '关注通知（团队）', exact: true });
    await watch.tap();
    const result = await saved;
    expect(result.ok()).toBe(true);
    expect(result.request().postDataJSON()).toEqual({
      workspaceId: target.id,
      sessionId: ids.modern,
      watched: true,
    });
    await expect(watch).toHaveAttribute('aria-pressed', 'true');
    await execution.getByRole('button', { name: '关闭更多会话操作' }).tap();

    await execution.getByRole('button', more).tap();
    await execution.getByRole('button', { name: '打开任务全览', exact: true }).tap();
    const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
    const linkedList = overview.getByRole('region', { name: '主子会话列表', exact: true });
    await linkedList.getByRole('button', { name: mainTitle, exact: true }).tap();
    const parent = overview.getByRole('region', { name: '会话详情', exact: true });
    await expect(parent.getByRole('heading', { name: mainTitle, exact: true })).toBeVisible();
    const readCount = reads.length;
    await expect(overview.getByRole('dialog', { name: '执行记录' })).toHaveCount(0);
    await expect(linkedList).toBeHidden();
    await expect(parent.getByRole('heading', { name: targetTitle, exact: true })).toHaveCount(0);
    const navigation = overview.getByRole('navigation', { name: '任务导航', exact: true });
    await navigation.getByRole('button', { name: '查看运行中的会话' }).tap();
    const running = overview.getByRole('dialog', { name: '运行中的会话', exact: true });
    await running.getByRole('button', { name: /检查旧版本会话解析/ }).tap();
    await expect(
      overview.getByRole('heading', { name: '检查旧版本会话解析', exact: true }),
    ).toBeVisible();
    expect(reads).toHaveLength(readCount);
    await navigation.getByRole('button', { name: '会话', exact: true }).tap();
    await expect(linkedList).toBeVisible();
    const exit = overview.getByRole('button', { name: '退出全览' });
    await expect(exit).toBeInViewport({ ratio: 1 });
    await exit.tap();
    await expect(execution.getByRole('heading', { name: targetTitle, exact: true })).toBeVisible();
    await execution.getByRole('button', { name: '关闭执行会话详情' }).tap();
    await expect(targetEntry).toBeFocused();
    await records.getByRole('button', { name: '关闭执行记录' }).tap();
    await expect(children).toBeFocused();
    await expect(mainDraft).toHaveValue('主会话的手机草稿');
    await expect(page).toHaveURL(mainUrl);
    await expect(page.getByRole('navigation', { name: '任务导航' })).toBeInViewport({ ratio: 1 });
    await main.getByRole('button', more).tap();
    await expect(
      main.getByRole('button', { name: '关注通知（团队）', exact: true }),
    ).toHaveAttribute('aria-pressed', 'false');
    await main.getByRole('button', { name: '关闭更多会话操作' }).tap();
    await main.getByRole('button', { name: '返回会话列表' }).tap();
    await expect(list.getByRole('link', { name: mainTitle, exact: true })).toBeVisible();
  });
}
