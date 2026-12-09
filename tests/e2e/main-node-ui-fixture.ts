import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { appendContextUsage, appendExecutions, executionEvent } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { captureMainNodeList, observeMainNodeExecutionReads } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

export function checkMainNodeLayout(width: number, height: number) {
  test(`execution dialog, record card and main composer fit at ${width}px`, async ({
    page, signedIn: _signedIn, local, monitor,
  }, info) => {
    test.setTimeout(60000);
    const mobile = width <= 760;
    await page.setViewportSize({ width, height });
    const title = '核对长标题末尾的打开箭头和较窄记录卡片中的时间与上下文用量'.repeat(2);
    const node = await monitor.addWorkspace('隔离执行节点', title);
    appendExecutions(local.data.home, ids.modern, executionEvent(node.id));
    appendContextUsage(node.data.home, ids.modern, 90_000, 120_000);
    for (let index = 1; index <= 29; index += 1) node.data.append(`执行日志验收第 ${index} 条`);
    await page.goto('/main-code');
    const desk = new MainNodeShortcutsPage(page);
    await desk.setMainProject(local.id);
    await page.getByRole('link', { name: localTitle, exact: true }).click();
    if (mobile) await page.getByRole('button', { name: '子会话', exact: true }).tap();
    const records = page.getByRole(mobile ? 'dialog' : 'complementary', { name: '执行记录', exact: true });
    const entry = records.getByRole('button', { name: title, exact: true });
    const card = records.getByRole('listitem');
    await expect(card.getByRole('button', { name: '上下文用量', exact: true })).toHaveText('上下文 75%');
    await expect(entry).toBeInViewport({ ratio: 1 });
    const cardFit = await card.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const panel = element.closest('.main-node-records-body')!.getBoundingClientRect();
      const content = Array.from(element.querySelectorAll('button, button > svg, time, .status, .main-node-record-preview'))
        .filter((item) => item.getClientRects().length);
      return {
        left: box.left - panel.left,
        right: panel.right - box.right,
        top: box.top - panel.top,
        inside: content.every((item) => {
          const bounds = item.getBoundingClientRect();
          return bounds.left >= box.left + 10 && bounds.right <= box.right - 10;
        }),
        overflows: element.scrollWidth > element.clientWidth,
      };
    });
    expect(cardFit).toMatchObject({ inside: true, overflows: false });
    expect(Math.min(cardFit.left, cardFit.right)).toBeGreaterThanOrEqual(12);
    expect(cardFit.top).toBeGreaterThanOrEqual(4);
    const context = card.getByRole('button', { name: '上下文用量', exact: true });
    await context.click();
    await expect(records.getByRole('meter')).toHaveAttribute('aria-valuenow', '75');
    await page.keyboard.press('Escape');
    await captureMainNodeList(page, info, `execution-record-${width}`);

    await entry.click();
    const execution = page.getByRole('dialog', { name: '执行会话详情', exact: true });
    await expect(execution.getByRole('heading', { name: title, exact: true })).toBeVisible();
    const editor = execution.getByRole('textbox', { name: '发送给 Codex 的消息' });
    await expect(editor).toBeInViewport({ ratio: 1 });
    const spacing = await execution.evaluate((element) => {
      const outer = element.getBoundingClientRect();
      const prompt = element.querySelector('.prompt-form')!.getBoundingClientRect();
      const heading = element.querySelector('.detail-header')!;
      const timeline = element.querySelector('.timeline')!;
      const scroll = element.querySelector('.timeline-scroll')!.getBoundingClientRect();
      const start = (node: Element) => node.getBoundingClientRect().left + parseFloat(getComputedStyle(node).paddingLeft);
      return {
        scrollInset: outer.right - scroll.right,
        left: prompt.left - outer.left,
        right: outer.right - prompt.right,
        bottom: outer.bottom - prompt.bottom,
        headingOffset: start(heading) - prompt.left,
        timelineOffset: start(timeline) - prompt.left,
      };
    });
    expect(spacing.scrollInset).toBeGreaterThanOrEqual(6);
    expect(Math.min(spacing.left, spacing.right, spacing.bottom)).toBeGreaterThanOrEqual(14);
    expect(Math.abs(spacing.headingOffset)).toBeLessThanOrEqual(1);
    expect(Math.abs(spacing.timelineOffset)).toBeLessThanOrEqual(1);
    const scroll = execution.locator('.timeline-scroll');
    await expect(execution.getByText('执行日志验收第 29 条', { exact: true })).toBeInViewport();
    await scroll.evaluate((element) => element.scrollTo(0, 0));
    await expect(execution.getByText('请开发一个实时会话监控应用。', { exact: true })).toBeInViewport();
    await execution.getByRole('button', { name: '回到最新', exact: true }).click();
    await captureMainNodeList(page, info, `execution-detail-${width}`);
    const stop = execution.getByRole('button', { name: '停止当前执行', exact: true });
    await stop.click();
    await expect.poll(() => node.control.interruptions).toBe(1);
    await editor.fill('从执行详情发送隔离验收消息');
    await execution.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(execution.getByText('测试回复：从执行详情发送隔离验收消息')).toBeVisible();
    expect(local.control.sends).toBe(0);
    await execution.getByRole('button', { name: '关闭执行会话详情', exact: true }).click();
    await expect(entry).toBeFocused();

    await page.goto('/main-code');
    await desk.openMainSession();
    const draft = page.getByRole('region', { name: '新建主会话', exact: true });
    const permission = draft.getByRole('combobox', { name: '新会话权限' });
    const firstMessage = draft.getByRole('textbox', { name: '发送给 Codex 的消息' });
    const send = draft.getByRole('button', { name: '创建并发送' });
    await expect(permission).toBeInViewport({ ratio: 1 });
    await expect(draft.getByText('当前分支', { exact: true })).toBeVisible();
    const margins = await draft.evaluate((element) => {
      const body = element.querySelector('.timeline-column')!.getBoundingClientRect();
      const form = element.querySelector('.new-session-composer')!.getBoundingClientRect();
      const prompt = element.querySelector('.prompt-form')!.getBoundingClientRect();
      return [form.top - body.top, body.bottom - form.bottom, prompt.left - body.left, body.right - prompt.right];
    });
    expect(Math.abs(margins[0] - margins[1])).toBeLessThanOrEqual(2);
    expect(margins[0]).toBeGreaterThan(16);
    expect(Math.abs(margins[2] - margins[3])).toBeLessThanOrEqual(2);
    await expect(send).toBeInViewport({ ratio: 1 });
    await captureMainNodeList(page, info, `new-main-session-${width}`);

    await firstMessage.fill('居中表单短视口验收');
    if (mobile) {
      await page.evaluate(() => {
        const viewport = window.visualViewport!;
        Object.defineProperty(viewport, 'height', { configurable: true, value: 250 });
        viewport.dispatchEvent(new Event('resize'));
      });
    } else {
      await page.setViewportSize({ width, height: 360 });
    }
    const body = draft.locator('.timeline-column');
    await expect.poll(() => body.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
    await body.evaluate((element) => element.scrollTo(0, 0));
    await expect(permission).toBeInViewport({ ratio: 1 });
    await send.scrollIntoViewIfNeeded();
    await expect(send).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    if (mobile) await send.tap();
    else await send.click();
    await expect.poll(() => local.control.creates).toBe(1);
  });
}

export function checkMainNodeOverview(width: number, height: number) {
  test(`Main Node overview actions and retained sessions at ${width}px`, async ({
    page, signedIn: _signedIn, local,
  }, info) => {
    test.setTimeout(65000);
    const mobile = width <= 760;
    const other = '检查旧版本会话解析';
    const historyTitle = '同项目初始已完成的历史会话';
    const project = path.join(local.data.root, 'project');
    const historyFile = path.join(local.data.home, 'sessions', 'overview-history.jsonl');
    await writeFile(historyFile, JSON.stringify({
      type: 'session_meta', payload: { id: ids.outside, cwd: project },
    }) + '\n');
    local.data.state.prepare('UPDATE threads SET title=?,rollout_path=? WHERE id=?')
      .run(historyTitle, historyFile, ids.outside);
    const now = Math.floor(Date.now() / 1000);
    const addTurn = local.data.hist.prepare('INSERT INTO thread_turns VALUES(?, ?, 2, ?, ?, ?)');
    addTurn.run(ids.legacy, 'legacy-running', 'inProgress', now, null);
    addTurn.run(ids.outside, 'already-completed', 'completed', now, now);
    const finish = local.data.hist.prepare('UPDATE thread_turns SET status=?,completed_at=? WHERE thread_id=?');
    await page.setViewportSize({ width, height });
    const reads = observeMainNodeExecutionReads(page);
    await page.goto('/main-code');
    await new MainNodeShortcutsPage(page).setMainProject(local.id);
    const list = page.getByRole('region', { name: '主会话列表', exact: true });
    await list.getByRole('button', { name: '全览', exact: true }).click();
    const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
    await overview.getByRole('button', { name: '分屏', exact: true }).click();
    const header = overview.locator('.running-overview-header');
    const scope = header.getByRole('group', { name: 'Main Node 工作空间和项目' });
    const count = header.locator('.running-overview-scope');
    const globalMenu = header.getByRole('button', { name: '任务台操作', exact: true });
    const exit = header.getByRole('button', { name: '退出全览', exact: true });
    const create = header.getByRole('button', { name: '新建会话', exact: true });
    const nav = overview.getByRole('navigation', { name: '全览会话' });
    const option = (title: string) => nav.getByRole('button').filter({ hasText: title });
    const pane = (title: string) => overview.getByRole('region', { name: `本机工作空间 · ${title}`, exact: true });
    const first = pane(localTitle);
    const second = pane(other);
    const select = async (title: string) => {
      if (mobile) await option(title).tap();
      await expect(pane(title).getByRole('region', { name: '会话时间线' })).toBeVisible();
    };
    const openAction = async (name: string) => {
      if (mobile) await globalMenu.tap();
      const button = header.getByRole('button', { name, exact: true });
      await expect(button).toBeInViewport({ ratio: 1 });
      if (mobile) await button.tap();
      else await button.click();
    };
    await expect(count).toHaveText('2 个运行中');
    await expect(scope).toContainText('本机工作空间 / work');
    await expect(scope.getByText('在线', { exact: true })).toBeVisible();
    await expect(pane(historyTitle)).toHaveCount(0);
    await expect(exit).toBeInViewport({ ratio: 1 });
    await expect(create).toBeInViewport({ ratio: 1 });
    await select(localTitle);
    if (!mobile) {
      await expect(header.getByRole('button', { name: '切换到主会话' })).toBeVisible();
      const move = first.getByRole('button', { name: `调整 ${localTitle} 的顺序` });
      await move.press('ArrowRight');
      await expect(overview.locator('.running-overview-pane').getByRole('heading')).toHaveText([other, localTitle]);
    }
    expect(reads).toHaveLength(0);
    await captureMainNodeList(page, info, `main-node-overview-${width}`);
    const sidebar = header.getByRole('button', { name: '主会话列表', exact: true });
    await sidebar.click();
    const sidebarDialog = header.getByRole('dialog', { name: '主会话列表', exact: true });
    await expect(sidebarDialog.getByRole('textbox', { name: '搜索主会话' })).toBeVisible();
    await sidebarDialog.getByRole('button', { name: '关闭主会话列表' }).click();

    await openAction('工作空间');
    const workspaces = overview.getByRole('dialog', { name: '管理工作空间', exact: true });
    await expect(workspaces.getByText('本机工作空间', { exact: true }).first()).toBeVisible();
    await workspaces.getByRole('button', { name: '关闭工作空间管理' }).click();
    await expect(workspaces).toBeHidden();
    await openAction('用量统计');
    const usage = overview.getByRole('dialog', { name: '用量统计', exact: true });
    await expect(usage.getByLabel('统计工作空间')).toHaveValue(local.id);
    await usage.getByRole('button', { name: '关闭用量统计' }).click();
    await expect(usage).toBeHidden();
    await openAction('系统设置');
    const settings = page.getByRole('dialog', { name: '设置与访问管理', exact: true });
    await expect(settings.getByRole('tab', { name: 'Main Node', exact: true })).toBeVisible();
    await settings.getByRole('button', { name: '完成', exact: true }).click();
    await expect(overview).toBeVisible();
    await openAction('继续历史会话');
    const history = overview.getByRole('dialog', { name: '继续历史会话', exact: true });
    await history.getByRole('textbox', { name: '搜索历史会话' }).fill(historyTitle);
    await history.getByRole('button', { name: `继续会话 ${historyTitle}（本机工作空间）`, exact: true }).click();
    const historyPane = pane(historyTitle);
    await expect(historyPane.getByRole('button', { name: '移出全览', exact: true })).toBeVisible();
    await historyPane.getByRole('button', { name: '移出全览', exact: true }).click();
    await expect(historyPane).toHaveCount(0);

    await select(localTitle);
    finish.run('completed', now, ids.modern);
    await expect(count).toHaveText('1 个运行中');
    await expect(first.locator('.detail-heading-meta').getByText('已完成', { exact: true })).toBeVisible();
    await expect(first.getByText('请开发一个实时会话监控应用。', { exact: true })).toBeVisible();
    if (mobile) await expect(option(localTitle)).toHaveAttribute('aria-current', 'true');
    await expect(first.getByRole('button', { name: '移出全览', exact: true })).toBeInViewport({ ratio: 1 });
    await first.getByRole('button', { name: '移出全览', exact: true }).click();
    await expect(first).toHaveCount(0);
    await expect(second.getByText('旧版会话读取成功。', { exact: true })).toBeVisible();
    finish.run(width === 320 ? 'interrupted' : 'failed', now, ids.legacy);
    await expect(count).toHaveText('0 个运行中');
    const terminalStatus = width === 320 ? '已中断' : '执行失败';
    await expect(second.locator('.detail-heading-meta').getByText(terminalStatus, { exact: true })).toBeVisible();
    await expect(second.getByText('旧版会话读取成功。', { exact: true })).toBeVisible();
    await expect(first).toHaveCount(0);
    await captureMainNodeList(page, info, `retained-main-session-${width}`);
    await second.getByRole('button', { name: '移出全览', exact: true }).click();
    await expect(overview.getByText('暂无运行中的主会话。', { exact: true })).toBeVisible();
    expect(local.control.interruptions).toBe(0);
    expect(local.control.sends).toBe(0);
    await exit.click();
    await expect(overview).toBeHidden();
    await expect(list.getByRole('link', { name: localTitle, exact: true })).toBeVisible();
    await list.getByRole('button', { name: '全览', exact: true }).click();
    await overview.getByRole('button', { name: '分屏', exact: true }).click();
    await expect(overview.locator('.running-overview-pane')).toHaveCount(0);
    await create.click();
    const draft = page.getByRole('dialog', { name: '新建主会话', exact: true });
    await expect(draft).toBeVisible();
    await draft.getByRole('button', { name: '关闭新建主会话' }).click();
    await expect(create).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}
