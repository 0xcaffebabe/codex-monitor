import { randomUUID } from 'node:crypto';
import { recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { overviewUI } from './main-node-linked-overview-fixture.js';
import { verifyTurnProgress } from './main-node-turn-progress-fixture.js';
import { expect, test } from './monitor.js';
import { captureMainNodeList } from './main-node-sessions-fixture.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('Main Node opens the latest child process and preserves exact execution history', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  test.setTimeout(65000);
  await verifyTurnProgress({ page, local, monitor }, info, 1440);
});

test('Main Node uses session activity when a queued desktop delivery succeeds with just threadId', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  test.setTimeout(55000);
  const parentTitle = '等待投递的主会话';
  const childTitle = '保留上次轮次的子会话';
  local.data.state.prepare('UPDATE threads SET title=? WHERE id=?').run(parentTitle, ids.modern);
  const worker = await monitor.addWorkspace('子会话所在节点', childTitle);
  const previousProgress = '上一次执行的核对已完成。';
  worker.data.append(previousProgress);
  const origin = { workspaceId: local.id, sessionId: ids.modern, turnId: 'turn-1' };
  const target = { workspaceId: worker.id, sessionId: ids.modern };
  recordFixtureDispatch(monitor.service, origin, { ...target, turnId: 'turn-1' });
  const { turnWaits, mainNodeTasks } = monitor.service.notifications;
  const finishedAt = Date.now() - 60000;
  const previousActivityAt = finishedAt + 5000;
  worker.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?').run(previousActivityAt, target.sessionId);
  const finishTurn = "UPDATE thread_turns SET status='completed',completed_at=? WHERE thread_id=? AND turn_id=?";
  local.data.hist.prepare(finishTurn).run(Math.floor(finishedAt / 1000), ids.modern, 'turn-1');
  worker.data.hist.prepare(finishTurn).run(Math.floor(finishedAt / 1000), target.sessionId, 'turn-1');
  turnWaits!.recordOutcome(worker.id, { sessionId: target.sessionId, turnId: 'turn-1', status: 'completed', finishedAt });
  const requestId = randomUUID();
  expect(mainNodeTasks!.begin(origin, { workspaceId: worker.id, requestId })).toBe(true);
  monitor.service.auth.db.prepare('INSERT INTO turn_wait_requests (workspace_id,request_id) VALUES (?,?)')
    .run(worker.id, requestId);
  const receipt = { requestId, sessionId: target.sessionId };
  turnWaits!.recordDelivery(worker.id, { ...receipt, state: 'queued' });

  await page.goto('/main-code');
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  const overview = overviewUI(page);
  await overview.open();
  const parent = overview.row(parentTitle);
  await expect(parent).toContainText('1 条消息排队中');
  const expand = parent.getByRole('button', { name: /^展开/ });
  if (await expand.count()) await expand.click();
  const child = overview.row(childTitle);
  await expect(child).toHaveCount(0);
  await overview.childFilters(parentTitle).getByRole('button', { name: '已结束', exact: true }).click();
  await expect(child.getByText('消息排队中', { exact: true })).toBeVisible();
  await expect(child.getByText('已完成', { exact: true })).toBeVisible();
  await expect(child).toContainText(previousProgress);
  await expect(child).not.toContainText('上次确认轮次');
  await expect(child.locator('.linked-overview-title-row time')).toHaveAttribute('datetime', new Date(previousActivityAt).toISOString());
  await expect(child).not.toContainText('轮次同步中');

  const startedAt = Date.now();
  const sessionTurn = randomUUID();
  const addTurn = worker.data.hist.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,NULL)');
  addTurn.run(target.sessionId, sessionTurn, 2, 'inProgress', Math.floor(startedAt / 1000));
  const progress = '桌面追加已送达，正在复核新的测试环境。';
  const item = worker.data.hist.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
  const update = worker.data.state.prepare('UPDATE threads SET updated_at=?,updated_at_ms=? WHERE id=?');
  const writeProgress = (itemId: string, ordinal: number, timestamp: number, phase: string, text: string) => {
    item.run(target.sessionId, sessionTurn, itemId, ordinal, timestamp,
      JSON.stringify({ type: 'agentMessage', id: itemId, text, phase }), timestamp, timestamp);
    update.run(Math.floor(timestamp / 1000), timestamp, target.sessionId);
  };
  writeProgress('thread-only-running', 100, startedAt, 'commentary', progress);
  turnWaits!.recordDelivery(worker.id, { ...receipt, state: 'succeeded' });
  await overview.childFilters(parentTitle).getByRole('button', { name: '进行中', exact: true }).click();
  await expect(child.getByText('进行中', { exact: true })).toBeVisible();
  await expect(child).toContainText(progress);
  await expect(child.locator('.linked-overview-title-row time')).toHaveAttribute('datetime', new Date(startedAt).toISOString());
  await expect(child).not.toContainText('上次确认轮次');
  await expect(parent).toContainText('1 进行中');
  await expect(parent).not.toContainText('消息排队中');
  await overview.filters.getByRole('button', { name: '进行中 1', exact: true }).click();
  await overview.childFilters(parentTitle).getByRole('button', { name: '进行中', exact: true }).click();
  await expect(child).toContainText(progress);
  await captureMainNodeList(page, info, 'thread-id-running');

  const endedAt = Date.now();
  const completed = '桌面追加的任务已完成，测试环境通过复核。';
  writeProgress('thread-only-complete', 101, endedAt, 'final_answer', completed);
  worker.data.hist.prepare(finishTurn).run(Math.floor(endedAt / 1000), target.sessionId, sessionTurn);
  await expect(parent).toHaveCount(0);
  await expect(overview.filters.getByRole('button', { name: '进行中 0', exact: true })).toBeVisible();
  await overview.filters.getByRole('button', { name: /^全部/ }).click();
  await expect(parent.getByText('已完成', { exact: true })).toBeVisible();
  await expect(parent.locator('.linked-overview-title-row time')).toHaveAttribute('datetime', new Date(endedAt).toISOString());
  await overview.childFilters(parentTitle).getByRole('button', { name: '已结束', exact: true }).click();
  await expect(child.getByText('已完成', { exact: true })).toBeVisible();
  await expect(child).toContainText(completed);
  await captureMainNodeList(page, info, 'thread-id-completed');

  const turnId = randomUUID();
  turnWaits!.recordDelivery(worker.id, { ...receipt, state: 'succeeded', turnId });
  await overview.childFilters(parentTitle).getByRole('button', { name: '全部', exact: true }).click();
  await expect(child.getByText('已完成', { exact: true })).toBeVisible();
  await expect(child).not.toContainText('上次确认轮次');

  addTurn.run(target.sessionId, turnId, 3, 'inProgress', Math.floor(Date.now() / 1000));
  await expect(child.getByText('进行中', { exact: true })).toBeVisible();
  await expect(child).not.toContainText('轮次同步中');
});
