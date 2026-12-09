import { verifyTurnProgress } from './main-node-turn-progress-fixture.js';
import { test } from './monitor.js';

test('Main Node preserves the original turn when a child executes work from another parent', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  test.setTimeout(65000);
  await verifyTurnProgress({ page, local, monitor }, info, 1440);
});
