import { randomUUID } from 'node:crypto';
import { appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Locator, Page, TestInfo, TestType } from '@playwright/test';
import { McpCredentials } from '../../server/mcp/credentials.js';
import { projectId } from '../control-fixture.js';
import { appendExecutions, executionEvent, executionLog, originTurn } from '../execution-fixture.js';
import { ids, type fixture } from '../fixture.js';
import type { MainNodeOverviewWorkspace, MainNodeSettings } from '../../src/control-types.js';
import type { TurnDelivery } from '../../server/turn-waits/protocol.js';
import { expect, test } from './monitor.js';
import { captureMainNodeList } from './main-node-sessions-fixture.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

export const titles = {
  parent: 'DSS 人员显示全流程测试与报告视频交付，核对长标题、托管等待、审批和多个目标工作空间',
  approval: '录制验收演示视频并核对审批参数，确认手机窄屏下的长标题布局',
  running: '核对人员显示和 BOM 回导',
  otherProject: '校对报告预览和交付附件',
  archived: '检查归档主会话和历史记录',
  archivedChild: '唯一历史子会话·归档交付附件',
  noChildren: '核对无子会话',
  pendingDelivery: '投递尚未确认的检查',
  failedDelivery: '确认投递失败的检查',
  syncing: '执行关联同步检查',
};
export const approvalReason = '录制验收演示视频的确认请求';
export const exactTurn = 'turn-1';
export const progressText = '已经核对 BOM 回导，并开始验证人员显示。接下来将复查预览报告、导出的交付附件及各节点本轮的验收结果。';
export const longGoalObjective = Array.from({ length: 12 }, (_, index) =>
  `步骤 ${index + 1}：核对报告预览和导出附件，并记录隔离项目中的验收结果。`,
).join('\n');
const otherProject = '报告预览与附件验收';
type Fixtures = typeof test extends TestType<infer T, infer _W> ? T : never;

export async function setupLinkedOverview(
  { page, local, monitor }: Pick<Fixtures, 'page' | 'local' | 'monitor'>,
  route: '/main-code' | '/main-node',
  historyRows = 0,
) {
  const runner = await monitor.addWorkspace('mac-mini 构建节点', titles.running);
  const reviewer = await monitor.addWorkspace('审批节点', titles.approval);
  const unrelated = await monitor.addWorkspace('未关联节点', '整理验收清单');
  runner.data.state.prepare('DELETE FROM threads WHERE id=?').run(ids.outside);
  for (const node of [reviewer, unrelated]) node.data.state.prepare('DELETE FROM threads WHERE id<>?').run(ids.modern);
  unrelated.data.hist.exec("UPDATE thread_turns SET status='completed', completed_at=started_at");
  const now = Date.now();
  const oldest = now - 14 * 86400000;
  const time = Math.floor(now / 1000);
  const project = path.join(local.data.root, 'project');
  const childTime = now - 2 * 60000;
  const update = local.data.state.prepare('UPDATE threads SET title=?, updated_at_ms=? WHERE id=?');
  update.run(titles.parent, now - 60000, ids.modern);
  update.run(titles.noChildren, now - 3 * 60000, ids.legacy);
  update.run(titles.archived, oldest, ids.archived);
  local.data.state.prepare('UPDATE threads SET cwd=? WHERE id=?').run(path.join(project, 'other'), ids.outside);
  local.data.hist.prepare("UPDATE thread_turns SET status='completed', completed_at=? WHERE thread_id=?").run(time, ids.modern);
  local.data.hist.prepare("UPDATE thread_items SET created_at_ms=? WHERE thread_id=? AND item_id='user-1'").run(now, ids.modern);
  runner.data.state.prepare('UPDATE threads SET title=?, updated_at_ms=? WHERE id=?')
    .run(titles.archivedChild, oldest, ids.archived);
  runner.data.state.prepare('UPDATE threads SET title=?, cwd=?, updated_at_ms=? WHERE id=?')
    .run(titles.otherProject, path.join(runner.data.root, otherProject), childTime - 120000, ids.legacy);
  reviewer.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(childTime - 60000, ids.modern);
  runner.data.append(progressText);
  runner.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(childTime, ids.modern);
  runner.data.hist.prepare("UPDATE thread_turns SET status='inProgress', completed_at=NULL WHERE thread_id=?").run(ids.modern);
  const writeParentRollout = (id: string, title: string, messageAt: number) =>
    writeFile(executionLog(local.data.home, id), [
      { type: 'session_meta', payload: { id, cwd: project } },
      {
        type: 'response_item', timestamp: new Date(messageAt).toISOString(),
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: title }] },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n');
  await writeParentRollout(ids.archived, titles.archived, oldest);
  const createParent = async (title: string, updatedAt: number, archived: boolean) => {
    const id = randomUUID();
    await writeParentRollout(id, title, updatedAt);
    local.data.state.prepare(`INSERT INTO threads (id, title, cwd, rollout_path, created_at, updated_at,
      updated_at_ms, archived, tokens_used, source, history_mode) VALUES (?,?,?,?,?,?,?,?,0,'vscode','legacy')`)
      .run(id, title, project, executionLog(local.data.home, id), Math.floor(updatedAt / 1000), time, updatedAt, Number(archived));
    return id;
  };
  const unknown = await createParent(titles.pendingDelivery, now - 180000, false);
  const failed = await createParent(titles.failedDelivery, now - 181000, false);
  const syncing = await createParent(titles.syncing, now - 182000, false);
  await appendFile(executionLog(local.data.home, syncing), '{"type":"event_msg"');
  for (let index = 1; index <= historyRows; index++) {
    await createParent(`历史验收 ${String(index).padStart(3, '0')}`, now - 86400000 - index * 1000, true);
  }
  const archivedRequest = executionEvent(runner.id, { source: ids.archived, target: ids.archived });
  appendExecutions(local.data.home, ids.archived, archivedRequest);
  appendExecutions(local.data.home, ids.modern,
    executionEvent(runner.id, { target: ids.legacy }),
    executionEvent(runner.id, { target: ids.archived }),
  );
  appendExecutions(local.data.home, unknown, executionEvent(reviewer.id, { source: unknown, state: 'unknown' }));

  await page.goto(route);
  const saved = page.waitForResponse((response) =>
    response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/main-node');
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  const { target } = await (await saved).json() as MainNodeSettings;
  const revision = target!.revision;
  const { auth, notifications } = monitor.service;
  const approve = reviewer.control.approvals.request('mcpServer/elicitation/request', {
    threadId: ids.modern, turnId: exactTurn, itemId: 'verify-recording', mode: 'form',
    serverName: 'codex-monitor', message: approvalReason, requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'codex_monitor_create_session' },
  }, new AbortController().signal);
  const origin = { workspaceId: local.id, sessionId: ids.modern, turnId: originTurn };
  const record = (workspaceId: string, withRollout = true) => {
    const requestId = randomUUID();
    const request = { workspaceId, requestId };
    expect(notifications.mainNodeTasks!.begin(origin, request)).toBe(true);
    auth.db.prepare('INSERT INTO turn_wait_requests (workspace_id,request_id) VALUES (?,?)').run(workspaceId, requestId);
    const receipt: TurnDelivery = { requestId, state: 'succeeded', sessionId: ids.modern, turnId: exactTurn };
    expect(notifications.turnWaits!.recordDelivery(workspaceId, receipt)).toBe(true);
    if (withRollout) appendExecutions(local.data.home, ids.modern, executionEvent(workspaceId, { requestId }));
    return request;
  };
  const first = record(runner.id);
  const repeat = record(runner.id);
  record(reviewer.id, false);
  const failedRequest = { workspaceId: unrelated.id, requestId: randomUUID() };
  const failedOrigin = { ...origin, sessionId: failed };
  notifications.mainNodeTasks!.begin(failedOrigin, failedRequest);
  notifications.mainNodeTasks!.reject(failedOrigin, failedRequest);
  const batch = randomUUID();
  const credentials = new McpCredentials(auth.db);
  const { token } = credentials.issue(monitor.credentials.username, '127.0.0.1');
  const credentialId = credentials.authenticate(`Bearer ${token}`)!;
  auth.db.prepare(`INSERT INTO managed_turn_batches (batch_id,workspace_id,session_id,turn_id,project_path,
    revision,credential_id,fingerprint,state) VALUES (?,?,?,?,?,?,?,'fixture','waiting')`)
    .run(batch, local.id, ids.modern, originTurn, project, revision, credentialId);
  const insert = auth.db.prepare('INSERT INTO managed_turn_targets VALUES (?,?,?,?)');
  insert.run(batch, first.workspaceId, first.requestId, 0);

  return { runner, reviewer, approve, first, repeat, failedRequest, failedSessionId: failed, childTime, revision };
}

export function overviewUI(page: Page) {
  const dialog = page.getByRole('dialog', { name: '任务全览', exact: true });
  const list = dialog.getByRole('region', { name: '主子会话列表' });
  const row = (title: string) => list.getByRole('row').filter({
    has: page.getByRole('button', { name: title, exact: true }),
  });
  return {
    dialog, list, row,
    childFilters: (parent: string) => list.getByRole('group', { name: `筛选 ${parent} 的子会话`, exact: true }),
    detail: dialog.getByRole('region', { name: '会话详情' }),
    search: dialog.getByRole('searchbox'),
    filters: dialog.getByRole('group', { name: '任务筛选' }),
    scroll: dialog.locator('.linked-overview-scroll'),
    open: () => page.getByRole('region', { name: '主会话列表', exact: true }).getByRole('button', { name: '全览', exact: true }).click(),
  };
}

export async function verifyOverviewDeliveryRecovery(
  { page, local, monitor }: Pick<Fixtures, 'page' | 'local' | 'monitor'>,
  mobile: boolean,
) {
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1340, height: 820 });
  const { runner, failedRequest, failedSessionId } = await setupLinkedOverview(
    { page, local, monitor }, mobile ? '/main-node' : '/main-code',
  );
  const { mainNodeTasks: tasks, turnWaits: waits } = monitor.service.notifications;
  const track = monitor.service.auth.db.prepare('INSERT INTO turn_wait_requests (workspace_id,request_id) VALUES (?,?)');
  const origin = { workspaceId: local.id, sessionId: failedSessionId, turnId: originTurn };
  const now = Date.now();
  local.data.hist.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?)')
    .run(origin.sessionId, origin.turnId, 1, 'completed', Math.floor(now / 1000) - 30, Math.floor(now / 1000));
  const late = { workspaceId: failedRequest.workspaceId, requestId: randomUUID() };
  expect(tasks!.begin(origin, late)).toBe(true);
  track.run(late.workspaceId, late.requestId);
  appendExecutions(local.data.home, origin.sessionId, executionEvent(late.workspaceId, {
    source: origin.sessionId, requestId: late.requestId, turn: origin.turnId, state: 'unknown',
  }));

  const overview = overviewUI(page);
  await overview.open();
  const parent = overview.row(titles.failedDelivery);
  const expectStatus = async (status: string, label: string, color: string) => {
    await expect(parent.locator('.linked-overview-meta').getByText(label, { exact: true })).toBeVisible();
    await expect(parent).toHaveAttribute('data-row-status', status);
    const expected = await parent.locator('td').first().evaluate((cell, variable) => {
      const sample = document.createElement('span');
      sample.style.backgroundColor = `var(${variable})`;
      cell.append(sample);
      const value = getComputedStyle(sample).backgroundColor;
      sample.remove();
      return value;
    }, color);
    await expect(parent).toHaveCSS('background-color', expected);
  };
  await expectStatus('failed', '投递失败', '--danger-bg');

  const next = { ...origin, turnId: 'recovery-turn' };
  const delivery = { workspaceId: runner.id, requestId: randomUUID() };
  expect(tasks!.begin(next, delivery)).toBe(true);
  track.run(delivery.workspaceId, delivery.requestId);
  expect(waits!.recordDelivery(delivery.workspaceId, { requestId: delivery.requestId, state: 'queued' })).toBe(true);
  await expectStatus('waiting', '1 条消息排队中', '--warning-bg');
  await expect(parent.getByText('投递失败', { exact: true })).toHaveCount(0);
  const receipt = { requestId: delivery.requestId, sessionId: ids.modern };
  expect(waits!.recordDelivery(delivery.workspaceId, { ...receipt, state: 'succeeded' })).toBe(true);
  await expectStatus('running', '进行中', '--success-bg');
  await expect(parent.getByText('投递失败', { exact: true })).toHaveCount(0);
  await expect(parent.getByText('投递待确认', { exact: true })).toHaveCount(0);

  // The earlier request settles after the successful request was registered and delivered.
  expect(waits!.recordDelivery(late.workspaceId, { requestId: late.requestId, state: 'failed' })).toBe(true);
  runner.data.hist.prepare("UPDATE thread_turns SET status='completed', completed_at=? WHERE thread_id=?")
    .run(Math.floor(Date.now() / 1000), ids.modern);
  local.data.hist.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?)')
    .run(next.sessionId, next.turnId, 2, 'completed', Math.floor(now / 1000), Math.floor(Date.now() / 1000));
  await expectStatus('completed', '已完成', '--surface2');
  await expect(parent.getByText('投递失败', { exact: true })).toHaveCount(0);

  await parent.getByRole('button', { name: titles.failedDelivery, exact: true }).click();
  const controls = mobile ? overview.dialog.getByRole('navigation', { name: '任务导航' }) : overview.detail;
  await controls.getByRole('button', { name: '子会话', exact: true }).click();
  const records = overview.dialog.getByRole('dialog', { name: '执行记录', exact: true });
  for (const { requestId } of [failedRequest, late]) {
    await expect(records.getByRole('listitem').filter({ hasText: requestId })).toContainText('投递失败');
  }
  await expect(records.getByText(titles.running, { exact: true })).toBeVisible();
}

function runningSession(data: ReturnType<typeof fixture>, title: string, at: number) {
  const id = randomUUID();
  const project = path.join(data.root, 'project');
  const time = Math.floor(at / 1000);
  appendExecutions(data.home, id,
    { type: 'session_meta', payload: { id, cwd: project } },
    {
      type: 'response_item', timestamp: new Date(at).toISOString(),
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: title }] },
    },
  );
  data.state.prepare(`INSERT INTO threads (id, title, cwd, rollout_path, created_at, updated_at,
    updated_at_ms, archived, tokens_used, source, history_mode) VALUES (?,?,?,?,?,?,?,0,0,'vscode','legacy')`)
    .run(id, title, project, executionLog(data.home, id), time, time, at);
  data.hist.prepare('INSERT INTO thread_turns VALUES (?, ?, 1, ?, ?, NULL)').run(id, exactTurn, 'inProgress', time);
  return { id, title };
}

export async function setupScrollableOverview(
  { page, local, monitor }: Pick<Fixtures, 'page' | 'local' | 'monitor'>,
  route: '/main-code' | '/main-node',
  parentCount: number,
) {
  const added = { id: ids.modern, title: '补充报告验收' };
  const runner = await monitor.addWorkspace('报告验收节点', added.title);
  const now = Date.now();
  const parents = Array.from({ length: parentCount }, (_, index) =>
    runningSession(local.data, `滚动验收 ${String(index + 1).padStart(2, '0')}`, now - index * 1000),
  );
  // The two expanded groups start inside the viewport when the first page is scrolled to the end.
  const changed = parents[Math.min(20, parentCount) - 3];
  const other = parents[Math.min(20, parentCount) - 2];
  const first = runningSession(runner.data, '核对报告附件', now - 20000);
  const second = runningSession(runner.data, '预览导出报告', now - 30000);
  const above = runningSession(runner.data, '刷新最上方子会话', now - 40000);
  runner.data.state.prepare('UPDATE threads SET archived=1 WHERE id IN (?,?)').run(added.id, above.id);
  const activate = (parentId: string, childId: string) => {
    link(parentId, childId);
    runner.data.state.prepare('UPDATE threads SET archived=0 WHERE id=?').run(childId);
  };
  const link = (parentId: string, childId: string) => appendExecutions(local.data.home, parentId,
    executionEvent(runner.id, { source: parentId, target: childId, at: now }));
  link(changed.id, first.id);
  link(changed.id, second.id);
  link(other.id, runningSession(runner.data, '并行核对项目', now - 25000).id);
  local.data.hist.prepare("UPDATE thread_turns SET status='completed', completed_at=? WHERE thread_id=?")
    .run(Math.floor(now / 1000), ids.modern);
  runner.data.append('补充报告的最新进展。');

  await page.goto(route);
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  const overview = overviewUI(page);
  await overview.open();
  await overview.filters.getByRole('button', { name: /^进行中/ }).click();
  await expect(overview.filters.getByRole('button', { name: `进行中 ${parentCount}`, exact: true }))
    .toHaveAttribute('aria-pressed', 'true');
  await expect(overview.row(second.title)).toHaveCount(1);
  await expect(overview.childFilters(other.title)).toBeVisible();
  await expect(overview.list.getByRole('button', { name: '工作空间同步状态' })).toHaveText('节点状态');
  expect((await readOverviewScroll(overview.scroll)).top).toBe(0);

  return {
    overview, parents, changed, first, second, added, above,
    addChild: () => activate(changed.id, added.id),
    addChildAbove: () => activate(parents[0].id, above.id),
    reorder: () => runner.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(Date.now() + 1000, second.id),
    complete: () => runner.data.hist.prepare("UPDATE thread_turns SET status='completed', completed_at=? WHERE thread_id=?")
      .run(Math.floor(Date.now() / 1000), first.id),
    holdAddedReads: () => {
      const summary = holdWorkspace();
      const progress = holdWorkspace();
      const gateway = monitor.service.gateway;
      const original = gateway.requestJson;
      gateway.requestJson = async (...args) => {
        const [workspaceId, , , route, , signal] = args;
        if (workspaceId === runner.id) {
          const params = new URL(route, 'http://localhost').searchParams;
          if (params.get('ids')?.split(',').includes(added.id)) {
            if (params.has('includeSummary')) await summary.wait(signal);
            if (params.has('includeLatestToolCall')) await progress.wait(signal);
          }
        }
        return original.call(gateway, ...args);
      };
      return {
        summary, progress,
        close() {
          gateway.requestJson = original;
          summary.release();
          progress.release();
        },
      };
    },
  };
}

export async function readOverviewScroll(scroll: Locator) {
  return scroll.evaluate((element) => ({
    top: element.scrollTop,
    height: element.scrollHeight,
    viewport: element.clientHeight,
    gap: element.scrollHeight - element.clientHeight - element.scrollTop,
  }));
}

export async function expectOverviewWidth(page: Page, width: number) {
  const widths = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    overflow: Array.from(document.querySelectorAll<HTMLElement>('.linked-overview-dialog, .linked-overview-scroll, .linked-overview-detail'))
      .filter((element) => element.clientWidth && element.scrollWidth > element.clientWidth)
      .map((element) => ({
        className: element.className,
        pixels: element.scrollWidth - element.clientWidth,
      })),
  }));
  expect(widths).toEqual({ documentWidth: width, overflow: [] });
}

export async function expectLinkedLocations(overview: ReturnType<typeof overviewUI>, expanded: boolean) {
  const locations = (title: string) => overview.row(title).locator('.linked-overview-location');
  await expect(locations(titles.parent)).toHaveText([
    '审批节点 · project', 'mac-mini 构建节点 · project', 'mac-mini 构建节点 · ' + otherProject,
  ]);
  await expect(overview.row(titles.noChildren)).toContainText('无子会话');
  await expect(locations(titles.noChildren)).toHaveCount(0);
  if (expanded) {
    await expect(locations(titles.running)).toHaveText('mac-mini 构建节点 · project');
    await expect(locations(titles.otherProject)).toHaveText('mac-mini 构建节点 · ' + otherProject);
    await expect(locations(titles.archivedChild)).toHaveText('mac-mini 构建节点 · project');
  }
}

export async function expectOverviewRowLayout(row: Locator, titleClipped?: boolean) {
  await expect(row.getByRole('cell')).toHaveCount(2);
  const layout = await row.evaluate((element) => {
    const name = element.querySelector('.linked-overview-name')!;
    const titleRow = name.querySelector('.linked-overview-title-row')!;
    const title = titleRow.querySelector('.linked-overview-title')!;
    const titleBounds = title.getBoundingClientRect();
    const activity = titleRow.querySelector('.linked-overview-title-activity')!;
    const activityBounds = activity.getBoundingClientRect();
    const positions = Array.from(name.querySelectorAll('.status, .linked-overview-location'),
      (item) => item.getBoundingClientRect());
    const gap = activityBounds.left - titleBounds.right;
    return {
      metadataCount: positions.length,
      metadataBelowTitle: positions.every((bounds) => bounds.top >= titleBounds.bottom),
      activityFollowsTitle: gap >= 0 && gap <= 12 && activityBounds.top >= titleBounds.top && activityBounds.bottom <= titleBounds.bottom,
      activityFits: activityBounds.right <= titleRow.getBoundingClientRect().right && activity.scrollWidth === activity.clientWidth,
      titleClipped: title.scrollWidth > title.clientWidth,
    };
  });
  expect(layout.metadataCount).toBeGreaterThan(1);
  expect(layout).toMatchObject({ metadataBelowTitle: true, activityFollowsTitle: true, activityFits: true });
  if (titleClipped !== undefined) expect(layout.titleClipped).toBe(titleClipped);
}

export async function verifyOverviewProgress(
  { page, local, monitor }: Pick<Fixtures, 'page' | 'local' | 'monitor'>,
  info: TestInfo,
  width: 1873 | 1340 | 1120 | 390 | 320,
) {
  const sideBySide = width === 1120 || width === 1873;
  const dark = width === 1873 || width === 320;
  const height = width === 1873 ? 869 : width === 390 ? 844 : width === 320 ? 720 : 820;
  await page.setViewportSize({ width, height });
  if (dark) await page.addInitScript(() => localStorage.setItem('codex-monitor.theme', 'dark'));
  const route = width === 1120 || width === 320 ? '/main-node' : '/main-code';
  const { runner } = await setupLinkedOverview({ page, local, monitor }, route);
  local.data.hist.prepare("UPDATE thread_turns SET status='inProgress', completed_at=NULL WHERE thread_id=?").run(ids.modern);
  for (const { data } of [local, runner]) {
    data.hist.prepare("DELETE FROM thread_items WHERE thread_id=? AND json_extract(item_json,'$.type')='agentMessage'").run(ids.modern);
  }
  const overview = overviewUI(page);
  const sessions = [
    { row: overview.row(titles.parent), title: titles.parent, data: local.data, label: '主会话' },
    { row: overview.row(titles.running), title: titles.running, data: runner.data, label: '子会话' },
  ].map((session) => ({
    ...session,
    body: session.row.locator('.linked-overview-progress-text'),
    tool: session.row.locator('.linked-overview-meta').getByRole('button', { name: /^执行过程/ }),
  }));
  await overview.open();
  await expect(page.locator('html')).toHaveAttribute('data-theme', dark ? 'dark' : 'light');
  await expect(overview.childFilters(titles.parent).locator('..')).toHaveAttribute('colspan', '2');
  if (sideBySide) {
    const { row, title } = sessions[width === 1873 ? 1 : 0];
    const button = row.getByRole('button', { name: title, exact: true });
    await button.click();
    await expect(overview.detail.getByRole('heading', { name: title })).toBeVisible();
    await expect(row).toHaveAttribute('data-selected', 'true');
    await expect(row).toHaveCSS('outline-style', 'solid');
    await expect(button).toHaveAttribute('aria-current', 'true');
    await expect(overview.list.getByRole('columnheader')).toHaveCount(width === 1120 ? 0 : 2);
  }
  for (const { body, tool, row, data } of sessions) {
    await expect(body).toHaveText('会话仍在执行');
    await expect(body.locator('time')).toHaveCount(0);
    await expect(row).toHaveAttribute('data-row-status', 'running');
    await expect(row).toHaveCSS('background-color', await row.locator('.status.running').evaluate((badge) =>
      getComputedStyle(badge).backgroundColor));
    await expect(tool).toHaveAccessibleName(/^执行过程，最后一次工具调用 /u);
    await expect(tool).toHaveText(/^\d{2}:\d{2}:\d{2}$/u);
    const recorded = data.hist.prepare("SELECT started_at_ms FROM thread_items WHERE thread_id=? AND item_id='tool-fail'").get(ids.modern)!;
    await expect(tool.locator('time')).toHaveAttribute('datetime', new Date(Number(recorded.started_at_ms)).toISOString());
    await expect(row.locator('.linked-overview-progress button')).toHaveCount(0);
    await expect(row.locator('.linked-overview-title-row time')).toContainText('分钟前');
  }
  await expectOverviewRowLayout(sessions[0].row, true);
  await expectOverviewRowLayout(sessions[1].row, false);

  const measure = () => Promise.all(sessions.map(({ body }) => body.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const row = element.closest('tr')!;
    const tool = row.querySelector('.linked-overview-tool-call')!.getBoundingClientRect();
    const rowBounds = row.getBoundingClientRect();
    const time = element.querySelector('time')?.getBoundingClientRect();
    const style = getComputedStyle(element);
    const lineHeight = parseFloat(style.lineHeight);
    const range = document.createRange();
    range.selectNodeContents(element);
    const lines = new Set(Array.from(range.getClientRects())
      .filter(({ width }) => width > 0)
      .map(({ top, height }) => Math.floor((top + height / 2 - rect.top) / lineHeight)));
    return {
      box: {
        width: rect.width, height: rect.height, lineHeight, rowHeight: rowBounds.height,
        toolTop: tool.top - rowBounds.top,
      },
      lineClamp: style.getPropertyValue('-webkit-line-clamp'),
      timeOnFirstLine: time && time.top >= rect.top && time.bottom <= rect.top + lineHeight,
      visibleLines: [...lines].filter((line) => line >= 0 && line < 3).length,
      clipped: [...lines].some((line) => line >= 3),
    };
  })));

  const fallback = await measure();
  for (const { data, label } of sessions) data.append(`${label}已检查。`);
  for (const { body, data, label, row } of sessions) {
    await expect(body).toContainText(`${label}已检查。`);
    const recorded = data.hist.prepare('SELECT created_at_ms FROM thread_items WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1').get(ids.modern)!;
    await expect(body.locator('time')).toHaveAttribute('datetime', new Date(Number(recorded.created_at_ms)).toISOString());
    await expect(row.locator('.linked-overview-title-row time')).toHaveText('刚刚');
  }
  const short = await measure();

  for (const { data, label } of sessions) {
    data.append([
      `**${label}已复核**，*结果一致*，\`npm test\`，~~旧记录~~，[报告][report]。`, '',
      '- 权限检查已通过，已核对节点同步结果。',
      '- ' + '接下来将复查交付文件并核对每项记录。'.repeat(24), '',
      '[report]: https://example.test/report',
    ].join('\n'));
  }
  for (const { body, label } of sessions) {
    await expect(body.locator('strong')).toHaveText(`${label}已复核`);
    await expect(body.locator('em')).toHaveText('结果一致');
    await expect(body.locator('code')).toHaveText('npm test');
    await expect(body.locator('del')).toHaveText('旧记录');
    const report = body.getByRole('link', { name: '报告' });
    await expect(report).toHaveAttribute('href', 'https://example.test/report');
    await expect(report).toHaveAttribute('target', '_blank');
    await expect(report).toHaveAttribute('rel', 'noreferrer noopener');
    await expect(body).toContainText('• 权限检查已通过');
    await expect(body.locator('p, ul, li')).toHaveCount(0);
  }
  const long = await measure();
  for (const [index, { box }] of fallback.entries()) {
    expect(box.height).toBeCloseTo(box.lineHeight * 3, 1);
    expect(fallback[index]).toMatchObject({ visibleLines: 1, clipped: false });
    expect(short[index]).toMatchObject({ box, timeOnFirstLine: true, visibleLines: 1, clipped: false });
    expect(long[index]).toMatchObject({ box, timeOnFirstLine: true, lineClamp: '3', visibleLines: 3, clipped: true });
  }
  await expectOverviewWidth(page, width);
  const listWidth = (await overview.list.boundingBox())!.width;
  const measurements = info.outputPath('progress-measurements.json');
  await writeFile(measurements, JSON.stringify({ viewport: { width, height }, listWidth, fallback, short, long }, null, 2) + '\n');
  await info.attach('progress-measurements', { path: measurements, contentType: 'application/json' });
  await captureMainNodeList(page, info, `main-node-progress-${width}x${height}-${dark ? 'dark' : 'light'}`);

  for (const { tool, title } of sessions) {
    await tool.click();
    await expect(overview.detail.getByRole('heading', { name: title })).toBeVisible();
    await expect(overview.detail.locator('.activity-group[open]').filter({ has: page.locator('[id$="tool-fail"]') })).toBeVisible();
    if (width < 761) await overview.detail.getByRole('button', { name: '返回任务全览' }).tap();
  }
}

function holdWorkspace() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const gate = { started: 0, completed: 0, aborted: 0, release, async wait(signal: AbortSignal) {
    gate.started++;
    let cancel!: () => void;
    const aborted = new Promise<void>((resolve) => { cancel = resolve; });
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (!signal.aborted) await Promise.race([released, aborted]);
      if (signal.aborted) gate.aborted++;
      else gate.completed++;
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  } };
  return gate;
}

export async function verifyProgressiveOverview(
  { page, local, monitor }: Pick<Fixtures, 'page' | 'local' | 'monitor'>,
  info: TestInfo,
  width: 1340 | 390 | 320,
) {
  await page.setViewportSize({ width, height: width === 1340 ? 820 : width === 390 ? 844 : 720 });
  const { runner, reviewer, revision } = await setupLinkedOverview({ page, local, monitor }, width === 1340 ? '/main-code' : '/main-node', 24);
  const overview = overviewUI(page);
  const parent = overview.row(titles.parent);
  const quick = overview.row(titles.running);
  const slow = overview.row(titles.approval);
  const stages: { event: string; elapsedMs: number }[] = [];
  const start = performance.now();
  const mark = (event: string) => stages.push({ event, elapsedMs: Math.round(performance.now() - start) });
  const statusButton = overview.list.getByRole('button', { name: '工作空间同步状态', exact: true });
  const statusPanel = overview.list.getByRole('dialog', { name: '工作空间同步状态', exact: true });
  const status = statusPanel.getByRole('list', { name: '工作空间同步状态' });
  const slowStatus = status.getByRole('listitem').filter({ hasText: '审批节点' });
  const closeStatus = () => statusPanel.getByRole('button', { name: '关闭工作空间同步状态' }).click();
  const layout = () => overview.list.evaluate((list) => {
    const header = list.querySelector('.linked-overview-table thead');
    const row = list.querySelector('.linked-overview-parent');
    return {
      listTop: list.querySelector('.linked-overview-scroll')!.getBoundingClientRect().top,
      headerTop: header?.getClientRects().length ? header.getBoundingClientRect().top : null,
      firstRowTop: row?.getBoundingClientRect().top ?? null,
    };
  });
  const positions: { event: string; position: Awaited<ReturnType<typeof layout>> }[] = [];
  const measure = async (event: string) => {
    const position = await layout();
    positions.push({ event, position });
    if (positions.length > 1) expect(position).toEqual(positions[0].position);
  };
  const gateway = monitor.service.gateway;
  const original = gateway.requestJson;
  let gate = holdWorkspace();
  gateway.requestJson = async (...args) => {
    const [workspaceId, , , route, , signal] = args;
    if (workspaceId === reviewer.id && (route.includes('includeSummary=1') || route.includes('includeLatestToolCall=1') ||
      route.startsWith('/api/sessions/main-node/execution-turns?') || route === '/api/sessions/attention')) {
      await gate.wait(signal);
    }
    return original.call(gateway, ...args);
  };
  try {
    await overview.open();
    await expect(parent).toBeVisible();
    mark('parent visible');
    await expect(statusButton).toHaveText('同步中');
    await expect(quick).toContainText(progressText);
    await expect(quick.getByRole('button', { name: /执行过程/ })).toBeVisible();
    expect(gate.started).toBeGreaterThan(0);
    expect(gate.completed).toBe(0);
    mark('fast child and session progress visible');
    await expect(slow).toHaveCount(0);

    const next = '快速节点已复核追加的项目进展。';
    runner.data.append(next);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(quick).toContainText(next, { timeout: 7500 });
    expect(gate.completed).toBe(0);
    expect(gate.aborted).toBe(0);
    mark('fast refresh visible with slow work in flight');

    await expectOverviewWidth(page, width);
    await measure('initial slow workspace');
    await statusButton.click();
    await expect(slowStatus).toContainText('审批节点 · 同步中');
    await measure('initial feedback open');
    await closeStatus();
    await captureMainNodeList(page, info, `overview-progressive-${width}-fast`);

    gate.release();
    mark('released slow workspace');
    await expect(slow.getByTitle(approvalReason, { exact: true })).toBeVisible();
    await expect(slow.getByText('待审批', { exact: true })).toBeVisible();
    await expect(overview.filters.getByRole('button', { name: '待处理 1', exact: true })).toBeVisible();
    await expect(statusButton).toHaveText('节点状态');
    await measure('both workspaces available');
    mark('slow child merged');
    await captureMainNodeList(page, info, `overview-progressive-${width}-complete`);

    gate = holdWorkspace();
    await expect.poll(() => gate.started, { timeout: 6500 }).toBeGreaterThan(0);
    await expect(statusButton).toHaveText('节点状态');
    await expect(slow.getByTitle(approvalReason, { exact: true })).toBeVisible();
    await measure('background refresh using cached values');
    await expect(statusButton).toHaveText('节点异常', { timeout: 12000 });
    expect(gate.aborted).toBeGreaterThan(0);
    await expect(quick).toContainText(next);
    await expect(slow.getByTitle(approvalReason, { exact: true })).toBeVisible();
    mark('slow refresh timed out, both previous values retained');
    await statusButton.click();
    await expect(slowStatus).toContainText('工作空间读取超时。');
    await measure('timeout details open');
    await captureMainNodeList(page, info, `overview-progressive-${width}-timeout`);
    gate.release();
    gate = holdWorkspace();
    await slowStatus.getByRole('button', { name: '重试 审批节点' }).click();
    await expect(slowStatus.getByRole('button', { name: '重试 审批节点' })).toBeDisabled();
    await expect.poll(() => gate.started).toBeGreaterThan(0);
    await measure('single workspace retry in flight');
    gate.release();
    await expect(slowStatus).toHaveCount(0);
    await closeStatus();
    await expect(statusButton).toHaveText('节点状态');
    await measure('single workspace retry completed');
    mark('slow workspace retry succeeded');
    await expectOverviewWidth(page, width);

    await overview.filters.getByRole('button', { name: /^已归档/ }).click();
    await expect(overview.list.locator('.linked-overview-parent')).toHaveCount(20);
    await overview.list.getByRole('button', { name: '加载更多' }).click();
    await expect(overview.list.locator('.linked-overview-parent')).toHaveCount(25);
    await expect(overview.row(titles.archived)).toBeVisible();
    await overview.filters.getByRole('button', { name: /^全部/ }).click();
    gate = holdWorkspace();
    await overview.search.fill('录制验收演示视频');
    await expect.poll(() => gate.started).toBeGreaterThan(0);
    await expect(statusButton).toHaveText('同步中');
    await statusButton.click();
    await expect(slowStatus).toContainText('审批节点 · 同步中');
    await closeStatus();
    await expect(parent).toHaveCount(0);
    await expect(overview.list.getByText('没有符合条件的会话。')).toHaveCount(0);
    gate.release();
    await expect(slow).toBeVisible();
    await expect(overview.filters.getByRole('button', { name: '全部 1', exact: true })).toBeVisible();
    mark('child title search matched after slow response');
    await expect(overview.list.locator('.linked-overview-parent')).toHaveCount(1);

    const oldTitle = '仅存在于旧查询响应的标题';
    const oldResponse = holdWorkspace();
    const delivered = holdWorkspace();
    const slowRead = (url: URL) => url.pathname === `/api/main-node/${revision}/overview/workspaces/${reviewer.id}`;
    await page.route(slowRead, async (route) => {
      const response = await route.fetch();
      const data = await response.json() as MainNodeOverviewWorkspace;
      const session = data.targets[ids.modern];
      if (session.state === 'available') session.session.title = oldTitle;
      try {
        await oldResponse.wait(new AbortController().signal);
        await route.fulfill({ response, json: data }).catch(() => {});
      } finally {
        delivered.release();
      }
    }, { times: 1 });
    try {
      await overview.search.clear();
      await expect.poll(() => oldResponse.started).toBe(1);
      await overview.search.fill(oldTitle);
      await overview.filters.getByRole('button', { name: /^待处理/ }).click();
      await expect(overview.filters.getByRole('button', { name: '待处理 0', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect(status).toHaveCount(0);
      oldResponse.release();
      await delivered.wait(new AbortController().signal);
      await expect(overview.row(oldTitle)).toHaveCount(0);
      await expect(parent).toHaveCount(0);
      await expect(overview.filters.getByRole('button', { name: '待处理 0', exact: true })).toHaveAttribute('aria-pressed', 'true');
      mark('obsolete response excluded after filter and query changed');
    } finally {
      oldResponse.release();
    }

    if (width === 1340) {
      const priorConfiguration = holdWorkspace();
      await page.route(slowRead, async (route) => {
        const response = await route.fetch();
        await priorConfiguration.wait(new AbortController().signal);
        await route.fulfill({ response }).catch(() => {});
      }, { times: 1 });
      try {
        await overview.search.clear();
        await expect.poll(() => priorConfiguration.started).toBe(1);
        const token = await page.evaluate(() => localStorage.getItem('codex-monitor.auth.v1') ??
          sessionStorage.getItem('codex-monitor.auth.v1'));
        const changed = await page.request.put('/api/main-node', {
          data: { workspaceId: reviewer.id, projectId }, headers: { Authorization: 'Bearer ' + token },
        });
        expect(changed.ok()).toBe(true);
        const settings = await changed.json() as MainNodeSettings;
        expect(settings.target?.revision).not.toBe(revision);
        await expect(overview.dialog).toHaveCount(0);
        await overview.open();
        await expect(slow).toHaveClass(/linked-overview-parent/);
        priorConfiguration.release();
        await expect.poll(() => priorConfiguration.completed).toBe(1);
        await expect(parent).toHaveClass(/linked-overview-standalone/);
        await expect(quick).toHaveClass(/linked-overview-standalone/);
        await expect(overview.list.locator('.linked-overview-child')).toHaveCount(0);
        mark('old configuration response excluded after switching projects');
      } finally {
        priorConfiguration.release();
      }
    }
  } finally {
    gate.release();
    gateway.requestJson = original;
    const timing = info.outputPath('progressive-overview-timing.json');
    await writeFile(timing, JSON.stringify({ viewport: width, stages, positions }, null, 2) + '\n');
    await info.attach('progressive-overview-timing', { path: timing, contentType: 'application/json' });
  }
}
