import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { createApp } from '../server/app.js';
import { MonitorClient } from '../server/client/connection.js';
import { requestGuard } from '../server/http/security.js';
import { createMacOSSessionProcesses } from '../server/macos-session-processes.js';
import { createMonitorServer } from '../server/server-app.js';
import { windowsSessionProcesses } from '../server/windows-session-processes.js';
import type { SessionProcessPreview, WorkspaceProcessPreview } from '../src/types.js';
import { FixtureDesktop } from './control-fixture.js';
import { fixture, ids } from './fixture.js';

const macOSSessionProcesses = createMacOSSessionProcesses();

async function startListener(t: TestContext, sessionId?: string, args: string[] = []) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const server = require('node:net').createServer();
      server.listen(0, '127.0.0.1', () => console.log(server.address().port));`,
      ...args,
    ],
    {
      env: {
        ...(process.platform === 'win32' && process.env),
        CODEX_THREAD_ID: sessionId,
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  const lines = createInterface({ input: child.stdout! });
  const port = await Promise.race([
    once(lines, 'line').then(([line]) => Number(line)),
    closed.then(() => {
      throw new Error('Fixture listener exited early');
    }),
  ]);
  return { child, pid: child.pid!, port, closed };
}

test(
  'process cleanup APIs require authorization and signed previews and group only ended in-scope sessions',
  {
    skip: !(windowsSessionProcesses ?? macOSSessionProcesses),
  },
  async (t) => {
    const data = fixture();
    let deviceAllowed = true;
    const service = createApp(
      { ...data.config, sessionScope: 'created' },
      {
        control: new FixtureDesktop(data),
        authorization: { device: async () => deviceAllowed, user: async () => true },
      },
    );
    const http = service.app.listen(0, '127.0.0.1');
    t.after(async () => {
      await new Promise<void>((resolve, reject) =>
        http.close((error) => (error ? reject(error) : resolve())),
      );
      await service.close();
      data.close();
      rmSync(data.root, { recursive: true, force: true });
    });
    await once(http, 'listening');
    const owner = await service.auth.setup('owner', 'process-cleanup-test-password!');
    const { token } = service.auth.issue(owner, 'fixture');
    const base = `http://127.0.0.1:${(http.address() as net.AddressInfo).port}/api/sessions`;
    const request = (id: string | undefined, body?: unknown, bearer = token) =>
      fetch(`${base}/${id ? id + '/processes' : 'process-cleanup'}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
      });

    assert.equal((await request(ids.modern, undefined, '')).status, 401);
    assert.equal((await request(ids.legacy)).status, 404);
    service.source.include(ids.modern);
    await service.source.refresh(true);
    assert.equal((await request(ids.modern)).status, 409);
    deviceAllowed = false;
    assert.equal((await request(ids.modern)).status, 403);
    deviceAllowed = true;
    assert.equal((await request(ids.modern, { pid: process.pid })).status, 400);

    const now = Math.floor(Date.now() / 1000);
    data.hist
      .prepare('UPDATE thread_turns SET status=?,completed_at=? WHERE thread_id=?')
      .run('completed', now, ids.modern);
    await service.source.refresh(true);
    const version = await service.source.version(ids.modern);
    const revision = createHash('sha256')
      .update(ids.modern)
      .update('\0')
      .update(version)
      .digest('hex');
    const response = await request(ids.modern, {
      revision,
      processes: [{ pid: process.pid, token: '134000000000000000.' + '0'.repeat(64) }],
    });
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /进程列表已失效/);

    service.source.include(ids.legacy);
    service.source.include(ids.archived);
    data.hist
      .prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?)')
      .run(ids.archived, 'running-turn', 1, 'inProgress', now, null);
    data.hist
      .prepare('UPDATE thread_turns SET status=? WHERE thread_id=?')
      .run('failed', ids.modern);
    await service.source.refresh(true);
    const failed = await startListener(t, ids.modern);
    const completed = await startListener(t, ids.legacy);
    const running = await startListener(t, ids.archived);
    const outsideScope = await startListener(t, ids.child);

    const scan = async () => {
      const result = await request(undefined);
      assert.equal(result.status, 200);
      const { groups, truncated }: WorkspaceProcessPreview = await result.json();
      assert.equal(truncated, false);
      assert.deepEqual(
        new Map(
          groups.map(({ session, processes }) => [
            session.id,
            [session.status, ...processes.map(({ pid }) => pid)],
          ]),
        ),
        new Map([
          [ids.modern, ['failed', failed.pid]],
          [ids.legacy, ['completed', completed.pid]],
        ]),
      );
      return groups.map(({ session, revision, processes }) => ({
        sessionId: session.id,
        revision,
        processes: processes.map(({ pid, token }) => ({ pid, token })),
      }));
    };
    const groups = await scan();
    data.hist
      .prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?)')
      .run(ids.modern, 'resumed-turn', 2, 'inProgress', now, null);
    assert.equal((await request(undefined, { groups })).status, 409);
    assert.equal(completed.child.exitCode, null);
    assert.equal(failed.child.exitCode, null);
    data.hist
      .prepare('DELETE FROM thread_turns WHERE thread_id=? AND turn_id=?')
      .run(ids.modern, 'resumed-turn');
    await service.source.refresh(true);

    const result = await request(undefined, { groups: await scan() });
    assert.equal(result.status, 200);
    assert.deepEqual(
      new Map(
        (await result.json()).results.map(({ pid, status }: { pid: number; status: string }) => [
          pid,
          status,
        ]),
      ),
      new Map([
        [failed.pid, 'stopped'],
        [completed.pid, 'stopped'],
      ]),
    );
    await Promise.all([failed.closed, completed.closed]);
    assert.equal(running.child.exitCode, null);
    assert.equal(outsideScope.child.exitCode, null);
  },
);

test(
  'Windows cleanup releases the fixture listener and skips mismatched session markers and creation times',
  {
    skip: !windowsSessionProcesses,
    timeout: 45000,
  },
  async (t) => {
    const id = randomUUID();
    const match = await startListener(t, id);
    const other = await startListener(t, randomUUID());
    const times = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Get-Process -Id ${match.pid},${other.pid} | ForEach-Object { Write-Output ('{0}:{1}' -f $_.Id, $_.StartTime.ToFileTimeUtc()) }`,
      ],
      { windowsHide: true, encoding: 'utf8', timeout: 10000 },
    )
      .trim()
      .split(/\r?\n/)
      .map((line) => line.split(':').map((field) => field.trim()))
      .reduce((times, [pid, time]) => times.set(Number(pid), time), new Map<number, string>());
    const matchTime = times.get(match.pid)!;
    const otherTime = times.get(other.pid)!;

    const adapter = windowsSessionProcesses!;
    assert.deepEqual(await adapter.scan(AbortSignal.timeout(18000), id), [
      { sessionId: id, pid: match.pid, identity: matchTime, name: 'node.exe' },
    ]);

    const signal = AbortSignal.timeout(18000);
    const skipped = await adapter.stop(
      [
        { sessionId: id, pid: match.pid, identity: String(BigInt(matchTime) - 1n) },
        { sessionId: id, pid: other.pid, identity: otherTime },
      ],
      signal,
    );
    assert.deepEqual(skipped, [
      { pid: match.pid, status: 'skipped' },
      { pid: other.pid, status: 'skipped' },
    ]);
    assert.equal(match.child.exitCode, null);
    assert.equal(other.child.exitCode, null);

    assert.deepEqual(
      await adapter.stop(
        [{ sessionId: id, pid: match.pid, identity: matchTime }],
        AbortSignal.timeout(18000),
      ),
      [{ pid: match.pid, status: 'stopped' }],
    );
    await match.closed;
    const listener = net.createServer().listen(match.port, '127.0.0.1');
    try {
      await once(listener, 'listening');
    } finally {
      listener.close();
    }
    assert.equal(other.child.exitCode, null);
  },
);

test(
  'macOS cleanup checks the environment marker, start time, PID version and protected executable',
  { skip: !macOSSessionProcesses, timeout: 15000 },
  async (t) => {
    const id = randomUUID();
    const otherId = randomUUID();
    const match = await startListener(t, id);
    const other = await startListener(t, otherId);
    const argumentOnly = await startListener(t, undefined, [`CODEX_THREAD_ID=${id}`]);
    const signal = AbortSignal.timeout(10000);
    const adapter = macOSSessionProcesses!;
    const matches = await adapter.scan(signal, id);
    assert.deepEqual(matches.map(({ pid }) => pid), [match.pid]);
    const target = matches[0];
    assert.match(target.identity, /^m[a-f0-9]{24}$/);
    const [otherTarget] = await adapter.scan(signal, otherId);
    assert.equal(otherTarget.pid, other.pid);

    const replaceHexDigit = (index: number) =>
      target.identity.slice(0, index) +
      (target.identity[index] === '0' ? '1' : '0') +
      target.identity.slice(index + 1);
    assert.deepEqual(
      await adapter.stop(
        [
          { ...target, identity: replaceHexDigit(16) },
          { ...target, identity: replaceHexDigit(24) },
          { ...otherTarget, sessionId: id },
        ],
        signal,
      ),
      [
        { pid: match.pid, status: 'skipped' },
        { pid: match.pid, status: 'skipped' },
        { pid: other.pid, status: 'skipped' },
      ],
    );

    const protectedAdapter = createMacOSSessionProcesses(process.execPath)!;
    assert.deepEqual(await protectedAdapter.scan(signal, id), []);
    assert.deepEqual(await protectedAdapter.stop([target], signal), [
      { pid: match.pid, status: 'skipped' },
    ]);
    assert.deepEqual(await adapter.stop([target], signal), [{ pid: match.pid, status: 'stopped' }]);
    await match.closed;
    const listener = net.createServer().listen(match.port, '127.0.0.1');
    try {
      await once(listener, 'listening');
    } finally {
      listener.close();
    }
    assert.equal(other.child.signalCode, null);
    assert.equal(argumentOnly.child.signalCode, null);
  },
);

test(
  'macOS Client advertises cleanup and terminates a confirmed session process over the workspace connection',
  { skip: !macOSSessionProcesses, timeout: 20000 },
  async (t) => {
    const data = fixture();
    const now = Math.floor(Date.now() / 1000);
    data.hist
      .prepare('UPDATE thread_turns SET status=?,completed_at=? WHERE thread_id=?')
      .run('completed', now, ids.modern);
    const service = createMonitorServer({ ...data.config, dataDir: path.join(data.root, 'server') });
    const http = createServer(service.app);
    service.gateway.attach(http, requestGuard(data.config));
    http.listen(0, '127.0.0.1');
    let client: MonitorClient | undefined;
    t.after(async () => {
      await client?.close();
      await service.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      data.close();
      rmSync(data.root, { recursive: true, force: true });
    });
    await once(http, 'listening');
    const base = `http://127.0.0.1:${(http.address() as net.AddressInfo).port}`;
    const owner = await service.auth.setup('owner', 'process-cleanup-test-password!');
    const { token } = service.auth.issue(owner, 'fixture');
    const registration = service.gateway.store.create('macOS fixture');
    let connected!: () => void;
    const ready = new Promise<void>((resolve) => {
      connected = resolve;
    });
    client = await MonitorClient.start({
      config: data.config,
      serverUrl: base,
      workspaceId: registration.workspace.id,
      key: registration.key,
      services: { control: new FixtureDesktop(data) },
      onStatus: (status) => {
        if (status === 'connected') connected();
      },
    });
    await ready;
    assert.equal(service.gateway.list()[0].workspaceProcessCleanup, true);
    const route = `${base}/api/workspaces/${registration.workspace.id}/sessions/${ids.modern}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const signal = AbortSignal.timeout(10000);
    const detail = await fetch(route, { headers, signal });
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).hasProcessCleanup, true);

    const target = await startListener(t, ids.modern);
    const response = await fetch(`${route}/processes`, { headers, signal });
    assert.equal(response.status, 200);
    const { revision, processes }: SessionProcessPreview = await response.json();
    assert.deepEqual(processes.map(({ pid }) => pid), [target.pid]);
    const result = await fetch(`${route}/processes`, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        revision,
        processes: processes.map(({ pid, token }) => ({ pid, token })),
      }),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { results: [{ pid: target.pid, status: 'stopped' }] });
    await target.closed;
  },
);
