import type { Locator, Page } from '@playwright/test';
import { ids, type fixture } from '../fixture.js';
import { expect } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

export const quotedUser = '> **用户**\n>\n> 请核对导出报告。\n>\n> 保留原始字段。\n\n';
export const quotedProgress = '> **Codex**\n>\n> 已核对**摘要**。\n> - 表格字段齐全。\n\n';
export const quotedFinal = '> **Codex**\n>\n> 校对已完成。\n\n';

export function seedMessages(data: ReturnType<typeof fixture>, running = false) {
  const update = data.hist.prepare(
    'UPDATE thread_items SET item_json=? WHERE thread_id=? AND item_id=?',
  );
  update.run(
    JSON.stringify({
      id: 'user-1',
      type: 'userMessage',
      content: [{ type: 'text', text: '请核对导出报告。\n\n保留原始字段。' }],
    }),
    ids.modern,
    'user-1',
  );
  update.run(
    JSON.stringify({
      id: 'agent-1',
      type: 'agentMessage',
      phase: 'commentary',
      text: '已核对**摘要**。\n- 表格字段齐全。',
    }),
    ids.modern,
    'agent-1',
  );
  const insert = data.hist.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,NULL,NULL)');
  const time = Date.now() - 2000;
  insert.run(
    ids.modern,
    'turn-1',
    'browser-complete',
    6,
    time,
    JSON.stringify({
      type: 'agentMessage',
      phase: 'commentary',
      text: '::browser-complete{title="Checked the report"}',
    }),
  );
  if (!running) {
    insert.run(
      ids.modern,
      'turn-1',
      'agent-final',
      7,
      time + 1,
      JSON.stringify({
        type: 'agentMessage',
        phase: 'final_answer',
        text: '校对已完成。',
      }),
    );
    data.hist
      .prepare("UPDATE thread_turns SET status='completed',completed_at=? WHERE thread_id=?")
      .run(Math.floor(time / 1000), ids.modern);
  }
}

export async function openLinkedOverview(page: Page, workspaceId: string) {
  await page.goto('/main-code');
  await new MainNodeShortcutsPage(page).setMainProject(workspaceId);
  await page
    .getByRole('region', { name: '主会话列表', exact: true })
    .getByRole('button', { name: '全览', exact: true })
    .click();
  return page.getByRole('dialog', { name: '任务全览', exact: true });
}

export async function expectQuoteBesideCopy(card: Locator, touch = false) {
  const quote = card.getByRole('button', { name: '引用消息', exact: true });
  const copy = card.getByRole('button', { name: '复制消息', exact: true });
  await expect(quote).toBeVisible();
  await expect(copy).toBeVisible();
  await quote.scrollIntoViewIfNeeded();
  const quoteBox = (await quote.boundingBox())!;
  const copyBox = (await copy.boundingBox())!;
  expect(quoteBox.y).toBe(copyBox.y);
  expect(copyBox.x - quoteBox.x - quoteBox.width).toBeCloseTo(4, 0);
  if (touch) {
    expect(quoteBox.width).toBeGreaterThanOrEqual(44);
    expect(quoteBox.height).toBeGreaterThanOrEqual(44);
    await expect(quote).toBeInViewport({ ratio: 1 });
  }
  return quote;
}

export async function expectFocusedDraft(draft: Locator, value: string) {
  await expect(draft).toHaveValue(value);
  await expect(draft).toBeFocused();
  expect(
    await draft.evaluate((element) => {
      const { selectionStart, selectionEnd } = element as HTMLTextAreaElement;
      return [selectionStart, selectionEnd];
    }),
  ).toEqual([value.length, value.length]);
}
