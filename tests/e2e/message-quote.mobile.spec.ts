import { ids } from '../fixture.js';
import {
  expectFocusedDraft,
  expectQuoteBesideCopy,
  openLinkedOverview,
  quotedProgress,
  quotedUser,
  seedMessages,
} from './message-quote-fixture.js';
import { expect, localTitle, test } from './monitor.js';

for (const viewport of [
  { width: 390, height: 844 },
  { width: 320, height: 720 },
]) {
  for (const view of ['普通会话详情', 'Main Code 全览']) {
    test(`touch quoting works in ${view} at ${viewport.width}×${viewport.height}`, async ({
      page,
      local,
      signedIn: { session },
    }) => {
      await page.setViewportSize(viewport);
      seedMessages(local.data, true);
      if (view === 'Main Code 全览') {
        const overview = await openLinkedOverview(page, local.id);
        await overview.getByRole('button', { name: localTitle, exact: true }).tap();
      } else {
        await session.open(local.id, ids.modern);
      }

      const { detail, draft } = session;
      await draft.fill('请用简短结论。');
      await expect(detail.locator('#event-user-1')).toContainText('请核对导出报告。');
      const quoteUser = await expectQuoteBesideCopy(detail.locator('#event-user-1'), true);
      await quoteUser.tap();
      const afterUser = '请用简短结论。\n\n' + quotedUser;
      await expectFocusedDraft(draft, afterUser);
      await expect(draft).toBeInViewport({ ratio: 1 });

      const quoteProgress = await expectQuoteBesideCopy(detail.locator('#event-agent-1'), true);
      await quoteProgress.tap();
      await expectFocusedDraft(draft, afterUser + quotedProgress);
      await expect(draft).toBeInViewport({ ratio: 1 });
      expect(await session.hasHorizontalOverflow()).toBe(false);
      expect(local.control.sends).toBe(0);
    });
  }
}
