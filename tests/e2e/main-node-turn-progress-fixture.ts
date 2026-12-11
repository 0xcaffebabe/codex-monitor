import { randomUUID } from 'node:crypto';
import type { TestInfo, TestType } from '@playwright/test';
import type { MainNodeOverviewBase, MainNodeSettings } from '../../src/control-types.js';
import { appendExecutions, executionEvent, recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { expectOverviewWidth, overviewUI } from './main-node-linked-overview-fixture.js';
import { captureMainNodeList } from './main-node-sessions-fixture.js';
import { expect, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

type Fixtures = typeof test extends TestType<infer T, infer _W> ? T : never;

export async function verifyTurnProgress(
  { page, local, monitor }: Pick<Fixtures, 'page' | 'local' | 'monitor'>,
  info: TestInfo,
  width: 1440 | 320,
) {
  const parentA = 'A · 核对已完成的历史轮次';
  const parentB = 'B · 追踪当前执行轮次';
  const observer = '同轮次的历史引用入口';
  const child = '同一个 mac-mini 执行会话';
  const fallbackTitle = '历史关联的目标';
  const worker = await monitor.addWorkspace('mac-mini 隔离验收节点', child);
  const firstTurn = 'turn-1';
  const secondTurn = randomUUID();
  const thirdTurn = randomUUID();
  const absentTurn = randomUUID();
  const now = Date.now();
  const firstEnd = Math.floor((now - 6 * 60000) / 1000) * 1000;
  const start2 = Math.floor((now - 30000) / 1000);
  const firstText = 'T1 最终进展 · 历史轮次校验已完成。';
  const secondText = 'T2 最新进展 · 正在处理新的资料。';
  const secondProgressAt = start2 * 1000 + 1000;
  const nextText = 'T2 最终进展 · 本次核对完成。';
  const thirdText = 'T3 最新进展 · 新一轮的记录已同步。';
  const firstThought = 'T1 已展示的思考摘要。';
  const secondThought = 'T2 已展示的思考摘要。';
  const title = local.data.state.prepare('UPDATE threads SET title=?, history_mode=? WHERE id=?');
  title.run(parentA, 'paginated', ids.modern);
  title.run(parentB, 'paginated', ids.legacy);
  title.run(observer, 'paginated', ids.archived);
  const { hist } = worker.data;
  hist.prepare("UPDATE thread_turns SET status='completed',completed_at=? WHERE thread_id=? AND turn_id=?")
    .run(firstEnd / 1000, ids.modern, firstTurn);
  const localFinish = local.data.hist.prepare("UPDATE thread_turns SET status='completed',completed_at=? WHERE thread_id=?");
  localFinish.run(firstEnd / 1000, ids.modern);
  local.data.hist.prepare('INSERT INTO thread_turns VALUES(?,?,1,?,?,?)')
    .run(ids.legacy, absentTurn, 'completed', start2, start2);
  const insert = hist.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?,?)');
  const modernItem = (turn: string, id: string, ordinal: number, at: number, data: Record<string, unknown>) =>
    insert.run(ids.modern, turn, id, ordinal, at, JSON.stringify({ id, ...data }), at, at);
  hist.prepare('DELETE FROM thread_items WHERE thread_id=?').run(ids.modern);
  modernItem(firstTurn, 'question-t1', 1, firstEnd - 30000, { type: 'userMessage', content: '请执行 T1。' });
  modernItem(firstTurn, 'earlier-t1', 2, firstEnd - 20000, { type: 'commandExecution', status: 'completed', command: 'older tool only' });
  modernItem(firstTurn, 'update-t1', 3, firstEnd - 17000, { type: 'agentMessage', phase: 'commentary', text: 'T1 较早进展。' });
  modernItem(firstTurn, 'thought-t1', 4, firstEnd - 14000, { type: 'reasoning', summary: [firstThought] });
  modernItem(firstTurn, 'tool-t1', 5, firstEnd - 10000, {
    type: 'commandExecution', status: 'completed', command: 'T1_PRIVATE_TOOL_ARGUMENT', exitCode: 1,
  });
  modernItem(firstTurn, 'final-t1', 6, firstEnd - 1000, { type: 'agentMessage', phase: 'final_answer', text: firstText });
  hist.prepare('INSERT INTO thread_turns VALUES(?,?,2,?,?,NULL)').run(ids.modern, secondTurn, 'inProgress', start2);
  modernItem(secondTurn, 'question-t2', 7, start2 * 1000, { type: 'userMessage', content: '请执行 T2。' });
  modernItem(secondTurn, 'update-t2', 8, secondProgressAt, { type: 'agentMessage', phase: 'commentary', text: secondText });
  modernItem(secondTurn, 'thought-t2', 9, start2 * 1000 + 2000, { type: 'reasoning', summary: [secondThought] });
  modernItem(secondTurn, 'no-visible-thought', 10, start2 * 1000 + 2100, { type: 'reasoning', summary: [], encrypted_content: 'PRIVATE' });
  const updateWorkerTime = worker.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?');
  const secondUpdatedAt = start2 * 1000 + 2100;
  updateWorkerTime.run(secondUpdatedAt, ids.modern);
  hist.exec('ALTER TABLE thread_realtime_items ADD COLUMN turn_id TEXT');
  hist.exec('ALTER TABLE thread_realtime_items ADD COLUMN updated_at_ms INTEGER');
  await worker.stop();
  await worker.start();

  const sourceA = { workspaceId: local.id, sessionId: ids.modern, turnId: firstTurn };
  const sourceB = { workspaceId: local.id, sessionId: ids.legacy, turnId: absentTurn };
  const target1 = { workspaceId: worker.id, sessionId: ids.modern, turnId: firstTurn };
  const target2 = { ...target1, turnId: secondTurn };
  recordFixtureDispatch(monitor.service, sourceA, target1);
  recordFixtureDispatch(monitor.service, sourceB, target2);
  recordFixtureDispatch(monitor.service, sourceB, target2);
  recordFixtureDispatch(monitor.service, { ...sourceB, sessionId: ids.archived }, target2);
  monitor.service.notifications.turnWaits!.recordOutcome(worker.id, {
    sessionId: ids.modern, turnId: firstTurn, finishedAt: firstEnd, status: 'completed',
  });
  // The same child ID may also be present on another registered node. This link lacks a turn receipt.
  const fallback = await monitor.addWorkspace('旧版本关联节点', fallbackTitle);
  const fallbackProgress = '旧桌面回执关联到实际会话进展。';
  fallback.data.append(fallbackProgress);
  const fallbackUpdatedAt = firstEnd + 90000;
  fallback.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(fallbackUpdatedAt, ids.modern);
  fallback.data.hist.prepare("UPDATE thread_turns SET status='completed',completed_at=? WHERE thread_id=?")
    .run(start2, ids.modern);
  appendExecutions(local.data.home, ids.modern, executionEvent(fallback.id));

  await page.setViewportSize({ width, height: width === 1440 ? 1000 : 720 });
  await page.goto(width === 1440 ? '/main-code' : '/main-node');
  const saved = page.waitForResponse((response) =>
    response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/main-node',
  );
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  const { target } = await (await saved).json() as MainNodeSettings;
  const revision = target!.revision;
  const reads: string[] = [];
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (/^\/api\/workspaces\/[^/]+\/sessions\/[a-f0-9-]+$/.test(pathname)) reads.push(pathname);
  });
  const overview = overviewUI(page);
  await overview.open();
  const a = overview.row(parentA);
  const b = overview.row(parentB);
  const o = overview.row(observer);
  const groupOf = (title: string) => overview.list.locator('tbody').filter({
    has: page.getByRole('button', { name: title, exact: true }),
  });
  const childOf = (title: string) => groupOf(title).locator('.linked-overview-child').filter({ hasText: child });
  await expect(a.getByText('进行中', { exact: true })).toBeVisible();
  await expect(b.getByText('进行中', { exact: true })).toBeVisible();
  await expect(overview.filters.getByRole('button', { name: '进行中 2', exact: true })).toBeVisible();
  await o.getByRole('button', { name: /^展开/ }).click();
  const aChild = childOf(parentA);
  const bChild = childOf(parentB);
  const oChild = childOf(observer);
  await expect(aChild.getByText('进行中', { exact: true })).toBeVisible();
  await expect(oChild.getByText('进行中', { exact: true })).toBeVisible();
  await expect(o).not.toContainText('1 进行中');
  await overview.childFilters(parentA).getByRole('button', { name: '已结束', exact: true }).click();
  await expect(aChild).toHaveCount(0);
  const fallbackRow = overview.row(fallbackTitle);
  await expect(fallbackRow.getByText('已完成', { exact: true })).toBeVisible();
  await expect(fallbackRow).toContainText(fallbackProgress);
  await overview.childFilters(parentA).getByRole('button', { name: '全部', exact: true }).click();
  await expect(aChild).toContainText(secondText);
  await expect(aChild).not.toContainText(firstText);
  const latestTool = aChild.locator('.linked-overview-meta').getByRole('button', { name: /^执行过程/ });
  const activeTool = bChild.locator('.linked-overview-meta').getByRole('button', { name: /^执行过程/ });
  await expect(latestTool.locator('time')).toHaveAttribute('datetime', new Date(firstEnd - 10000).toISOString());
  await expect(aChild.locator('.linked-overview-progress time')).toHaveAttribute('datetime', new Date(secondProgressAt).toISOString());
  await expect(aChild.locator('.linked-overview-title-row time')).toHaveAttribute('datetime', new Date(secondUpdatedAt).toISOString());
  await expect(fallbackRow.locator('.linked-overview-title-row time')).toHaveAttribute('datetime', new Date(fallbackUpdatedAt).toISOString());
  await expect(groupOf(parentA).locator('.linked-overview-child .linked-overview-title')).toHaveText([child, fallbackTitle]);
  expect(reads).toEqual([]);
  const back = overview.detail.getByRole('button', { name: width === 320 ? '返回任务全览' : '关闭会话详情' });
  await latestTool.click();
  await expect(overview.detail.locator('.activity-group[open]').filter({ has: page.locator('[id$="tool-t1"]') })).toBeVisible();
  await back.click();

  const tool = { id: 'tool-t2', type: 'commandExecution', status: 'failed', command: 'T2_PRIVATE_TOOL_ARGUMENT', exitCode: 1 };
  const extraTool = { ...tool, id: 'extra-tool-t2', status: 'completed', exitCode: 0 };
  const liveTool = hist.prepare('INSERT INTO thread_realtime_items VALUES(?,?,?,?,?,?,?)');
  const lastToolAt = start2 * 1000 + 4500;
  const toolUpdatedAt = lastToolAt + 2000;
  const sessionUpdatedAt = toolUpdatedAt + 3000;
  liveTool.run(ids.modern, tool.id, 11, lastToolAt - 1000, JSON.stringify(tool), secondTurn, lastToolAt);
  liveTool.run(ids.modern, extraTool.id, 12, lastToolAt, JSON.stringify(extraTool), secondTurn, toolUpdatedAt);
  modernItem(secondTurn, 'extra-reasoning-t2', 13, lastToolAt + 1000, { type: 'reasoning', summary: ['工具调用后的思考摘要。'] });
  updateWorkerTime.run(sessionUpdatedAt, ids.modern);
  const decision = worker.control.approvals.request('mcpServer/elicitation/request', {
    threadId: ids.modern, turnId: secondTurn, itemId: 't2-approval', mode: 'form',
    serverName: 'codex-monitor', message: 'T2 需要确认新的操作',
    requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'codex_monitor_create_session' },
  }, new AbortController().signal);
  await expect(bChild.getByText('待审批', { exact: true })).toBeVisible();
  await expect(bChild.getByText('进行中', { exact: true })).toBeVisible();
  for (const button of [latestTool, activeTool]) {
    await expect(button).toHaveAccessibleName(/^执行过程，最后一次工具调用 /u);
    await expect(button.locator('time')).toHaveAttribute('datetime', new Date(lastToolAt).toISOString());
  }
  await expect(aChild.locator('.linked-overview-title-row time')).toHaveAttribute('datetime', new Date(sessionUpdatedAt).toISOString());
  await expect(a).not.toContainText('待处理');
  await expect(aChild).toContainText(secondText);
  await expect(bChild).toContainText(secondText);
  await expect(oChild.getByText('待审批', { exact: true })).toHaveCount(0);
  await expect(b).toContainText('1 待处理');
  await expect(overview.list).not.toContainText('PRIVATE_TOOL_ARGUMENT');
  await expectOverviewWidth(page, width);
  await captureMainNodeList(page, info, `main-node-isolated-turns-${width}`);

  await latestTool.click();
  const opened = overview.detail.locator('.activity-group[open]').filter({ has: page.locator('[id$="thought-t2"]') });
  await expect(opened).toBeVisible();
  await expect(opened.locator('.activity-time time').last()).toHaveAttribute('datetime', new Date(toolUpdatedAt).toISOString());
  await expect(opened.locator('.activity-failed')).toHaveText('1 项失败');
  await opened.locator('[id$="-thought-t2"] > summary').click();
  await expect(opened.getByText(secondThought)).toBeVisible();
  const detailMeta = overview.detail.locator('.detail-heading-meta');
  await expect(detailMeta.getByText('进行中', { exact: true })).toBeVisible();
  await expect(overview.detail.getByRole('button', { name: '允许本次' })).toHaveCount(0);
  await back.click();
  await bChild.getByRole('button', { name: child, exact: true }).click();
  await expect(overview.detail.getByText('请执行 T2。')).toBeVisible();
  await expect(detailMeta.getByText('待审批', { exact: true })).toBeVisible();
  await expect(detailMeta.getByText('进行中', { exact: true })).toBeVisible();
  const draft = overview.detail.getByRole('textbox', { name: '发送给 Codex 的消息' });
  const continuedDraft = '保留这条子会话草稿。';
  await draft.fill(continuedDraft);
  await overview.detail.getByRole('button', { name: '允许本次' }).click();
  await expect(decision).resolves.toMatchObject({ action: 'accept' });
  await back.click();
  const filters = overview.list.getByRole('group', { name: '任务筛选' });
  await filters.getByRole('button', { name: /^进行中/ }).click();
  await bChild.getByRole('button', { name: /执行过程/ }).click();
  await expect(opened).toBeVisible();
  await captureMainNodeList(page, info, `main-node-open-turn-process-${width}`);

  const end2 = Math.floor(Date.now() / 1000);
  // SQLite still has T2 as running while the latest turn makes the thread completed.
  hist.prepare('INSERT INTO thread_turns VALUES(?,?,3,?,?,?)')
    .run(ids.modern, thirdTurn, 'completed', end2 + 1, end2 + 3);
  const thirdUpdatedAt = (end2 + 3) * 1000;
  modernItem(thirdTurn, 'question-t3', 15, (end2 + 1) * 1000, { type: 'userMessage', content: '请执行 T3。' });
  modernItem(thirdTurn, 'progress-t3', 16, (end2 + 2) * 1000, { type: 'agentMessage', phase: 'commentary', text: thirdText });
  modernItem(thirdTurn, 'tool-t3', 17, thirdUpdatedAt, { ...extraTool, id: 'tool-t3' });
  updateWorkerTime.run(thirdUpdatedAt, ids.modern);
  await expect(detailMeta.getByText('已完成', { exact: true })).toBeVisible();
  if (width === 1440) await expect(b).toHaveCount(0);
  await back.click();
  await expect(filters.getByRole('button', { name: '进行中 0', exact: true })).toBeVisible();
  await filters.getByRole('button', { name: /^全部/ }).click();
  await expect(overview.childFilters(parentB)).toContainText('没有进行中的子会话。');
  await overview.childFilters(parentB).getByRole('button', { name: '已结束', exact: true }).click();
  await expect(bChild.getByText('已完成', { exact: true })).toBeVisible();
  await expect(bChild).toContainText(thirdText);
  await expect(bChild.locator('.linked-overview-title-row time')).toHaveAttribute('datetime', new Date(thirdUpdatedAt).toISOString());
  await expect(activeTool.locator('time')).toHaveAttribute('datetime', new Date(thirdUpdatedAt).toISOString());
  await activeTool.click();
  await expect(overview.detail.locator('.activity-group[open]').filter({ has: page.locator('[id$="tool-t3"]') })).toBeVisible();
  await back.click();

  hist.prepare('DELETE FROM thread_realtime_items WHERE thread_id=?').run(ids.modern);
  modernItem(secondTurn, tool.id, 11, lastToolAt - 1000, tool);
  modernItem(secondTurn, extraTool.id, 12, lastToolAt, extraTool);
  modernItem(secondTurn, 'final-t2', 14, end2 * 1000, { type: 'agentMessage', phase: 'final_answer', text: nextText });
  hist.prepare("UPDATE thread_turns SET status='completed',completed_at=? WHERE thread_id=? AND turn_id=?")
    .run(end2, ids.modern, secondTurn);
  hist.prepare("UPDATE thread_turns SET status='inProgress',started_at=?,completed_at=NULL WHERE thread_id=? AND turn_id=?")
    .run(end2 + 1, ids.modern, thirdTurn);
  monitor.service.notifications.turnWaits!.recordOutcome(worker.id, {
    sessionId: ids.modern, turnId: secondTurn, finishedAt: end2 * 1000, status: 'completed',
  });
  await expect(filters.getByRole('button', { name: '进行中 2', exact: true })).toBeVisible();
  await overview.childFilters(parentB).getByRole('button', { name: '进行中', exact: true }).click();
  await expect(bChild).toContainText(thirdText);
  await expect(bChild.getByText('进行中', { exact: true })).toBeVisible();
  await expect(aChild).toContainText(thirdText);
  await expect(aChild.locator('.linked-overview-title-row time')).toHaveAttribute('datetime', new Date(thirdUpdatedAt).toISOString());
  await b.getByRole('button', { name: parentB, exact: true }).click();
  const actions = width <= 760 ? overview.dialog.getByRole('navigation', { name: '任务导航' }) : overview.detail;
  await actions.getByRole('button', { name: '子会话', exact: true }).click();
  const records = overview.dialog.getByRole('dialog', { name: '执行记录', exact: true });
  await expect(records.getByText('投递 2 次', { exact: true })).toBeVisible();
  await expect(records.getByText('执行 1 轮', { exact: true })).toBeVisible();
  await expect(records.getByText(nextText, { exact: true })).toBeVisible();
  await records.getByText('投递和轮次', { exact: true }).click();
  const turnLinks = records.getByRole('button', { name: `执行轮次 ${secondTurn}`, exact: true });
  await expect(turnLinks).toHaveCount(2);
  const childPath = `/api/workspaces/${worker.id}/sessions/${ids.modern}`;
  const exactRead = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === childPath && url.searchParams.get('turnId') === secondTurn;
  });
  await turnLinks.first().click();
  await exactRead;
  await expect(overview.detail.getByText('请执行 T2。')).toBeInViewport();
  await expect(detailMeta.getByText('进行中', { exact: true })).toBeVisible();
  await expect(detailMeta.locator('time')).toHaveAttribute('datetime', new Date(end2 * 1000).toISOString());
  await expect(overview.detail.getByText('这是历史执行，详情为只读。', { exact: true })).toBeVisible();
  await expect(draft).toHaveCount(0);
  await expect(overview.detail.getByRole('button', { name: '引用消息', exact: true })).toHaveCount(0);
  const controlRead = page.waitForResponse((response) =>
    new URL(response.url()).pathname === childPath + '/control' && response.ok());
  await overview.detail.getByRole('button', { name: '打开当前会话', exact: true }).click();
  expect(await (await controlRead).json()).toMatchObject({ available: true, running: true, turnId: thirdTurn });
  await expect(draft).toHaveValue(continuedDraft);
  await expect(overview.detail.getByRole('button', { name: '发送设置', exact: true })).toBeVisible();
  await expect(overview.detail.getByRole('button', { name: '追加消息', exact: true })).toBeEnabled();

  const token = await page.evaluate(() => localStorage.getItem('codex-monitor.auth.v1') ?? sessionStorage.getItem('codex-monitor.auth.v1'));
  const response = await page.request.get(`/api/main-node/${revision}/overview`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.ok()).toBe(true);
  const history = await response.json() as MainNodeOverviewBase;
  expect(history.groups.find(({ parent }) => parent.title === observer)?.links[0].binding)
    .toMatchObject({ turnId: secondTurn, managing: false });
}
