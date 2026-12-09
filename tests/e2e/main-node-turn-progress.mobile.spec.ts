import { verifyTurnProgress } from './main-node-turn-progress-fixture.js';
import { test } from './monitor.js';

test('Main Node opens the selected execution process at 320px', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  test.setTimeout(65000);
  await verifyTurnProgress({ page, local, monitor }, info, 320);
});
