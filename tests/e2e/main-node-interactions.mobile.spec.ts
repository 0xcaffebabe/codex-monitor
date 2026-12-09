import { checkMainNodeInteractions } from './main-node-interactions-fixture.js';
import { test } from './monitor.js';

test('Main Node shows and releases pending child interactions from the mobile 子会话 entry', async (
  { page, local, monitor, signedIn: _signedIn }, info,
) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await checkMainNodeInteractions({ page, local, monitor }, info, true);
});
