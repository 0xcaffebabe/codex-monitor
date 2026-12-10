import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    quick: { type: 'boolean' },
    unit: { type: 'string', multiple: true },
    browser: { type: 'string', multiple: true },
    grep: { type: 'string' },
    workers: { type: 'string' },
  },
});

if (!values.quick && (values.unit || values.browser || values.grep !== undefined)) {
  throw new Error('Use npm run check:quick to select unit or browser tests.');
}
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this script through npm run check or npm run check:quick.');

const started = performance.now();
// Native-control tests need short, canonical temporary paths for Unix sockets on macOS.
const temp = process.platform === 'darwin' ? '/private/tmp' : tmpdir();
const artifacts = await mkdtemp(path.join(temp, 'codex-monitor-check-'));
const buildDir = path.join(artifacts, 'dist');
const env = {
  ...process.env,
  TMPDIR: temp,
  MONITOR_BUILD_DIR: buildDir,
  PLAYWRIGHT_HTML_OUTPUT_DIR: path.join(artifacts, 'playwright-report'),
};

const unitFiles = values.unit ?? ['tests/project-memory.test.ts', 'tests/server-client.test.ts'];
const unitArgs = values.quick ? ['run', 'test:unit', '--', ...unitFiles] : ['test'];
const browserArgs = ['run', 'test:e2e', '--', '--output', path.join(artifacts, 'test-results')];
const grep = values.grep ?? (values.quick && !values.browser ? '@quick' : undefined);
if (grep !== undefined) browserArgs.push('--grep', grep);
if (values.workers !== undefined) browserArgs.push('--workers', values.workers);
browserArgs.push(...(values.browser ?? []));

const phases = [
  ['Build', ['run', 'build']],
  ['Unit/API', unitArgs],
  ['Chromium', browserArgs],
];
const elapsed = (since) => ((performance.now() - since) / 1000).toFixed(1) + 's';
console.log(`Validation artifacts in ${artifacts}`);

try {
  for (const [label, args] of phases) {
    const phaseStarted = performance.now();
    const result = spawnSync(process.execPath, [npm, ...args], { env, stdio: 'inherit' });
    console.log(`${label} wall time ${elapsed(phaseStarted)}`);
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      break;
    }
  }
} finally {
  await rm(buildDir, { recursive: true, force: true });
  console.log(`Total wall time ${elapsed(started)}`);
}
