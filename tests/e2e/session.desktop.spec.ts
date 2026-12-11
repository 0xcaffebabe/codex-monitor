import type { Locator } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ids } from '../fixture.js';
import { expect, localTitle, test } from './monitor.js';

test('session process cleanup confirms the selected processes on the session workspace', async ({
  signedIn: { browserPage, session },
  local,
}) => {
  const base = `/api/workspaces/${local.id}/sessions/${ids.modern}`;
  const revision = 'fixture-revision';
  const first = { pid: 4310, name: 'node.exe', token: 'first-token' };
  const second = { pid: 4312, name: 'python.exe', token: 'second-token' };
  await browserPage.route((url) => url.pathname === base, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), hasProcessCleanup: true } });
  });
  await browserPage.route(`**${base}/processes`, async (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { revision, processes: [first, second] } });
    await route.fulfill({ json: { results: [{ pid: first.pid, status: 'stopped' }] } });
  });
  try {
    await session.open(local.id, ids.modern);
    await session.detail.getByRole('button', { name: '更多会话操作' }).click();
    await session.detail.getByRole('button', { name: '清理残留进程' }).click();
    const dialog = browserPage.getByRole('dialog', { name: '清理残留进程' });
    await expect(dialog.getByRole('checkbox', { name: /node\.exe.*4310/ })).toBeChecked();
    await dialog.getByRole('checkbox', { name: /python\.exe.*4312/ }).uncheck();
    const request = browserPage.waitForRequest(
      (candidate) => candidate.method() === 'POST' && new URL(candidate.url()).pathname === base + '/processes',
    );
    await dialog.getByRole('button', { name: '终止所选（1）' }).click();
    expect((await request).postDataJSON()).toEqual({ revision, processes: [{ pid: first.pid, token: first.token }] });
    await expect(dialog.getByRole('status')).toHaveText('已终止 1 个进程。');
  } finally {
    await browserPage.unrouteAll({ behavior: 'wait' });
  }
});

test('the conversation outline leaves space before messages in desktop layouts', async ({
  signedIn: { browserPage, session },
  local,
  monitor,
}) => {
  async function expectOutlineGutter(pane: Locator) {
    const outline = pane.getByRole('complementary', { name: '对话目录' });
    const message = pane.getByRole('article').first();
    await expect(outline.getByRole('button', { name: '定位第 1 次提问' })).toBeVisible();
    await expect(message).toBeVisible();
    const rail = (await outline.boundingBox())!;
    const content = (await message.boundingBox())!;
    expect(content.x - (rail.x + rail.width)).toBeGreaterThanOrEqual(8);
  }

  await session.open(local.id, ids.modern);
  await expectOutlineGutter(session.detail);

  await monitor.addWorkspace('目录测试工作空间', '目录测试会话');
  await browserPage.setViewportSize({ width: 2048, height: 1000 });
  await browserPage.goto('/overview?workspace=local&view=all');
  const overview = browserPage.getByRole('dialog', { name: '任务全览' });
  await overview.getByRole('button', { name: '切换到分屏' }).click();
  const localPane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}` });
  const remotePane = overview.getByRole('region', { name: '目录测试工作空间 · 目录测试会话' });
  await expectOutlineGutter(localPane);
  await expectOutlineGutter(remotePane);

  await localPane.getByRole('button', { name: '更多会话操作' }).click();
  await localPane.getByRole('button', { name: '放大此会话' }).click();
  await expect(remotePane).toBeHidden();
  await expectOutlineGutter(localPane);
});

test('browser completion commentary shows its title in the session and running overview', async ({
  signedIn: { browserPage, session },
  local,
  context,
}) => {
  const title = 'Verified "field mapping" and *validation*';
  const marker = '::browser-complete{title=' + JSON.stringify(title) + '}';
  const insert = local.data.hist.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
  const startedAt = Date.now();
  const progress = '正在继续检查导入结果。';
  const messages = [
    { id: 'browser-marker-example', text: marker, phase: 'final_answer' },
    { id: 'browser-progress', text: progress, phase: 'commentary' },
    { id: 'browser-complete', text: marker, phase: 'commentary' },
  ];
  for (const [index, message] of messages.entries()) {
    insert.run(
      ids.modern,
      'turn-1',
      message.id,
      100 + index,
      startedAt + index,
      JSON.stringify({ type: 'agentMessage', ...message }),
      null,
      null,
    );
  }

  await session.open(local.id, ids.modern);
  const completion = session.detail.locator('#event-browser-complete');
  await expect(completion.getByText('浏览器操作完成')).toBeVisible();
  await expect(completion.locator('.message-content')).toHaveText(title);
  await expect(session.detail.locator('#event-browser-progress')).toContainText('进展更新');
  await expect(session.detail.locator('#event-browser-marker-example')).toContainText('::browser-complete');

  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await completion.getByRole('button', { name: '复制消息' }).click();
  await expect.poll(() => browserPage.evaluate(() => navigator.clipboard.readText())).toBe(title);

  await browserPage.getByRole('button', { name: '定位第 1 次提问' }).hover();
  await expect(browserPage.getByRole('button', { name: '跳转到第 1 次提问' })).toContainText(progress);

  await browserPage.goto('/overview?workspace=local&view=all');
  const pane = browserPage.getByRole('region', { name: '本机工作空间 · ' + localTitle });
  const overviewCompletion = pane.getByRole('article').filter({ hasText: '浏览器操作完成' });
  await expect(overviewCompletion.locator('.message-content')).toHaveText(title);
  await browserPage.evaluate(() => navigator.clipboard.writeText(''));
  await overviewCompletion.getByRole('button', { name: '复制消息' }).click();
  await expect.poll(() => browserPage.evaluate(() => navigator.clipboard.readText())).toBe(title);
  await pane.getByRole('button', { name: '定位第 1 次提问' }).hover();
  await expect(pane.getByRole('button', { name: '跳转到第 1 次提问' })).toContainText(progress);
});

test('a Visualize reference opens an interactive preview on its workspace', async ({
  signedIn: { browserPage, session },
  monitor,
}) => {
  const remote = await monitor.addWorkspace('可视化工作空间', '交互图表会话');
  const root = path.join(remote.data.home, 'visualizations', '2026', '12', '04', ids.modern);
  await mkdir(root, { recursive: true });
  const previewFile = path.join(root, 'chart.html');
  await writeFile(previewFile, [
    '<button id="chart">显示明细</button><output id="isolation"></output>',
    '<script>',
    'const chart = document.getElementById("chart");',
    'chart.onclick = () => chart.textContent = "已显示明细";',
    'const isolation = document.getElementById("isolation");',
    'try { void parent.document; } catch (error) { isolation.textContent = error.name; }',
    'fetch("/api/health").catch(() => isolation.textContent += " · 请求已拦截");',
    '</script>',
  ].join('\n'));
  await writeFile(path.join(remote.data.root, 'notes.md'), '# 后续引用');
  const marker = '\uE200visualize\uE202' + JSON.stringify({
    path: previewFile.replaceAll('\\', '/'), title: '交互图表', mode: 'wide',
  }) + '\uE201';
  remote.data.append(['图表已更新。', marker, '', '[打开后续引用](../notes.md)'].join('\n'));
  await session.open(remote.id, ids.modern);
  const link = session.detail.getByRole('button', { name: '预览可视化 交互图表' });
  await expect(session.detail.getByText('图表已更新。')).toBeVisible();
  await expect(session.detail.getByRole('button', { name: '打开后续引用' })).toBeVisible();
  const previewResponse = browserPage.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname.startsWith('/api/workspaces/' + remote.id + '/sessions/') &&
      url.pathname.includes('/file-preview/');
  });
  const previewRequests: string[] = [];
  browserPage.on('request', (request) => {
    if (!request.isNavigationRequest() && request.frame().url().endsWith('/visualization-preview.html'))
      previewRequests.push(new URL(request.url()).pathname);
  });
  await link.click();
  expect((await previewResponse).ok()).toBeTruthy();
  const dialog = browserPage.getByRole('dialog', { name: '可视化预览' });
  const frame = dialog.frameLocator('iframe');
  await expect(frame.getByRole('status')).toHaveText('SecurityError · 请求已拦截');
  expect(previewRequests).not.toContain('/api/health');
  const chart = frame.getByRole('button', { name: '显示明细', exact: true });
  const closePreview = dialog.getByRole('button', { name: '关闭可视化预览' });
  // Re-enter the frame on each attempt so Chromium receives a new pointer movement.
  await expect(async () => {
    await closePreview.hover({ timeout: 2000 });
    await chart.hover({ timeout: 2000 });
    await expect(frame.locator('#chart:hover')).toBeVisible({ timeout: 750 });
  }).toPass({ timeout: 10000 });
  await chart.click();
  await expect(frame.getByRole('button', { name: '已显示明细' })).toBeVisible();
  await closePreview.click();
  await expect(link).toBeFocused();

  await browserPage.goto('/overview?workspace=' + remote.id + '&view=all');
  const overview = browserPage.getByRole('dialog', { name: '任务全览' });
  await overview.getByRole('navigation', { name: '全览会话' })
    .getByRole('button', { name: /交互图表会话/ }).click();
  const pane = overview.getByRole('region', { name: '可视化工作空间 · 交互图表会话' });
  await pane.getByRole('button', { name: '预览可视化 交互图表' }).click();
  await expect(chart).toBeVisible();
});

test('session information displays the completed context compaction count', async ({
  signedIn: { browserPage, session },
  local,
}) => {
  const rollout = path.join(local.data.home, 'sessions', `rollout-${ids.modern}.jsonl`);
  const compaction = { type: 'contextCompaction', id: 'compact-1' };
  const insert = local.data.hist.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
  const startedAt = Date.now();
  insert.run(
    ids.modern,
    'turn-1',
    compaction.id,
    100,
    startedAt,
    JSON.stringify(compaction),
    startedAt,
    null,
  );

  await session.open(local.id, ids.modern);
  await session.detail.getByRole('button', { name: '更多会话操作' }).click();
  await session.detail.getByRole('button', { name: '会话信息', exact: true }).click();
  const dialog = browserPage.getByRole('dialog', { name: '会话信息' });
  const compactions = dialog.locator('dl > div').filter({ hasText: '上下文压缩' }).locator('dd');
  await expect(compactions).toHaveText('0 次');

  local.data.hist
    .prepare('UPDATE thread_items SET completed_at_ms=? WHERE item_id=?')
    .run(Date.now(), compaction.id);
  await appendFile(rollout, JSON.stringify({ type: 'compacted', payload: {} }) + '\n');
  await expect(compactions).toHaveText('1 次');

  await browserPage.setViewportSize({ width: 390, height: 844 });
  await expect(compactions).toBeInViewport();
});

test('the composer returns to append when compaction ends in the active turn', async ({
  signedIn: { session },
  local,
}) => {
  local.data.state.prepare("UPDATE threads SET source='cli' WHERE id=?").run(ids.modern);
  local.control.compacting = true;
  await session.open(local.id, ids.modern);
  await session.writeDraft('draft to append');
  const hint = session.detail.getByText(/正在压缩上下文.*排队/);
  await expect(hint).toBeVisible();
  await expect(session.detail.getByRole('button', { name: '加入队列', exact: true })).toBeEnabled();

  local.control.compacting = false;
  await expect(session.detail.getByRole('button', { name: '追加消息', exact: true })).toBeEnabled({
    timeout: 4000,
  });
  await expect(hint).toBeHidden();
  await expect(session.draft).toHaveValue('draft to append');
});

test('opening a failed-turn notice and closing a completion marks the session read on its workspace', async ({
  signedIn: { browserPage, session },
  local,
  monitor,
}) => {
  const title = '远端会话';
  const polled: string[] = [];
  await browserPage.route('**/api/notifications/completions', async (route) => {
    polled.push(route.request().url());
    await route.abort();
  });
  const remote = await monitor.addWorkspace('任务主机', title);
  const finishTurn = (ordinal: number, status: 'completed' | 'failed') => {
    const now = Math.floor(Date.now() / 1000);
    remote.data.hist
      .prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?)')
      .run(ids.modern, randomUUID(), ordinal, status, now - 1, now);
  };
  const notices = browserPage.getByRole('region', { name: '任务通知' });

  finishTurn(100, 'failed');
  await expect(notices.getByText('任务失败', { exact: true })).toBeVisible();
  await notices.getByRole('link', { name: `查看失败会话：${title}` }).click();
  await expect.poll(() => remote.control.readThreads).toEqual([ids.modern]);
  await expect(session.heading(title)).toBeVisible();
  await expect(notices).toHaveCount(0);

  finishTurn(101, 'completed');
  await notices.getByRole('button', { name: `关闭通知：${title}` }).click();
  await expect(notices).toHaveCount(0);
  await expect.poll(() => remote.control.readThreads).toEqual([ids.modern, ids.modern]);
  expect(local.control.readThreads).toEqual([]);
  expect(polled).toEqual([]);
});

test('the session header and composer follow desktop ownership after a turn completes', async ({
  signedIn: { browserPage, session },
  local,
}) => {
  await browserPage.clock.install();
  const completedAt = Math.floor(Date.now() / 1000) - 10 * 60;
  local.data.hist
    .prepare("UPDATE thread_turns SET status='completed',started_at=?,completed_at=? WHERE thread_id=?")
    .run(completedAt - 60, completedAt, ids.modern);
  await session.open(local.id, ids.modern);

  const meta = session.detail.locator('.detail-heading-meta');
  const owner = meta.getByText('Codex 桌面端持有', { exact: true });
  await expect(meta).toContainText('已完成');
  await expect(owner).toBeVisible();
  await browserPage.setViewportSize({ width: 390, height: 844 });
  const ownerIcon = meta.getByRole('img', { name: 'Codex 桌面端持有' });
  await expect(ownerIcon).toBeInViewport();
  await session.detail.getByRole('button', { name: '发送设置', exact: true }).click();
  const desktopChannel = session.detail.getByRole('checkbox', { name: '桌面通道', exact: true });
  await expect(desktopChannel).toBeVisible();
  await expect(desktopChannel).toBeChecked();
  await expect(desktopChannel).toBeDisabled();

  local.control.owner = 'monitor';
  await browserPage.clock.fastForward(10000);
  await expect(ownerIcon).toHaveCount(0);
  await expect(desktopChannel).not.toBeChecked();
  await expect(desktopChannel).toBeEnabled();
  await desktopChannel.check();
});

test('desktop-owned sessions send prompts through the desktop and still run slash commands', async ({
  signedIn: { browserPage, session },
  local,
}) => {
  const notices = browserPage.getByRole('region', { name: '任务通知' });
  const closeCompletion = async () => {
    await notices.getByRole('button', { name: `关闭通知：${localTitle}` }).click();
    await expect(notices).toHaveCount(0);
  };
  await session.open(local.id, ids.modern);
  await session.sendMessage('自动通过桌面通道发送');
  await expect.poll(() => local.control.lastSend.channel).toBe('desktop');
  await expect(session.draft).toHaveValue('');

  await closeCompletion();

  await session.detail.getByRole('button', { name: '快捷操作', exact: true }).click();
  await session.detail.getByRole('button', { name: '提交代码', exact: true }).click();
  await expect.poll(() => local.control.sends).toBe(2);
  expect(local.control.lastSend.channel).toBe('desktop');
  await expect(session.draft).toHaveValue('');

  await closeCompletion();

  await session.sendMessage('  /help');
  await expect(session.detail.getByText('可用指令：/compact 压缩上下文', { exact: false })).toBeVisible();
  expect(local.control.sends).toBe(2);
});

test('the merge push cleanup shortcut supports search, direct send, and editing', async ({
  signedIn: { browserPage, session },
  local,
}) => {
  const prompt = '如果不是在主分支上开发的，要合并回主分支并清理 worktree，否则直接提交并推送';
  const latestInput = local.data.hist.prepare(`
    SELECT json_extract(item_json, '$.content[0].text') AS text FROM thread_items
    WHERE thread_id=? AND json_extract(item_json, '$.type')='userMessage'
    ORDER BY rollout_ordinal DESC LIMIT 1
  `);
  await session.open(local.id, ids.modern);
  const openShortcuts = session.detail.getByRole('button', { name: '快捷操作', exact: true });
  await openShortcuts.click();
  const group = session.detail.getByRole('region', { name: '代码协作', exact: true });
  const adjacent = group.getByRole('button', { name: /^(提交并推送代码|合并推送清理)$/ });
  await expect(adjacent.nth(0)).toHaveAccessibleName('提交并推送代码');
  await expect(adjacent.nth(1)).toHaveAccessibleName('合并推送清理');

  await session.detail.getByRole('textbox', { name: '搜索快捷操作' }).fill('WORKTREE');
  await expect(group.getByRole('button', { name: '提交并推送代码', exact: true })).toHaveCount(0);
  await group.getByRole('button', { name: '合并推送清理', exact: true }).click();
  await expect.poll(() => latestInput.get(ids.modern)?.text).toBe(prompt);
  await expect(session.draft).toHaveValue('');
  await browserPage.getByRole('button', { name: `关闭通知：${localTitle}` }).click();

  await openShortcuts.click();
  await group.getByRole('button', { name: '填入合并推送清理提示词', exact: true }).click();
  await expect(session.draft).toHaveValue(prompt);
  await expect(session.draft).toBeFocused();
  expect(local.control.sends).toBe(1);

  const edited = prompt + '\n请先检查当前分支';
  await session.sendMessage(edited);
  await expect.poll(() => latestInput.get(ids.modern)?.text).toBe(edited);
  await expect(session.draft).toHaveValue('');
});

test('reads archived history and renders untrusted conversation Markdown without remote images', async ({
  signedIn: { browserPage, workspace, session },
  local,
}) => {
  const externalImages: string[] = [];
  const externalHost = 'example.com';
  browserPage.on('request', (request) => {
    if (new URL(request.url()).hostname === externalHost) externalImages.push(request.url());
  });
  await workspace.showArchivedSessions();
  await workspace.openSession('已归档的历史会话');
  await expect(session.message('旧版会话读取成功。')).toBeVisible();

  await session.open(local.id, ids.modern);
  await expect(session.heading(localTitle)).toBeVisible();
  await expect(session.markdownCell('通过')).toBeVisible();
  await expect(session.forbiddenMarkdownElements(externalHost)).toHaveCount(0);
  expect(externalImages).toEqual([]);
});

test('copies individual Markdown code blocks with their whitespace intact', async ({
  signedIn: { browserPage, session },
  context,
  local,
}) => {
  const multiline = `if (ready) {\n  console.log('${'x'.repeat(160)}');\n}\n`;
  local.data.append(`Inline \`ready\`\n\n\`\`\`js\n${multiline}\n\`\`\`\n\n\`\`\`\nnode example.js\n\`\`\``);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await session.open(local.id, ids.modern);

  const buttons = session.timeline.getByRole('button', { name: '复制代码', exact: true });
  await expect(buttons).toHaveCount(2);
  const first = buttons.first();
  await browserPage.setViewportSize({ width: 390, height: 844 });
  await session.timeline.locator('pre').filter({ hasText: 'if (ready)' }).evaluate((pre) => {
    pre.scrollLeft = pre.scrollWidth;
  });
  await expect(first).toBeInViewport();
  await first.click();
  await expect(first).toHaveAttribute('title', '已复制到剪贴板');
  const copied = await browserPage.evaluate(() => navigator.clipboard.readText());
  expect(copied.replace(/\r\n/g, '\n')).toBe(multiline);

  const second = buttons.last();
  await second.click();
  await expect(second).toHaveAttribute('title', '已复制到剪贴板');
  expect(await browserPage.evaluate(() => navigator.clipboard.readText())).toBe('node example.js');
});

test('opens a linked file outside the selected workspace project and downloads its workbook', async ({
  signedIn: { browserPage, session },
  monitor,
  local,
}) => {
  const remote = await monitor.addWorkspace('报告主机', '验证报告文件引用');
  const filename = '结果 日志.txt';
  const workbook = '结果 表.xlsx';
  const workbookData = Buffer.from([0x50, 0x4b, 3, 4, 0, 0]);
  const message = [
    '| 内容 | 项目文件 |',
    '| --- | --- |',
    `| 验证结果 | [外部日志](<../${filename}#L3-L4>) |`,
    '',
    '[验收表格][result]',
    '',
    `[result]: <../${workbook}>`,
    '',
    '[网页](https://example.com/docs)',
  ].join('\n');
  await writeFile(path.join(local.data.root, filename), '本机文件');
  await writeFile(path.join(remote.data.root, filename), '报告文件\n记录开始\n报告主机的第 3 行\n报告主机的第 4 行\n');
  await writeFile(path.join(remote.data.root, workbook), workbookData);
  local.data.append(message);
  remote.data.append(message);
  await session.open(remote.id, ids.modern);
  const link = session.detail.getByRole('button', { name: '外部日志', exact: true });
  let opened = 0;
  browserPage.on('request', (request) => {
    if (new URL(request.url()).pathname.includes('/file-preview/')) opened++;
  });
  await expect(link).toBeVisible();
  expect(opened).toBe(0);
  await expect(session.detail.getByRole('link', { name: '网页', exact: true })).toHaveAttribute('href', 'https://example.com/docs');
  await link.click();
  const dialog = browserPage.getByRole('dialog', { name: '文件预览' });
  await expect(dialog.getByRole('heading', { name: filename })).toBeVisible();
  await expect(dialog).toContainText('报告主机 · 第 3–4 行');
  await expect(dialog.locator('.file-preview-line.highlighted')).toHaveCount(2);
  await expect(dialog.locator('[data-target-line]')).toContainText('报告主机的第 3 行');
  await browserPage.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(link).toBeFocused();

  await session.detail.getByRole('button', { name: '验收表格', exact: true }).click();
  const downloading = browserPage.waitForEvent('download');
  await dialog.getByRole('button', { name: '下载文件' }).click();
  const downloaded = await downloading;
  expect(downloaded.suggestedFilename()).toBe(workbook);
  expect(await readFile(await downloaded.path())).toEqual(workbookData);
});

test('a submitted message reaches a second tab via the real session stream', async ({
  signedIn: app,
  local,
}) => {
  await app.session.open(local.id, ids.modern);
  const observer = await app.newTab();
  const now = Date.now();
  await observer.browserPage.clock.install({ time: now });
  await observer.browserPage.clock.pauseAt(now + 1000);
  const stream = observer.browserPage.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/workspaces/${local.id}/stream` &&
      new URL(response.url()).searchParams.get('session') === ids.modern &&
      response.ok(),
  );
  await observer.session.open(local.id, ids.modern);
  expect((await stream).headers()['content-type']).toContain('text/event-stream');
  await expect(observer.session.liveSync).toBeVisible();
  await expect(observer.session.heading(localTitle)).toBeVisible();

  const prompt = '请验证消息已通过加密连接同步';
  await app.session.sendMessage(prompt);
  await expect(observer.session.message(`测试回复：${prompt}`)).toBeVisible();
  expect(local.control.sends).toBe(1);
});

test('the open conversation receives new records again after a real client disconnect', async ({
  signedIn: { session, workspace },
  local,
}) => {
  await session.open(local.id, ids.modern);
  await expect(session.liveSync).toBeVisible();
  await expect(session.heading(localTitle)).toBeVisible();
  local.data.append('断开前写入的会话记录');
  await expect(session.message('断开前写入的会话记录')).toBeVisible();

  await local.stop();
  await expect(workspace.offlineNotice).toBeVisible();
  await expect(session.liveSync).toBeHidden();
  await local.start();
  await expect(workspace.offlineNotice).toBeHidden();
  await expect(session.liveSync).toBeVisible();
  local.data.append('重连后写入的会话记录');
  await expect(session.message('重连后写入的会话记录')).toBeVisible();
});

test('a completed goal leaves the composer but remains in goal management', async ({
  signedIn: { browserPage, session },
  local,
}, info) => {
  await browserPage.clock.install();
  await session.open(local.id, ids.modern);
  const objective = '验证目标完成后的显示';
  const goalStrip = session.detail.getByLabel('会话目标', { exact: true });
  const notice = session.detail.getByText('目标已更新，Codex 已接收执行指令。', { exact: true });
  const shortcuts = session.detail.getByRole('button', { name: '快捷操作', exact: true });
  const manager = await session.openGoalManager();
  await expect(manager).toBeInViewport({ ratio: 1 });
  await manager.getByRole('textbox', { name: '目标内容', exact: true }).fill(objective);
  const refreshed = browserPage.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith(`/sessions/${ids.modern}/goal`) && response.ok(),
  );
  await manager.getByRole('button', { name: '设置目标并执行', exact: true }).click();
  await manager.getByRole('button', { name: '关闭目标管理', exact: true }).click();
  await expect(shortcuts).toBeFocused();
  await expect(goalStrip).toHaveAttribute('data-status', 'active');
  await expect(notice).toBeVisible();
  await (await refreshed).finished();

  const edit = goalStrip.getByRole('button', { name: '修改目标', exact: true });
  await edit.click();
  await expect(manager).toBeInViewport({ ratio: 1 });
  await expect(manager.getByRole('textbox', { name: '目标内容' })).toHaveValue(objective);
  const screenshot = info.outputPath('goal-dialog-session-detail-1440x1000.png');
  await browserPage.screenshot({ path: screenshot, animations: 'disabled' });
  await info.attach('goal-dialog-session-detail-1440x1000', { path: screenshot, contentType: 'image/png' });
  await browserPage.keyboard.press('Escape');
  await expect(manager).toBeHidden();
  await expect(edit).toBeFocused();

  local.control.goals.get(ids.modern).status = 'complete';
  await browserPage.clock.fastForward(10000);
  await expect(goalStrip).toHaveCount(0);
  await expect(notice).toHaveCount(0);

  const currentGoal = (await session.openGoalManager()).getByLabel('当前目标', { exact: true });
  await expect(currentGoal).toContainText('已完成');
  await expect(currentGoal).toContainText(objective);
});

test('new-session tabs preserve workspace drafts and create in the selected project', async ({
  signedIn: { newSession, session },
  monitor,
  local,
}) => {
  const remote = await monitor.addWorkspace('远程工作空间', '远程会话');
  const offline = await monitor.addWorkspace('离线工作空间', '离线会话');
  await offline.stop();
  const project = { id: randomUUID(), name: '报表项目', path: path.join(remote.data.root, 'reports') };
  await mkdir(project.path);
  const defaultProjects = await remote.control.projects();
  remote.control.projects = async () => [...defaultProjects, project];

  await newSession.open();
  const localTab = newSession.workspaceTab('本机工作空间');
  const remoteTab = newSession.workspaceTab('远程工作空间');
  await expect(localTab).toHaveAttribute('aria-selected', 'true');
  await expect(newSession.workspaceTab(/离线工作空间/)).toBeDisabled();
  await expect(newSession.project('work')).toBeChecked();
  await newSession.draft.fill('本机草稿');

  await localTab.press('ArrowRight');
  await expect(remoteTab).toBeFocused();
  await remoteTab.press('Enter');
  await expect(remoteTab).toHaveAttribute('aria-selected', 'true');
  await expect(remoteTab).toBeFocused();
  await expect(newSession.draft).toHaveValue('');
  await newSession.project(project.name).check();
  await localTab.click();
  await expect(newSession.draft).toHaveValue('本机草稿');
  await expect(newSession.project(project.name)).toHaveCount(0);
  await remoteTab.click();
  await expect(newSession.project(project.name)).toBeChecked();

  const prompt = '在报表项目创建会话';
  await newSession.createAndSend(prompt);
  await expect(session.message(prompt)).toBeVisible();
  const created = remote.data.state.prepare('SELECT cwd FROM threads WHERE id=?').get(session.currentId());
  expect(created?.cwd).toBe(project.path);
  expect(local.control.creates).toBe(0);
});

test('prepares a new conversation to take over a referenced session', async ({
  signedIn: { browserPage, newSession },
  monitor,
  local,
}) => {
  const title = '待接手的会话';
  const remote = await monitor.addWorkspace('远程工作空间', title);
  await newSession.open();
  await expect(newSession.project('work')).toBeChecked();
  const draft = '请先检查现有改动';
  await newSession.draft.fill(draft);

  const dialog = browserPage.getByRole('dialog', { name: '引用会话' });
  const attachments = browserPage.getByRole('list', { name: '待发送附件' });
  async function openReference() {
    await browserPage.getByRole('button', { name: '添加内容', exact: true }).click();
    await browserPage.getByRole('button', { name: '引用会话', exact: true }).click();
  }

  await openReference();
  await dialog.getByRole('button', { name: `引用会话 ${title}（远程工作空间）` }).click();
  await expect(dialog).toBeHidden();
  await expect(attachments).toContainText(`会话-远程工作空间-${title}.md`);
  await expect(newSession.draft).toHaveValue(draft);
  await attachments.getByRole('button', { name: /移除附件/ }).click();
  await expect(attachments).toHaveCount(0);

  const exportPath = `/api/workspaces/${remote.id}/sessions/${ids.modern}/export`;
  await browserPage.route(
    `**${exportPath}`,
    (route) => route.fulfill({ status: 500, json: { error: '会话导出失败' } }),
    { times: 1 },
  );
  await openReference();
  const takeover = dialog.getByRole('button', { name: `接手会话 ${title}（远程工作空间）` });
  await takeover.click();
  await expect(dialog.getByRole('alert')).toContainText('会话导出失败');
  await expect(newSession.draft).toHaveValue(draft);
  await expect(attachments).toHaveCount(0);

  await takeover.click();
  await expect(dialog).toBeHidden();
  await expect(newSession.draft).toHaveValue(
    new RegExp(`^${draft}\\n\\n请阅读附上的旧会话记录.*继续。$`),
  );
  await expect(attachments.getByRole('listitem')).toHaveCount(1);
  await expect(attachments).toContainText(`会话-远程工作空间-${title}.md`);
  expect(local.control.creates).toBe(0);
  expect(remote.control.creates).toBe(0);
});

test('creates a session and waits for one explicit approval before writing the requested file', async ({
  signedIn: { newSession, session },
  local,
}) => {
  await newSession.open();
  await expect(newSession.permissions).toHaveValue('inherit');
  await newSession.choosePermissions('workspace-write-network');
  await newSession.createAndSend('APPROVAL_TEST:permissions');

  await expect(session.approval).toContainText('允许访问网络');
  await expect(session.approval).toContainText('仅本轮有效');
  const sessionId = session.currentId();
  expect(sessionId).toBeTruthy();
  const output = path.join(local.data.root, 'approval-output', `${sessionId}.txt`);
  await expect(readFile(output, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  await session.approveOnce();
  await expect(session.message('测试回复：APPROVAL_ALLOWED')).toBeVisible();
  await expect(session.allowOnce).toHaveCount(0);
  expect(await readFile(output, 'utf8')).toBe('approved\n');
  expect(local.control.creates).toBe(1);
});
