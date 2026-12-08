import { appendExecutions, executionEvent } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import {
  executionRecord,
  expectClippedActivity,
  mockExecutionRecords,
} from './main-node-execution-activity-fixture.js';
import { captureMainNodeList, openMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';

test('Main Node desktop cards update activity from the current readable execution target', async ({
  page,
  signedIn: _signedIn,
  local,
  monitor,
}, info) => {
  const name = '执行工作空间';
  const title = '验证执行动态的子会话';
  const target = await monitor.addWorkspace(name, title);
  const dialogue = '目标子会话的完整对话记录。';
  target.data.append(dialogue);
  appendExecutions(local.data.home, ids.modern, executionEvent(target.id));

  const updatedAt = Date.now();
  const running = { title, project: 'project', status: 'running', updatedAt } as const;
  const commentary = {
    ...running,
    latestActivity: {
      text: ` 已核对目标工作空间。\n${'正在运行隔离检查。'.repeat(40)}\n稍后查看结果。 `,
      occurredAt: updatedAt,
    },
  };
  const empty = {
    ...running,
    title: '仅有空白动态的子会话',
    latestActivity: { text: ' \n\t ', occurredAt: updatedAt },
  };
  const otherRecords = [
    executionRecord(
      target.id,
      name,
      {
        state: 'available',
        session: { ...running, title: '旧服务返回的子会话' },
      },
      ids.legacy,
    ),
    executionRecord(target.id, name, { state: 'available', session: empty }, ids.archived),
  ];
  const record = executionRecord(target.id, name, { state: 'available', session: commentary });
  const setRecords = await mockExecutionRecords(page, [record, ...otherRecords]);
  const detailPath = `/api/workspaces/${target.id}/sessions/${ids.modern}`;
  let detailRequests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === detailPath) detailRequests++;
  });

  const list = await openMainNodeList(page, local.id);
  await list.getByRole('link', { name: localTitle, exact: true }).click();
  const records = page.getByRole('complementary', { name: '执行记录', exact: true });
  const card = records.getByRole('listitem').filter({
    has: page.getByRole('button', { name: title, exact: true }),
  });
  const entry = card.getByRole('button', { name: title, exact: true });
  const preview = card.locator('.main-node-record-preview');
  await expectClippedActivity(
    card,
    `${name} / project`,
    /^已核对目标工作空间。 正在运行隔离检查。.+…$/u,
  );
  await preview.hover();
  const tooltip = (await preview.getAttribute('title'))!;
  expect(Array.from(tooltip)).toHaveLength(240);
  await expect(card.getByText('进行中', { exact: true })).toBeVisible();
  await expect(card.locator('.main-node-record-session time')).toBeVisible();
  await expect(card.getByText('投递 1 次')).toBeVisible();
  for (const other of ['旧服务返回的子会话', empty.title]) {
    const otherCard = records.getByRole('listitem').filter({ hasText: other });
    await expect(otherCard.locator('p + .main-node-record-status')).toBeVisible();
    await expect(otherCard.locator('.main-node-record-preview')).toHaveCount(0);
  }
  await captureMainNodeList(page, info, 'main-node-latest-activity-desktop');

  const reply = '隔离检查已完成。 <b data-fixture="reply">查看结果</b>';
  const completed = {
    ...running,
    status: 'completed',
    latestActivity: { text: reply.replace(' <b', '\n<b'), occurredAt: updatedAt + 1000 },
  } as const;
  setRecords([{ ...record, target: { state: 'available', session: completed } }, ...otherRecords]);
  await expect(preview).toHaveText(reply);
  await expect(preview).toHaveAttribute('title', reply);
  await expect(preview.locator('*')).toHaveCount(0);
  await expect(card.getByText('已完成', { exact: true })).toBeVisible();
  expect(detailRequests).toBe(0);

  await entry.click();
  const detail = page.getByRole('dialog', { name: '执行会话详情', exact: true });
  await expect(detail.getByText(dialogue, { exact: true })).toBeVisible();
  expect(detailRequests).toBeGreaterThan(0);
  await detail.getByRole('button', { name: '关闭执行会话详情' }).click();

  setRecords([{ ...record, target: { state: 'unavailable' } }, ...otherRecords]);
  await expect(card.getByText('目标会话状态暂不可读', { exact: true })).toBeVisible();
  await expect(card.getByText('上次会话状态')).toBeVisible();
  await expect(preview).toHaveCount(0);
});
