import { runMainNodeMerge } from './main-node-merge-fixture.js';
import { test } from './monitor.js';

for (const width of [390, 320]) {
  test('a phone confirms and retries a Main Node takeover at ' + width + ' px', async ({
    local, monitor, page, signedIn: _signedIn,
  }, info) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 720 });
    await runMainNodeMerge({ local, monitor, page }, info, '/main-node', width, true);
  });
}
