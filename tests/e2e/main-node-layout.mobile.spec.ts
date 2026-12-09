import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ids } from '../fixture.js';
import { captureMainNodeList, openMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';

for (const width of [320, 390]) {
  test(`Main Node keeps the reference dialog scrollable at ${width} pixels`, async ({
    page, signedIn: _signedIn, local,
  }, info) => {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 844 });
    const now = Math.floor(Date.now() / 1000);
    const insert = local.data.state.prepare(`
      INSERT INTO threads
        (id, title, cwd, rollout_path, created_at, updated_at, updated_at_ms, archived, tokens_used, source, history_mode)
      VALUES (?, ?, ?, '', ?, ?, ?, 1, 0, 'vscode', 'legacy')
    `);
    for (let i = 1; i <= 18; i++)
      insert.run(randomUUID(), `隔离参考会话 ${i}`, path.join(local.data.root, 'project'), now - i, now - i, (now - i) * 1000);
    const list = await openMainNodeList(page, local.id);
    const selected = list.getByRole('link', { name: localTitle, exact: true });
    await expect(selected.locator('.main-node-execution-count')).toHaveText('0');
    const [badgeRight, timeRight] = await selected.evaluate((element) =>
      ['.main-node-execution-count', 'time'].map((selector) => element.querySelector(selector)!.getBoundingClientRect().right),
    );
    expect(badgeRight).toBeCloseTo(timeRight, 0);
    await selected.locator('.main-node-execution-count').tap();
    const detail = page.getByRole('region', { name: '会话详情', exact: true });
    const editor = detail.getByRole('textbox', { name: '发送给 Codex 的消息' });
    await editor.fill('手机引用草稿');
    const open = async () => {
      await detail.getByRole('button', { name: '添加内容', exact: true }).tap();
      await detail.getByRole('button', { name: '引用会话', exact: true }).tap();
    };
    const reference = page.getByRole('dialog', { name: '引用会话', exact: true });
    await open();
    await expect(reference).toBeInViewport({ ratio: 1 });
    await expect(reference).toHaveCSS('position', 'fixed');
    const results = reference.locator('.session-reference-results');
    await expect(results.getByRole('listitem')).toHaveCount(23);
    expect(await results.evaluate((element) => {
      element.scrollTop = 100;
      return element.scrollTop;
    })).toBe(100);
    const close = reference.getByRole('button', { name: '关闭引用会话', exact: true });
    await expect(close).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]))
      .toEqual([width, page.viewportSize()!.height]);
    await captureMainNodeList(page, info, `main-node-reference-${width}px`);
    await close.tap();
    await expect(reference).toBeHidden();
    await open();
    await reference.getByRole('textbox').fill('检查旧版本会话解析');
    await reference.getByRole('button', { name: '引用会话 检查旧版本会话解析（本机工作空间）' }).tap();
    await expect(reference).toBeHidden();
    await expect(detail.getByRole('list', { name: '待发送附件' })).toContainText('检查旧版本会话解析.md');
    await expect(editor).toHaveValue('手机引用草稿');
  });

  test(`Main Node running sessions stay in project scope across history filters at ${width} pixels`, async ({
    page,
    signedIn: _signedIn,
    local,
    monitor,
  }, info) => {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 844 });
    const project = path.join(local.data.root, 'project');
    await monitor.addWorkspace('其他节点', '其他节点同路径的运行会话', undefined, project);
    local.data.state
      .prepare('UPDATE threads SET title=?, cwd=? WHERE id=?')
      .run('同节点其他项目的运行会话', path.join(local.data.root, 'other-project'), ids.outside);
    const running = local.data.hist.prepare(
      'INSERT INTO thread_turns VALUES(?, ?, 1, ?, ?, NULL)',
    );
    const now = Math.floor(Date.now() / 1000);
    for (const id of [ids.legacy, ids.outside, ids.child, ids.archived]) {
      running.run(id, 'test-turn', 'inProgress', now);
    }
    const archived = '已归档的历史会话';
    const add = local.data.state.prepare(`
      INSERT INTO threads
        (id, title, cwd, rollout_path, created_at, updated_at, updated_at_ms, archived, tokens_used, source, history_mode)
      VALUES (?, ?, ?, '', ?, ?, ?, 1, 0, 'vscode', 'legacy')
    `);
    for (let i = 1; i <= 60; i++) {
      add.run(randomUUID(), `归档记录 ${i}`, project, now - i, now - i, (now - i) * 1000);
    }
    const list = await openMainNodeList(page, local.id);
    const search = list.getByRole('textbox', { name: '搜索主会话' });
    const filter = list.getByRole('button', { name: '已归档', exact: true });
    await filter.tap();
    await expect(list.getByRole('link')).toHaveCount(60);
    await list.getByRole('button', { name: '加载更多会话' }).tap();
    await expect(list.getByRole('link')).toHaveCount(61);
    await search.fill(archived);
    const archivedRow = list.getByRole('link', { name: archived });
    await expect(list.getByRole('link')).toHaveCount(1);
    await archivedRow.tap();
    const archivedUrl = page.url();
    const detail = page.getByRole('region', { name: '会话详情', exact: true });
    await expect(detail.getByRole('heading', { name: archived })).toBeVisible();

    const dock = page.getByRole('navigation', { name: '任务导航' });
    const openRunning = dock.getByRole('button', { name: '查看运行中的会话' });
    await expect(openRunning).toBeInViewport({ ratio: 1 });
    await expect(openRunning).toHaveAccessibleDescription('2 个运行中的会话');
    await expect(openRunning).toContainText('2');
    await openRunning.tap();
    const dialog = page.getByRole('dialog', { name: '运行中的会话', exact: true });
    const rows = dialog.locator('.running-sessions-list').getByRole('button');
    await expect(rows).toHaveCount(2);
    await expect(dialog.getByRole('button', { name: /检查旧版本会话解析/ })).toBeVisible();
    await expect(dialog.getByText('work', { exact: true })).toBeVisible();
    await captureMainNodeList(page, info, `main-node-running-${width}px`);
    await dialog.getByRole('button', { name: new RegExp(localTitle) }).tap();
    await expect(dialog).toBeHidden();
    await expect(detail.getByRole('heading', { name: localTitle })).toBeVisible();
    await expect(detail.getByText('已接入本机会话。', { exact: true })).toBeVisible();
    const url = new URL(page.url());
    expect(url.pathname).toBe('/main-node');
    expect(url.searchParams.get('workspace')).toBe(local.id);
    expect(url.searchParams.get('session')).toBe(ids.modern);
    const editor = detail.getByRole('textbox', { name: '发送给 Codex 的消息' });
    await editor.fill('运行中会话的草稿');
    await expect(editor).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.goBack();
    await expect(page).toHaveURL(archivedUrl);
    await expect(detail.getByRole('heading', { name: archived })).toBeVisible();
    await dock.getByRole('button', { name: '会话', exact: true }).tap();
    await expect(archivedRow).toBeVisible();
    await expect(search).toHaveValue(archived);
    await expect(filter).toHaveAttribute('aria-pressed', 'true');
  });
}
