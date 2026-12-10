import { randomUUID } from 'node:crypto';
import { recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { overviewUI } from './main-node-linked-overview-fixture.js';
import { verifyTurnProgress } from './main-node-turn-progress-fixture.js';
import { expect, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('Main Node preserves the original turn when a child executes work from another parent', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  test.setTimeout(65000);
  await verifyTurnProgress({ page, local, monitor }, info, 1440);
});

test('Main Node labels queued deliveries and keeps the previous confirmed turn', async ({
  page, local, monitor, signedIn: _signedIn,
}) => {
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
  await overview.childFilters(parentTitle).getByRole('button', { name: '全部', exact: true }).click();
  await expect(child.getByText('消息排队中', { exact: true })).toBeVisible();
  await expect(child).toContainText(`上次确认轮次 · ${previousProgress}`);
  await expect(child.locator('.linked-overview-time time')).toHaveAttribute('datetime', new Date(finishedAt).toISOString());
  await expect(child).not.toContainText('轮次同步中');

  turnWaits!.recordDelivery(worker.id, { ...receipt, state: 'succeeded' });
  await expect(child).toContainText('已投递，轮次未确认');
  await expect(child).toContainText('上次确认轮次');
  await expect(parent).not.toContainText('消息排队中');

  const turnId = randomUUID();
  turnWaits!.recordDelivery(worker.id, { ...receipt, state: 'succeeded', turnId });
  await expect(child).toContainText('轮次同步中');
  await expect(child).not.toContainText('上次确认轮次');

  worker.data.hist.prepare('INSERT INTO thread_turns VALUES(?,?,2,?,?,NULL)')
    .run(target.sessionId, turnId, 'inProgress', Math.floor(Date.now() / 1000));
  await expect(child.getByText('进行中', { exact: true })).toBeVisible();
  await expect(child).not.toContainText('轮次同步中');
});
