import type { Page, TestInfo } from '@playwright/test';
import type { ApprovalFixtureDesktop } from '../approval-fixture.js';
import type { createMonitorServer } from '../../server/server-app.js';
import { appendExecutions, executionEvent, recordFixtureDispatch } from '../execution-fixture.js';
import { ids, type fixture } from '../fixture.js';
import { expect, localTitle } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

type Workspace = { id: string; data: ReturnType<typeof fixture>; control: ApprovalFixtureDesktop };
const turnId = 'turn-1';

function complete(workspace: Workspace, text: string) {
  workspace.data.append(text);
  workspace.data.hist.prepare(`UPDATE thread_turns SET status='completed', completed_at=?
    WHERE thread_id=? AND turn_id=?`).run(Math.floor(Date.now() / 1000), ids.modern, turnId);
}

function requestInput(workspace: Workspace) {
  const item = {
    type: 'dynamicToolCall',
    id: 'push-choice',
    tool: 'request_user_input',
    status: 'inProgress',
    arguments: { questions: [{ question: '选择提交方式', options: [{ label: '创建 PR' }, { label: '直接推送' }] }] },
  };
  const { hist } = workspace.data;
  hist.prepare(`INSERT INTO thread_items VALUES (?, ?, ?,
    (SELECT MAX(rollout_ordinal)+1 FROM thread_items WHERE thread_id=?), ?, ?, ?, NULL)`)
    .run(ids.modern, turnId, item.id, ids.modern, Date.now(), JSON.stringify(item), Date.now());
  return () => {
    // Codex records the structured tool answer and resumes the same turn.
    hist.prepare('UPDATE thread_items SET item_json=?, completed_at_ms=? WHERE item_id=?')
      .run(JSON.stringify({ ...item, status: 'completed' }), Date.now(), item.id);
  };
}

export async function checkMainNodeInteractions(
  { page, local, monitor }: {
    page: Page;
    local: Workspace;
    monitor: { service: ReturnType<typeof createMonitorServer>; addWorkspace: (name: string, title: string) => Promise<Workspace> };
  },
  info: TestInfo,
  mobile: boolean,
) {
  const childTitle = '处理发布前的检查';
  const siblingTitle = '独立验证界面';
  const child = await monitor.addWorkspace('执行节点', childTitle);
  const sibling = await monitor.addWorkspace('界面节点', siblingTitle);
  const abort = new AbortController();
  try {
    complete(local, '主会话上轮已结束');
    appendExecutions(local.data.home, ids.modern, executionEvent(child.id), executionEvent(sibling.id));
    for (const target of [child, sibling]) {
      recordFixtureDispatch(monitor.service,
        { workspaceId: local.id, sessionId: ids.modern, turnId },
        { workspaceId: target.id, sessionId: ids.modern, turnId });
    }
    const decision = child.control.approvals.request('item/commandExecution/requestApproval', {
      threadId: ids.modern, turnId, itemId: 'verify-release', command: 'git status',
    }, abort.signal);

    await page.goto('/main-node');
    const desk = new MainNodeShortcutsPage(page);
    await desk.setMainProject(local.id);
    await page.reload();
    await page.getByRole('link', { name: localTitle, exact: true }).click();
    const parent = page.getByRole('region', { name: '会话详情', exact: true });
    const editor = parent.getByRole('textbox', { name: '发送给 Codex 的消息' });
    await editor.fill('继续主会话的独立工作');
    await parent.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(parent.getByText('测试回复：继续主会话的独立工作')).toBeVisible();
    expect(local.control.sends).toBe(1);
    expect(child.control.sends).toBe(0);
    expect(sibling.control.sends).toBe(0);

    if (mobile) {
      await page.getByRole('navigation', { name: '任务导航' })
        .getByRole('button', { name: '子会话', exact: true }).tap();
    }
    const records = page.getByRole(mobile ? 'dialog' : 'complementary', { name: '执行记录', exact: true });
    const card = (name: string) => records.getByRole('listitem').filter({
      has: page.getByRole('button', { name, exact: true }),
    });
    const childCard = card(childTitle);
    const siblingCard = card(siblingTitle);
    const expectCardStatus = (entry: ReturnType<typeof card>, status: string) =>
      expect(entry.locator('.main-node-record-session').getByText(status, { exact: true })).toBeVisible();
    const entry = childCard.getByRole('button', { name: childTitle, exact: true });
    await expectCardStatus(childCard, '待审批');
    await expectCardStatus(siblingCard, '进行中');
    await desk.screenshot(info, 'execution-approval-record');

    await entry.click();
    const execution = page.getByRole('dialog', { name: '执行会话详情', exact: true });
    const close = execution.getByRole('button', { name: '关闭执行会话详情', exact: true });
    const heading = execution.locator('.detail-heading-meta');
    await expect(execution.getByRole('heading', { name: childTitle, exact: true })).toBeVisible();
    await expect(heading.getByText('待审批', { exact: true })).toBeVisible();
    const panel = execution.getByRole('region', { name: '权限审批' });
    await panel.getByRole('button', { name: '允许本次', exact: true }).click();
    expect(await decision).toEqual({ decision: 'accept' });
    await expect(heading.getByText('进行中', { exact: true })).toBeVisible();
    await close.click();
    await expectCardStatus(childCard, '进行中');

    const answer = requestInput(child);
    complete(sibling, '界面回归已完成');
    await expectCardStatus(childCard, '待答复');
    await expectCardStatus(siblingCard, '已完成');
    await entry.click();
    await expect(heading.getByText('待答复', { exact: true })).toBeVisible();
    const question = execution.getByRole('region', { name: '待答复问题' });
    await expect(question.getByText('选择提交方式', { exact: true })).toBeVisible();
    await expect(question.getByText('创建 PR', { exact: true })).toBeVisible();
    await expect(question.getByText('请在 执行节点 的 Codex 客户端答复。')).toBeVisible();
    await desk.screenshot(info, 'execution-input-detail');

    answer();
    await expect(question).toBeHidden();
    await expect(heading.getByText('进行中', { exact: true })).toBeVisible();
    complete(child, '发布检查已完成');
    await expect(execution.getByText('发布检查已完成', { exact: true })).toBeVisible();
    await expect(heading.getByText('已完成', { exact: true })).toBeVisible();
    await close.click();
    await expectCardStatus(childCard, '已完成');
    await expectCardStatus(siblingCard, '已完成');
  } finally {
    abort.abort();
  }
}
