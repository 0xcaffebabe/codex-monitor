import { readFileSync, writeSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const ownerFile = process.env.MONITOR_SSH_ASKPASS_OWNER;
const passwordPrompt = /@[^\r\n]+'s password: *$/.test(process.argv[1] ?? '');
const hint = process.env.SSH_ASKPASS_PROMPT;

// OpenSSH invokes the Node executable with its prompt as the only argument.
if (ownerFile && process.execArgv.length === 0 && process.argv.length === 2 && (passwordPrompt || hint)) {
  const password = process.env.MONITOR_SSH_ASKPASS_VALUE;
  if (hint || !password) process.exit(1);

  // An SSH jump process can inherit the askpass environment. Only the SSH
  // process launched by this client may receive the password.
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      if (readFileSync(ownerFile, 'utf8') !== String(process.ppid)) process.exit(1);
      writeSync(1, `${password}\n`);
      process.exit(0);
    } catch (error) {
      if (error.code !== 'ENOENT') break;
      await delay(10);
    }
  }
  process.exit(1);
}
