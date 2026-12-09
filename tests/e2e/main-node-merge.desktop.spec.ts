import { runMainNodeMerge } from './main-node-merge-fixture.js';
import { test } from './monitor.js';

test('a main session takes over running work from its title menu at desktop width', async ({
  local, monitor, page, signedIn: _signedIn,
}, info) => {
  test.setTimeout(60000);
  await runMainNodeMerge({ local, monitor, page }, info, '/main-code', 1440);
});
