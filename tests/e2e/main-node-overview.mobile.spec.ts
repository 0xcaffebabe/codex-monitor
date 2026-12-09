import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Locator } from '@playwright/test';
import { appendContextUsage, appendExecutions, executionEvent, recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import {
  captureMainNodeList,
  expectAnchoredExecutionRecords,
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

test('Main Node restores only linked running parents beyond the first batch on mobile', async ({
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
  await expect(overview.getByRole('heading', { name: '检查旧版本会话解析', exact: true })).toBeVisible();
  await overview.getByRole('button', { name: '返回任务全览', exact: true }).tap();
  await overview.getByRole('button', { name: '分屏', exact: true }).click();
  const pane = overview.getByRole('region');
  await expect(pane.getByRole('heading', { name: '检查旧版本会话解析', exact: true })).toBeVisible();
  await expect(pane.getByText('旧版会话读取成功。', { exact: true })).toBeVisible();
  const switcher = overview.getByRole('navigation', { name: '全览会话' });
  await expect(switcher.getByRole('button', { name: /检查旧版本会话解析/ })).toHaveAttribute(
    'aria-current', 'true',
  );
  expect(detailReads).toEqual(new Set([ids.legacy]));
  expect(reads).toEqual([]);
  await pane.getByRole('button', { name: '子会话', exact: true }).tap();
  await expect(overview.getByText('此主会话暂无已确认的执行记录。')).toBeVisible();
  expect(reads).toEqual([{ parentId: ids.legacy, offset: 0 }]);

  for (const inactive of [ids.archived, ids.outside]) {
    url.searchParams.set('session', inactive);
    await page.goto(url.toString());
    if (inactive === ids.archived) {
      await expect(overview.getByRole('heading', { name: '已归档的历史会话', exact: true })).toBeVisible();
    }
    await overview.getByRole('button', { name: '返回任务全览', exact: true }).tap();
    detailReads.clear();
    await overview.getByRole('button', { name: '分屏', exact: true }).tap();
    await expect(overview.getByRole('heading', { name: localTitle, exact: true })).toBeVisible();
    await expect(pane.getByText('已接入本机会话。', { exact: true })).toBeVisible();
    expect(detailReads).toEqual(new Set([ids.modern]));
    expect(reads).toEqual([{ parentId: ids.legacy, offset: 0 }]);
  }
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
    const list = await openMainNodeList(page, source.id);
    await list.getByRole('button', { name: '全览', exact: true }).tap();
    const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
    await overview.getByRole('button', { name: '分屏', exact: true }).click();
    const paneA = overview.getByRole('region', {
      name: `${workspaceName} · ${mainTitle}`,
      exact: true,
    });
    const paneB = overview.getByRole('region', {
      name: `${workspaceName} · ${otherTitle}`,
      exact: true,
    });
    const childrenA = paneA
      .locator('.detail-actions')
      .getByRole('button', { name: '子会话', exact: true });
    const childrenB = paneB
      .locator('.detail-actions')
      .getByRole('button', { name: '子会话', exact: true });
    const navigation = overview.getByRole('navigation', { name: '全览会话' });
    const options = navigation.getByRole('button');
    const optionA = options.filter({ hasText: mainTitle });
    const optionB = options.filter({ hasText: otherTitle });
    await expect(paneA.getByText(mainBody, { exact: true })).toBeInViewport();
    await expect(paneB).toHaveCount(0);
    await expect(overview.locator('.running-overview-pane')).toHaveCount(1);
    await expect(options).toHaveCount(3);
    await expect(optionA).toHaveAttribute('aria-current', 'true');
    await expect(optionA.locator('.status')).toHaveText('进行中');
    await expect(optionB.locator('.status')).toHaveText('进行中');
    await expect(overview.getByText('3 个运行中', { exact: true })).toBeVisible();
    await expect(optionB.locator('.running-overview-location')).toHaveText(
      `${workspaceName} · ${project}`,
    );
    const optionBounds = await options.evaluateAll((buttons) =>
      buttons.map((button, index) => {
        const bounds = button.getBoundingClientRect();
        const title = button.querySelector('strong')!;
        const metadata = button.querySelector('.running-overview-list-meta')!;
        const location = metadata.firstElementChild!;
        const status = metadata.lastElementChild!;
        const next = buttons[index + 1]?.getBoundingClientRect();
        const children = [title, metadata, location, status].map((element) =>
          element.getBoundingClientRect(),
        );
        return {
          title: title.textContent,
          contentInside: children.every(
            ({ left, right }) => left >= bounds.left && right <= bounds.right,
          ),
          beforeNext: !next || bounds.right <= next.left,
          titleTruncated:
            title.scrollWidth > title.clientWidth &&
            getComputedStyle(title).textOverflow === 'ellipsis',
          locationTruncated:
            location.scrollWidth > location.clientWidth &&
            getComputedStyle(location).textOverflow === 'ellipsis',
          statusFits: status.scrollWidth <= status.clientWidth,
        };
      }),
    );
    for (const bounds of optionBounds) {
      expect(bounds).toMatchObject({ contentInside: true, beforeNext: true, statusFits: true });
    }
    for (const title of [mainTitle, otherTitle]) {
      expect(optionBounds.find((bounds) => bounds.title === title)).toMatchObject({
        titleTruncated: true,
        locationTruncated: true,
      });
    }
    await expect(optionA).toBeInViewport({ ratio: 1 });
    await expect(optionB).toBeInViewport({ ratio: 1 });
    expect(await navigation.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
      true,
    );
    for (const button of [
      childrenA,
      paneA.getByRole('button', more),
      overview.getByRole('button', { name: '退出全览' }),
    ]) {
      await expect(button).toBeInViewport({ ratio: 1 });
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    const dimensions = await paneA.locator('.detail-heading-row').evaluate((element) => ({
      headingOverflow: element.scrollWidth - element.clientWidth,
      pageWidth: document.documentElement.scrollWidth,
    }));
    expect(dimensions).toEqual({ headingOverflow: 0, pageWidth: width });
    await expect(overview.getByRole('heading', { name: targetTitle, exact: true })).toHaveCount(0);
    expect(reads).toEqual([]);
    await captureMainNodeList(page, info, `main-node-overview-timeline-${width}px`);

    const records = overview.getByRole('dialog', { name: '执行记录', exact: true });
    await childrenA.tap();
    const entry = records.getByRole('button', { name: targetTitle, exact: true });
    await expect(records.getByText('跨空间子会话的最新动态。')).toBeVisible();
    await expect(records.getByRole('button', { name: '上下文用量', exact: true })).toHaveText('上下文 23.3%');
    await expectAnchoredExecutionRecords(page, childrenA, records, 'below');
    expect(reads).toEqual([{ parentId: ids.modern, offset: 0 }]);
    await entry.tap();
    const execution = overview.getByRole('dialog', { name: '执行会话详情', exact: true });
    await expect(execution.getByRole('heading', { name: targetTitle })).toBeVisible();
    await execution.getByRole('button', { name: '关闭执行会话详情' }).tap();
    await expect(entry).toBeFocused();
    await records.getByRole('button', { name: '关闭执行记录' }).tap();
    await expect(childrenA).toBeFocused();
    const afterA = reads.length;

    const strip = (await navigation.boundingBox())!;
    const touch = await page.context().newCDPSession(page);
    const start = { x: strip.x + strip.width - 30, y: strip.y + strip.height / 2 };
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
    for (const distance of [30, 60, 100]) {
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: start.x - distance, y: start.y }],
      });
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await touch.detach();
    await expect
      .poll(() => navigation.evaluate((element) => element.scrollLeft))
      .toBeGreaterThan(0);
    await expect(optionA).toHaveAttribute('aria-current', 'true');
    await optionB.tap();
    await expect(optionB).toHaveAttribute('aria-current', 'true');
    await expect(optionB.locator('.status')).toBeInViewport({ ratio: 1 });
    await expect(paneB.getByText('旧版会话读取成功。', { exact: true })).toBeVisible();
    await expect(paneA).toHaveCount(0);
    await captureMainNodeList(page, info, `main-node-overview-switched-${width}px`);
    expect(reads).toHaveLength(afterA);
    await childrenB.tap();
    await expect(records.getByText('此主会话暂无已确认的执行记录。')).toBeVisible();
    await expectAnchoredExecutionRecords(page, childrenB, records, 'below');
    expect(reads.slice(afterA)).toEqual([{ parentId: ids.legacy, offset: 0 }]);
    await records.getByRole('button', { name: '关闭执行记录' }).tap();
    await expect(childrenB).toBeFocused();
    const afterB = reads.length;
    await paneB.getByRole('button', more).tap();
    await paneB.getByRole('button', { name: '打开会话详情', exact: true }).tap();
    await expect(overview).toBeHidden();
    const detail = page.getByRole('region', { name: '会话详情', exact: true });
    await expect(detail.getByRole('heading', { name: otherTitle, exact: true })).toBeVisible();
    expect(reads).toHaveLength(afterB);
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
    await overview.getByRole('button', { name: '分屏', exact: true }).click();
    const parent = overview.getByRole('region', {
      name: `本机工作空间 · ${mainTitle}`,
      exact: true,
    });
    await expect(parent.getByRole('heading', { name: mainTitle, exact: true })).toBeVisible();
    const readCount = reads.length;
    await expect(overview.getByRole('dialog', { name: '执行记录' })).toHaveCount(0);
    await expect(overview.getByText(targetTitle, { exact: true })).toHaveCount(0);
    const navigation = overview.getByRole('navigation', { name: '全览会话' });
    await navigation.getByRole('button', { name: /检查旧版本会话解析/ }).tap();
    await expect(
      overview.getByRole('heading', { name: '检查旧版本会话解析', exact: true }),
    ).toBeVisible();
    expect(reads).toHaveLength(readCount);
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
