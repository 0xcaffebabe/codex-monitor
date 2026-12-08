import { appendExecutions, executionEvent } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import {
  executionRecord,
  expectClippedActivity,
  mockExecutionRecords,
} from './main-node-execution-activity-fixture.js';
import { captureMainNodeList, openMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';

test('Main Node phone cards keep a long execution activity on one line at 320 pixels', async ({
  page,
  signedIn: _signedIn,
  local,
  monitor,
}, info) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const name = '手机执行工作空间';
  const title = '窄屏执行动态的隔离子会话';
  const target = await monitor.addWorkspace(name, title);
  const dialogue = '手机打开的子会话包含这条隔离对话。';
  target.data.append(dialogue);
  appendExecutions(local.data.home, ids.modern, executionEvent(target.id));
  const updatedAt = Date.now();
  const session = {
    title,
    project: 'project',
    status: 'running',
    updatedAt,
    latestActivity: {
      text: `${'UnbrokenExecutionProgress'.repeat(14)}\nstill running`,
      occurredAt: updatedAt,
    },
  } as const;
  await mockExecutionRecords(page, [
    executionRecord(target.id, name, { state: 'available', session }),
  ]);

  const list = await openMainNodeList(page, local.id);
  await list.getByRole('link', { name: localTitle, exact: true }).tap();
  await page.getByRole('button', { name: '子会话', exact: true }).tap();
  const records = page.getByRole('dialog', { name: '执行记录', exact: true });
  const card = records.getByRole('listitem');
  await expectClippedActivity(card, `${name} / project`, /^UnbrokenExecutionProgress.+…$/u);
  await expect(card.getByText('进行中', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(card.locator('.main-node-record-session time')).toBeInViewport({ ratio: 1 });
  await expect(card.getByText('投递 1 次')).toBeInViewport({ ratio: 1 });
  await captureMainNodeList(page, info, 'main-node-latest-activity-320px');

  await card.getByRole('button', { name: title, exact: true }).tap();
  const detail = page.getByRole('dialog', { name: '执行会话详情', exact: true });
  await expect(detail.getByText(dialogue, { exact: true })).toBeVisible();
  await detail.getByRole('button', { name: '关闭执行会话详情' }).tap();
  await expect(records.getByRole('button', { name: title, exact: true })).toBeFocused();
});
