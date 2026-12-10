import { randomUUID } from 'node:crypto';
import { appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Locator, Page, TestType } from '@playwright/test';
import { McpCredentials } from '../../server/mcp/credentials.js';
import { appendExecutions, executionEvent, executionLog, originTurn } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import type { MainNodeSettings } from '../../src/control-types.js';
import type { TurnDelivery } from '../../server/turn-waits/protocol.js';
import { expect, test } from './monitor.js';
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
const otherProject = '报告预览与附件验收';
type Fixtures = typeof test extends TestType<infer T, infer _W> ? T : never;

export async function setupLinkedOverview(
  { page, local, monitor }: Pick<Fixtures, 'page' | 'local' | 'monitor'>,
  route: '/main-code' | '/main-node',
  historyRows = 0,
) {
  const runner = await monitor.addWorkspace('mac-mini 构建节点', titles.running);
  const reviewer = await monitor.addWorkspace('审批节点', titles.approval);
  const unrelated = await monitor.addWorkspace('未关联节点', titles.approval);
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
  runner.data.state.prepare('UPDATE threads SET title=?, cwd=? WHERE id=?')
    .run(titles.otherProject, path.join(runner.data.root, otherProject), ids.legacy);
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

  return { runner, reviewer, approve, first, repeat, failedRequest, childTime, revision };
}

export function overviewUI(page: Page) {
  const dialog = page.getByRole('dialog', { name: '任务全览', exact: true });
  const list = dialog.getByRole('region', { name: '主子会话列表' });
  const row = (title: string) => list.getByRole('row').filter({
    has: page.getByRole('button', { name: title, exact: true }),
  });
  return {
    dialog, list, row,
    detail: dialog.getByRole('region', { name: '会话详情' }),
    search: dialog.getByRole('searchbox'),
    filters: dialog.getByRole('group', { name: '任务筛选' }),
    scroll: dialog.locator('.linked-overview-scroll'),
    open: () => page.getByRole('region', { name: '主会话列表', exact: true }).getByRole('button', { name: '全览', exact: true }).click(),
  };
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

export async function expectOverviewRowLayout(row: Locator) {
  const layout = await row.evaluate((element) => {
    const name = element.querySelector('.linked-overview-name')!;
    const title = name.querySelector('.linked-overview-title')!.getBoundingClientRect();
    const positions = Array.from(name.querySelectorAll('.status, .linked-overview-location'),
      (item) => item.getBoundingClientRect());
    const activity = element.querySelector('.linked-overview-time')!.getBoundingClientRect();
    return {
      metadataCount: positions.length,
      metadataBelowTitle: positions.every((bounds) => bounds.top >= title.bottom),
      activityAtRight: activity.left >= name.getBoundingClientRect().right,
    };
  });
  expect(layout.metadataCount).toBeGreaterThan(1);
  expect(layout).toMatchObject({ metadataBelowTitle: true, activityAtRight: true });
}
