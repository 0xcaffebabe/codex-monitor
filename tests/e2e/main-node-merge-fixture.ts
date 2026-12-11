import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page, TestInfo, TestType } from '@playwright/test';
import { mainNodeOverviewTurnKey, type MainNodeExecutionCounts, type MainNodeExecutions, type MainNodeOverviewBase,
  type MainNodeOverviewWorkspace, type MainNodeSettings } from '../../src/control-types.js';
import { appendExecutions, executionEvent, originTurn } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { overviewUI } from './main-node-linked-overview-fixture.js';
import { expect, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

const titles = {
  source: '来源主会话 · 验证交付约束与已有进度',
  receiver: '当前主会话 · 接收子任务继续交付',
  runner: '原子会话 · 正在验证并需要确认',
};
type Fixtures = typeof test extends TestType<infer T, infer _W> ? T : never;

async function screenshot(page: Page, info: TestInfo, name: string, width: number) {
  const dialog = page.locator('dialog.main-node-merge-dialog');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
  const file = info.outputPath(name + '-' + width + '.png');
  await page.screenshot({ path: file, animations: 'disabled' });
  await info.attach(name + '-' + width, { path: file, contentType: 'image/png' });
}

export async function runMainNodeMerge(
  { local, monitor, page }: Pick<Fixtures, 'local' | 'monitor' | 'page'>,
  info: TestInfo, entry: '/main-code' | '/main-node', width: number, testFailure = false,
) {
  const runner = await monitor.addWorkspace('执行工作空间', titles.runner);
  const project = path.join(local.data.root, 'project');
  const now = Date.now();
  const seconds = Math.floor(now / 1000);
  local.data.state.prepare('UPDATE threads SET cwd=? WHERE id=?').run(project + '-other', ids.outside);
  local.data.state.prepare('UPDATE threads SET title=? WHERE id=?').run(titles.source, ids.modern);
  local.data.state.prepare("UPDATE threads SET title=?, history_mode='paginated' WHERE id=?").run(titles.receiver, ids.legacy);
  const activeTurn = randomUUID();
  local.data.hist.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,?)')
    .run(ids.legacy, activeTurn, 1, 'inProgress', seconds, null);
  const mergeRequest = randomUUID();
  appendExecutions(local.data.home, ids.modern, executionEvent(runner.id, { requestId: mergeRequest }));
  appendExecutions(local.data.home, ids.legacy,
    executionEvent(local.id, { source: ids.legacy, target: ids.modern, tool: 'append' }),
    executionEvent(runner.id, { source: ids.legacy, target: ids.modern, tool: 'append' }),
  );
  const approvals = runner.control.approvals;
  const answered = approvals.request('mcpServer/elicitation/request', {
    threadId: ids.modern, turnId: 'turn-1', itemId: 'merge-approval', mode: 'form',
    serverName: 'codex-monitor', message: '测试接手后在原地址答复',
    requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'codex_monitor_create_session' },
  }, new AbortController().signal);
  await page.goto(entry);
  const saving = page.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/main-node');
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  const { target } = (await (await saving).json()) as MainNodeSettings;
  const { turnWaits, mainNodeTasks } = monitor.service.notifications;
  const request = { workspaceId: runner.id, requestId: mergeRequest };
  mainNodeTasks!.begin({ workspaceId: local.id, sessionId: ids.modern, turnId: originTurn }, request);
  monitor.service.auth.db.prepare('INSERT INTO turn_wait_requests(workspace_id,request_id,session_id) VALUES(?,?,?)')
    .run(runner.id, mergeRequest, ids.modern);
  turnWaits!.recordDelivery(runner.id, { ...request, state: 'succeeded', sessionId: ids.modern, turnId: 'turn-1' });

  const mainUrl = (session: string) => entry + '?' + new URLSearchParams({
    workspace: local.id, project: target!.projectId, session,
  });
  await page.goto(mainUrl(ids.legacy));
  const detail = page.getByRole('region', { name: '会话详情', exact: true });
  await expect(detail.getByRole('heading', { name: titles.receiver })).toBeVisible();
  const more = detail.getByRole('button', { name: '更多会话操作' });
  await more.click();
  await page.getByRole('button', { name: '接手主会话', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '接手主会话' });
  const search = dialog.getByRole('textbox', { name: '搜索可接手的主会话' });
  await search.fill('验证交付约束');
  const choose = dialog.getByRole('button', { name: '接手主会话 ' + titles.source, exact: true });
  await expect(choose).toBeEnabled();
  await expect(dialog.getByRole('list', { name: '可接手的主会话' }).getByRole('listitem')).toHaveCount(1);
  await screenshot(page, info, '选择来源', width);
  await choose.click();
  await expect(dialog.getByRole('heading', { name: '确认接手' })).toBeFocused();
  await expect(dialog).toContainText(titles.source);
  await expect(dialog).toContainText(titles.receiver);
  await screenshot(page, info, '确认方向', width);
  let simulateFailure = testFailure;
  const processing = dialog.getByText('正在准备交接记录…', { exact: true });
  await page.route('**/merges', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await expect(processing).toBeVisible();
    if (simulateFailure) {
      simulateFailure = false;
      return route.fulfill({ status: 503, json: { error: '暂时无法导出来源会话，请重试。' } });
    }
    await screenshot(page, info, '正在处理', width);
    return route.continue();
  });
  await dialog.getByRole('button', { name: '确认接手', exact: true }).click();
  if (testFailure) {
    await expect(dialog.getByRole('alert')).toHaveText('暂时无法导出来源会话，请重试。');
    await screenshot(page, info, '失败回退', width);
    await dialog.getByRole('button', { name: '重试接手', exact: true }).click();
  }
  await expect(dialog.getByText('接手成功。交接消息已排队，当前轮次结束后发送。')).toBeVisible();
  await screenshot(page, info, '接手成功', width);
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(detail.getByRole('heading', { name: titles.receiver })).toBeVisible();
  // Both the original Main Node session and its child were running at cutover.
  assertRunning(local, ids.modern);
  assertRunning(runner, ids.modern);
  if (width < 1000) await page.getByRole('button', { name: /^子会话/ }).click();
  const records = width < 1000 ? page.getByRole('dialog', { name: '执行记录' }) : page.getByRole('complementary', { name: '执行记录' });
  await expect(records.getByRole('button', { name: titles.runner })).toHaveCount(1);
  await expect(records.getByRole('button', { name: titles.source })).toHaveCount(0);
  await expect(records).toContainText('待审批');
  const adminToken = await page.evaluate(() =>
    localStorage.getItem('codex-monitor.auth.v1') ?? sessionStorage.getItem('codex-monitor.auth.v1'));
  const headers = { Authorization: 'Bearer ' + adminToken };
  const api = '/api/main-node/' + target!.revision;
  const [countsResponse, overviewResponse, historyResponse] = await Promise.all([
    page.request.get(api + '/execution-counts?includeActivity=1&ids=' + [ids.modern, ids.legacy].join(','), { headers }),
    page.request.get(api + '/overview', { headers }),
    page.request.get(api + '/sessions/' + ids.modern + '/executions?includeDispatches=1', { headers }),
  ]);
  const counts = await countsResponse.json() as MainNodeExecutionCounts;
  expect(counts.state).toBe('available');
  if (counts.state === 'available') {
    expect(counts.counts[ids.modern]).toMatchObject({ count: 0, managingSessionId: ids.legacy });
    expect(counts.counts[ids.legacy]).toMatchObject({ count: 1, limited: false });
    expect(counts.activities?.[ids.legacy]?.running).toBe(true);
  }
  const overview = await overviewResponse.json() as MainNodeOverviewBase;
  const source = overview.groups.find(({ parent }) => parent.id === ids.modern)!;
  const receiver = overview.groups.find(({ parent }) => parent.id === ids.legacy)!;
  expect(source.parent.managingSessionId).toBe(ids.legacy);
  expect(source.links).toEqual([]);
  expect(receiver.links).toMatchObject([
    { workspaceId: runner.id, sessionId: ids.modern, binding: { turnId: 'turn-1', managing: true } },
  ]);
  const workspaceResponse = await page.request.get(api + '/overview/workspaces/' + runner.id + '?snapshot=' + overview.snapshot, { headers });
  expect(workspaceResponse.ok()).toBe(true);
  const workspace = await workspaceResponse.json() as MainNodeOverviewWorkspace;
  expect(workspace.blockers[mainNodeOverviewTurnKey(ids.modern, 'turn-1')]).toMatchObject({ kind: 'approval' });
  const history = await historyResponse.json() as MainNodeExecutions;
  expect(history).toMatchObject({
    state: 'available', records: [{
      workspaceId: runner.id, sessionId: ids.modern, binding: { turnId: 'turn-1', managing: false },
      dispatches: [{ requestId: mergeRequest, turnId: 'turn-1' }],
    }],
  });
  await records.getByText('投递和轮次', { exact: true }).click();
  await expect(records.getByText('来源主会话 ' + ids.modern)).toBeVisible();
  await expect(records.getByText('来源轮次 ' + originTurn)).toBeVisible();
  await records.getByRole('button', { name: titles.runner }).click();
  const childDialog = page.getByRole('dialog', { name: '执行会话详情' });
  await childDialog.getByRole('button', { name: '允许本次', exact: true }).click();
  await expect(answered).resolves.toMatchObject({ action: 'accept' });
  await childDialog.getByRole('button', { name: '关闭执行会话详情', exact: true }).click();
  if (width < 1000) await records.getByRole('button', { name: '关闭执行记录', exact: true }).click();

  await page.goto(mainUrl(ids.modern) + '&overview=1');
  const linked = overviewUI(page);
  const actions = width <= 760 ? linked.dialog.getByRole('navigation', { name: '任务导航' }) : linked.detail;
  await actions.getByRole('button', { name: '子会话', exact: true }).click();
  await linked.dialog.getByRole('dialog', { name: '执行记录', exact: true })
    .getByRole('button', { name: titles.runner, exact: true }).click();
  await expect(linked.detail.getByText('子会话已交接，此处的记录为只读。', { exact: true })).toBeVisible();
  await expect(linked.detail.getByLabel('向会话发送消息', { exact: true })).toHaveCount(0);
  await linked.detail.getByRole('button', { name: '打开负责会话', exact: true }).click();
  await expect(linked.detail.getByRole('heading', { name: titles.receiver })).toBeVisible();

  await page.goto(mainUrl(ids.modern));
  await expect(detail.getByText('请开发一个实时会话监控应用。')).toBeVisible();
  await detail.getByRole('link', { name: '已交接 · 打开负责会话' }).click();
  await expect(detail.getByRole('heading', { name: titles.receiver })).toBeVisible();
  local.data.hist.prepare("UPDATE thread_turns SET status='completed',completed_at=? WHERE thread_id=? AND turn_id=?")
    .run(seconds, ids.legacy, activeTurn);
  await expect.poll(() => local.control.sends).toBe(1);
  const item = local.data.hist.prepare("SELECT item_json FROM thread_items WHERE thread_id=? AND item_json LIKE '%已接手来源主会话%' ORDER BY rollout_ordinal LIMIT 1")
    .get(ids.legacy);
  const prompt = JSON.parse(String(item?.item_json)).content[0].text as string;
  expect(prompt).toContain(ids.modern);
  const attachmentPath = prompt.split('\n').find((line) => line.startsWith('- ') && line.endsWith('.md'))!.slice(2);
  expect(await readFile(attachmentPath, 'utf8')).toContain('请开发一个实时会话监控应用。');
}

function assertRunning(workspace: Fixtures['local'], id: string) {
  expect(workspace.data.hist.prepare('SELECT status FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1').get(id)?.status)
    .toBe('inProgress');
}
