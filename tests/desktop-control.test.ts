import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopControl } from '../server/desktop-control.js';
import { NativeDesktopControl } from '../server/native-control.js';
import { DesktopBridge } from '../server/desktop.js';
import { MacDesktopSessions } from '../server/macos-desktop-sessions.js';
import { NativeRpc } from '../server/native.js';

const options = { codexHome: '/unused/codex', activity: () => undefined };

for (const platform of ['win32', 'darwin'] as const) {
  test(`${platform} exposes native creation permissions and web approvals without a desktop context`, async (t) => {
    const calls: string[] = [];
    t.mock.method(NativeRpc.prototype, 'request', async (method: string) => {
      calls.push(method);
      return { data: [{ id: 'project', name: '项目', roots: [{ path: '/project' }] }] };
    });
    const control = createDesktopControl(options, { platform, env: {} });
    try {
      assert.ok(control instanceof NativeDesktopControl);
      assert.equal(control.contextRequired, false);
      assert.equal(control.creationPermissions, true);
      assert.equal(control.desktopCreation?.available, platform === 'darwin' ? true : undefined);
      assert.deepEqual(control.approvals?.list('thread'), []);
      assert.deepEqual(await control.projects(''), [
        { id: 'project', name: '项目', path: '/project' },
      ]);
      assert.deepEqual(calls, ['project/list']);
    } finally {
      control.close?.();
    }
  });

  test(`${platform} keeps an explicitly configured desktop tools pipe as a legacy option`, () => {
    const control = createDesktopControl(options, {
      platform,
      env: { MONITOR_CODEX_PIPE: 'explicit-tools-pipe' },
    });
    try {
      assert.equal(control.approvals, undefined);
      assert.equal(control.creationPermissions, undefined);
      assert.ok(control instanceof DesktopBridge);
    } finally {
      control.close?.();
    }
  });
}

test('other platforms keep their existing desktop bridge', () => {
  const control = createDesktopControl(options, { platform: 'linux', env: {} });
  try {
    assert.ok(control instanceof DesktopBridge);
  } finally {
    control.close?.();
  }
});

test('desktop creation is available without a configured receiver on macOS only', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const control = createDesktopControl(options, {
      platform,
      env: {},
    });
    try {
      assert.equal(control.desktopCreation?.available, platform === 'darwin' ? true : undefined);
    } finally {
      control.close?.();
    }
  }
});

test('macOS desktop creation forwards one verbatim first message and accepts it during the first turn', { timeout: 5000 }, async (t) => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'monitor-desktop-')));
  const sessions = path.join(home, 'sessions');
  const bundle = path.join(home, 'Fixture.app');
  const cli = path.join(bundle, 'Contents', 'Resources', 'codex');
  const relay = randomUUID();
  const child = randomUUID();
  const relayFile = path.join(sessions, 'rollout-' + relay + '.jsonl');
  const childFile = path.join(sessions, 'rollout-' + child + '.jsonl');
  const project = { id: randomUUID(), name: 'Fixture project', path: home };
  const prompt = '检查 <配置> & &lt; "引号"\n继续检查';
  const encode = (records: object[]) => records.map((record) => JSON.stringify(record)).join('\n') + '\n';
  const metadata = (id: string) => ({
    type: 'session_meta',
    timestamp: new Date().toISOString(),
    payload: { id, originator: 'Codex Desktop', cwd: home },
  });
  mkdirSync(sessions);
  mkdirSync(path.dirname(cli), { recursive: true });
  writeFileSync(cli, '');
  writeFileSync(relayFile, encode([metadata(relay)]));
  const db = new DatabaseSync(':memory:');
  const commands: string[][] = [];
  const control = new MacDesktopSessions(
    home,
    { MONITOR_CODEX_DESKTOP: bundle, MONITOR_CODEX_DESKTOP_RELAY_THREAD_ID: relay },
    {
      async request(method, params) {
        assert.equal(method, 'thread/read');
        const { threadId } = params as { threadId: string };
        assert.ok(threadId === relay || threadId === child);
        return { thread: { id: threadId, path: threadId === relay ? relayFile : childFile } };
      },
    },
    db,
    async (file, args) => {
      if (file === '/usr/bin/open') {
        commands.push([file, args.at(-1)!]);
        return;
      }
      assert.equal(file, cli);
      assert.deepEqual(args.slice(0, 3), ['queue', '--thread', relay]);
      commands.push(args.slice(0, 3));
      const instruction = args[3].slice('--message='.length);
      const { prompt: firstMessage, projectPath } = JSON.parse(instruction.split('\n').at(-1)!);
      assert.equal(projectPath, home);
      assert.equal(firstMessage, prompt);
      appendFileSync(relayFile, encode([
        { type: 'event_msg', payload: { type: 'task_started' } },
        { type: 'event_msg', payload: { type: 'user_message', message: instruction } },
        { type: 'response_item', payload: {
          type: 'function_call', name: 'create_thread', namespace: 'mcp__codex_app', call_id: 'create',
        } },
        { type: 'response_item', payload: {
          type: 'function_call_output', call_id: 'create',
          output: JSON.stringify({ threadId: child, hostId: 'local' }),
        } },
      ]));
      const escaped = firstMessage.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      writeFileSync(childFile, encode([
        metadata(child),
        { type: 'event_msg', payload: { type: 'task_started' } },
        { type: 'response_item', payload: {
          type: 'function_call_output', name: 'create_thread', namespace: 'codex_app',
          output: '<codex_delegation><source_thread_id>' + relay + '</source_thread_id>' +
            '<input>' + escaped + '</input></codex_delegation>',
        } },
      ]));
    },
  );
  t.after(() => {
    control.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const created: string[] = [];
  assert.deepEqual(await control.create(project, prompt, {}, undefined, (id) => created.push(id)), { threadId: child });
  assert.deepEqual(created, [child]);
  assert.equal(control.owns(child), true);
  assert.deepEqual(commands, [
    ['queue', '--thread', relay],
    ['/usr/bin/open', 'codex://threads/wake/' + relay],
    ['/usr/bin/open', 'codex://threads/' + child],
  ]);
});
