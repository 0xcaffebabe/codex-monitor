import { checkMainNodeInteractions } from './main-node-interactions-fixture.js';
import { test } from './monitor.js';

test('Main Node shows and releases pending child interactions in the desktop execution rail', async (
  { page, local, monitor, signedIn: _signedIn }, info,
) => {
  await checkMainNodeInteractions({ page, local, monitor }, info, false);
});
