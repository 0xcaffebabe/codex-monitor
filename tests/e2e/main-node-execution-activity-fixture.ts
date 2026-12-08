import type { Locator, Page } from '@playwright/test';
import type { MainNodeExecution, MainNodeExecutions } from '../../src/control-types.js';
import { firstDispatch, originTurn } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { expect } from './monitor.js';

export function executionRecord(
  workspaceId: string,
  workspaceName: string,
  target: MainNodeExecution['target'],
  sessionId = ids.modern,
): MainNodeExecution {
  return {
    workspaceId,
    workspaceName,
    sessionId,
    target,
    originTurnId: originTurn,
    dispatchedAt: firstDispatch,
    dispatchCount: 1,
  };
}

export async function mockExecutionRecords(page: Page, initial: MainNodeExecution[]) {
  let records = initial;
  await page.route(
    ({ pathname }) =>
      pathname.startsWith('/api/main-node/') &&
      pathname.endsWith(`/sessions/${ids.modern}/executions`),
    (route) =>
      route.fulfill({
        json: {
          state: 'available',
          records,
          hasMore: false,
          limited: false,
        } satisfies MainNodeExecutions,
      }),
  );
  return (next: MainNodeExecution[]) => {
    records = next;
  };
}

export async function expectClippedActivity(card: Locator, location: string, text: RegExp) {
  await expect(card.getByText(location, { exact: true })).toBeVisible();
  const preview = card.locator('p + .main-node-record-preview:has(+ .main-node-record-status)');
  await expect(preview).toHaveText(text);
  await expect(preview).toHaveAttribute('title', text);
  await expect(preview).toHaveCSS('white-space', 'nowrap');
  await expect(preview).toHaveCSS('text-overflow', 'ellipsis');
  await expect(preview).toHaveCSS('overflow-x', 'hidden');

  const dimensions = await preview.evaluate((element) => {
    const card = element.closest('.main-node-record')!;
    const list = element.closest('.main-node-records-body')!;
    return {
      clipped: element.scrollWidth > element.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
      listOverflow: list.scrollWidth - list.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(dimensions).toEqual({ clipped: true, cardOverflow: 0, listOverflow: 0, pageOverflow: 0 });
}
