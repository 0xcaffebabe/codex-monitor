import { execFile, execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { SessionProcessResult } from '../src/types.js';
import {
  sessionProcessLimit,
  type SessionProcessAdapter,
  type SessionProcessCandidate,
  type SessionProcessIdentity,
} from './session-processes.js';

const execute = promisify(execFile);

export function createMacOSSessionProcesses(
  desktopExecutable?: string,
): SessionProcessAdapter | undefined {
  if (process.platform !== 'darwin') return;
  const helper = fileURLToPath(
    new URL(
      import.meta.url.endsWith('.ts')
        ? '../dist/macos-session-process-helper'
        : './macos-session-process-helper',
      import.meta.url,
    ),
  );
  try {
    execFileSync(helper, ['probe'], { env: {}, stdio: 'ignore', timeout: 2000 });
  } catch {
    return;
  }

  const protectedPaths: string[] = [];
  for (const executable of [
    desktopExecutable,
    process.env.MONITOR_CODEX_CLI,
    process.env.CODEX_APP_RUNTIME_CLI_PATH,
  ]) {
    if (!executable) continue;
    try {
      protectedPaths.push(realpathSync(executable));
    } catch {
      protectedPaths.push(path.resolve(executable));
    }
  }

  async function run<T>(
    operation: 'scan' | 'stop',
    request: { id?: string; targets?: SessionProcessIdentity[] },
    signal: AbortSignal,
  ): Promise<T[]> {
    signal.throwIfAborted();
    const task = execute(helper, [operation], {
      env: {},
      signal,
      timeout: 25000,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
    });
    task.child.stdin?.on('error', () => {});
    task.child.stdin?.end(
      JSON.stringify({
        ...request,
        monitorPid: process.pid,
        limit: sessionProcessLimit,
        protectedPaths,
      }),
    );
    const { stdout } = await task;
    return JSON.parse(stdout);
  }

  return {
    scan: (signal, id) => run<SessionProcessCandidate>('scan', { id }, signal),
    stop: (targets, signal) => run<SessionProcessResult>('stop', { targets }, signal),
  };
}
