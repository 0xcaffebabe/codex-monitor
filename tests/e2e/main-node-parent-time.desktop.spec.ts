import type { MainNodeSession } from '../../src/control-types.js';
import { appendExecutions, executionEvent, recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { openMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';

test('Main Node switches the displayed and sorted time as the parent stops and resumes', async ({
  page, signedIn: _signedIn, local, monitor,
}) => {
  const worker = await monitor.addWorkspace('执行节点', '子会话进度');
  const now = Date.now();
  const minute = 60_000;
  const parentTime = now - 9 * minute;
  const otherTime = now - 5 * minute;
  const childTime = now - 7 * minute;
  const childProgress = now - 2 * minute;
  const resumedTime = now - 6 * minute;
  const otherTitle = '另一条运行中的主会话';
  const localActivity = local.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?');
  const workerActivity = worker.data.state.prepare('UPDATE threads SET updated_at_ms=? WHERE id=?');
  const newTurn = local.data.hist.prepare(`INSERT INTO thread_turns VALUES (?, ?, ?, 'inProgress', ?, NULL)`);
  localActivity.run(parentTime, ids.modern);
  localActivity.run(otherTime, ids.legacy);
  local.data.state.prepare('UPDATE threads SET title=? WHERE id=?').run(otherTitle, ids.legacy);
  newTurn.run(ids.legacy, 'another-turn', 1, Math.floor(otherTime / 1000));
  workerActivity.run(childTime, ids.modern);
  appendExecutions(local.data.home, ids.modern, executionEvent(worker.id, { at: now }));
  recordFixtureDispatch(monitor.service,
    { workspaceId: local.id, sessionId: ids.modern, turnId: 'turn-1' },
    { workspaceId: worker.id, sessionId: ids.modern, turnId: 'turn-1' });

  const list = await openMainNodeList(page, local.id);
  const parent = list.getByRole('link', { name: localTitle, exact: true });
  const firstRow = list.getByRole('link').first();
  const iso = (at: number) => new Date(at).toISOString();
  await expect(firstRow).toHaveAccessibleName(otherTitle);
  await expect(parent.locator('time')).toHaveAttribute('datetime', iso(parentTime));
  await parent.click();
  const detail = page.getByRole('region', { name: '会话详情', exact: true });
  const header = detail.locator('.detail-heading-meta');
  const headerTime = header.locator('time:not([role="timer"])');
  const records = page.getByRole('complementary', { name: '执行记录', exact: true });
  const child = records.getByRole('listitem');
  const childUpdated = child.locator('.main-node-record-session time');
  await expect(headerTime).toHaveAttribute('datetime', iso(parentTime));
  await expect(childUpdated).toHaveAttribute('datetime', iso(childTime));

  await test.step('the active parent keeps its time and rank after newer child activity', async () => {
    const updated = page.waitForResponse(async (response) => {
      const { pathname, searchParams } = new URL(response.url());
      if (
        !/^\/api\/main-node\/[^/]+\/sessions$/.test(pathname) ||
        searchParams.get('status') !== 'all' || !response.ok()
      ) return false;
      const { sessions }: { sessions: MainNodeSession[] } = await response.json();
      return sessions.some(({ id, executionActivity }) =>
        id === ids.modern && executionActivity?.updatedAt === childProgress,
      );
    });
    workerActivity.run(childProgress, ids.modern);
    const { sessions }: { sessions: MainNodeSession[] } = await (await updated).json();
    expect(sessions.slice(0, 2).map(({ id }) => id)).toEqual([ids.legacy, ids.modern]);
    expect(sessions[1]).toMatchObject({ status: 'running', updatedAt: parentTime });
    await expect(childUpdated).toHaveAttribute('datetime', iso(childProgress));
    await expect(parent.locator('time')).toHaveAttribute('datetime', iso(parentTime));
    await expect(headerTime).toHaveAttribute('datetime', iso(parentTime));
    await expect(firstRow).toHaveAccessibleName(otherTitle);
  });

  await test.step('the stopped parent stays running on the child and falls back without a valid child time', async () => {
    const stopped = local.data.hist.prepare(`
      UPDATE thread_turns SET status='completed', completed_at=? WHERE thread_id=? AND turn_id=?
    `).run(Math.floor(now / 1000), ids.modern, 'turn-1');
    expect(stopped.changes).toBe(1);
    await expect(firstRow).toHaveAccessibleName(localTitle);
    await expect(parent.locator('time')).toHaveAttribute('datetime', iso(childProgress));
    await expect(headerTime).toHaveAttribute('datetime', iso(childProgress));
    await expect(header.getByText('进行中', { exact: true })).toBeVisible();

    workerActivity.run(8.64e15 + 1, ids.modern);
    await expect(parent.locator('time')).toHaveAttribute('datetime', iso(parentTime));
    await expect(headerTime).toHaveAttribute('datetime', iso(parentTime));
    await expect(header.getByText('进行中', { exact: true })).toBeVisible();
    workerActivity.run(childProgress, ids.modern);
    await expect(parent.locator('time')).toHaveAttribute('datetime', iso(childProgress));
  });

  await test.step('the overview and the session switch back after the parent resumes', async () => {
    await detail.getByRole('button', { name: '更多会话操作' }).click();
    await detail.getByRole('button', { name: '打开任务全览' }).click();
    const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
    await overview.getByRole('button', { name: '分屏', exact: true }).click();
    const pane = overview.getByRole('region', { name: `本机工作空间 · ${localTitle}`, exact: true });
    const paneTime = pane.locator('.detail-heading-meta time:not([role="timer"])');
    await expect(paneTime).toHaveAttribute('datetime', iso(childProgress));

    localActivity.run(resumedTime, ids.modern);
    newTurn.run(ids.modern, 'resumed-turn', 2, Math.floor(resumedTime / 1000));
    await expect(paneTime).toHaveAttribute('datetime', iso(resumedTime));
    await overview.getByRole('button', { name: '退出全览' }).click();
    await expect(parent.locator('time')).toHaveAttribute('datetime', iso(resumedTime));
    await expect(headerTime).toHaveAttribute('datetime', iso(resumedTime));
    await expect(firstRow).toHaveAccessibleName(otherTitle);
    await expect(childUpdated).toHaveAttribute('datetime', iso(childProgress));
  });
});
