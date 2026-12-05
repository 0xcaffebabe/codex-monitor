import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  SecureChannel,
  PROTOCOL_VERSION,
  connectionProof,
  frameSchema,
  workspacePath,
  type Frame,
} from '../server/transport/protocol.js';
import { WorkspaceStore } from '../server/workspaces/store.js';
import { AuthStore } from '../server/auth.js';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('Lark now frames allow only bounded, projected session reads', () => {
  const id = randomUUID();
  const request = (operation: object) =>
    frameSchema.safeParse({ type: 'lark-now-read', id, request: operation }).success;
  assert.ok(request({ kind: 'detail', sessionId: id }));
  assert.ok(request({ kind: 'list', offset: 0 }));
  assert.equal(request({ kind: 'detail', sessionId: '../../private.jsonl' }), false);
  assert.equal(request({ kind: 'detail', sessionId: id, path: '/api/sessions' }), false);
  assert.equal(request({ kind: 'list', offset: 0, limit: 500 }), false);
  assert.equal(request({ kind: 'list', offset: -1 }), false);
  const session = { id, title: '会话', project: '项目', updatedAt: 1, status: 'running' };
  const result = (value: object) =>
    frameSchema.safeParse({ type: 'lark-now-result', id, result: value }).success;
  assert.ok(result({ kind: 'detail', session, activity: [{ kind: 'assistant', timestamp: 1, text: '进行中' }] }));
  assert.equal(result({ kind: 'detail', session, activity: [{ kind: 'reasoning', timestamp: 1, text: 'private' }] }), false);
  assert.equal(result({ kind: 'detail', session, activity: [{ kind: 'tool', timestamp: 1, text: 'tool', output: 'raw' }] }), false);
  assert.equal(result({ kind: 'detail', session: { ...session, cwd: '/private' }, activity: [] }), false);
  assert.equal(result({ kind: 'list', sessions: Array(7).fill(session), total: 7 }), false);
});

test('Lark desktop channel frames are scoped to existing session replies', () => {
  const id = randomUUID();
  const accepts = (frame: object) => frameSchema.safeParse(frame).success;
  const read = { type: 'notification-reply-channel-read', id, sessionId: id };
  assert.ok(accepts(read));
  assert.equal(accepts({ ...read, sessionId: '../../other' }), false);
  assert.equal(accepts({ ...read, path: '/api/sessions' }), false);
  assert.ok(accepts({ type: 'notification-reply-channel-result', id, desktop: false }));
  assert.equal(accepts({ type: 'notification-reply-channel-result', id, desktop: 'true' }), false);
  const reply = {
    type: 'notification-reply', id, requestId: id, prompt: '继续',
    user: { id, username: 'owner', role: 'admin' },
  };
  assert.ok(accepts({ ...reply, sessionId: id }));
  assert.ok(accepts({ ...reply, sessionId: id, channel: 'desktop', nextTurn: true }));
  assert.equal(accepts({ ...reply, sessionId: id, channel: 'other' }), false);
  assert.equal(accepts({ ...reply, projectId: id, channel: 'desktop' }), false);
});

test('fixed AES-256-GCM keys encrypt both directions and reject tampering, replay and cross-connection frames', () => {
  const key = randomBytes(32).toString('base64url'),
    connectionId = randomBytes(32).toString('base64url');
  const proof = connectionProof(key, randomUUID());
  const server = new SecureChannel(key, connectionId, 'server', proof),
    client = new SecureChannel(key, connectionId, 'client', proof);
  const frame: Frame = { type: 'error', id: randomUUID(), message: 'private-prompt-不能明文出现' };
  const encrypted = server.encode(frame);
  assert.ok(!encrypted.includes(frame.message));
  assert.deepEqual(client.decode(encrypted), frame);
  assert.throws(() => client.decode(encrypted), /sequence/);
  const response = client.encode(frame);
  assert.deepEqual(server.decode(response), frame);
  assert.notEqual(JSON.parse(encrypted).iv, JSON.parse(response).iv);
  const next = server.encode(frame),
    tampered = JSON.parse(next);
  tampered.c = (tampered.c[0] === 'A' ? 'B' : 'A') + tampered.c.slice(1);
  assert.throws(() => client.decode(JSON.stringify(tampered)));
  assert.deepEqual(client.decode(next), frame, 'a failed tag cannot advance the receive sequence');
  assert.throws(() =>
    new SecureChannel(randomBytes(32).toString('base64url'), connectionId, 'client', proof).decode(
      encrypted,
    ),
  );
  assert.throws(() =>
    new SecureChannel(key, randomBytes(32).toString('base64url'), 'client', proof).decode(
      encrypted,
    ),
  );
  assert.throws(
    () => new SecureChannel(key, connectionId, 'server', proof).decode(encrypted),
    'direction reflection rejected',
  );
  const reconnected = new SecureChannel(
    key,
    randomBytes(32).toString('base64url'),
    'client',
    proof,
  );
  assert.throws(
    () => reconnected.decode(response),
    'the key remains fixed but connection-bound authentication changes',
  );
});

test('a recorded server channel cannot be replayed against a fresh client handshake', () => {
  const key = randomBytes(32).toString('base64url');
  const connectionId = randomBytes(32).toString('base64url');
  const workspace = randomUUID();
  const originalProof = connectionProof(key, workspace);
  const recorded = new SecureChannel(key, connectionId, 'server', originalProof).encode({
    type: 'welcome',
    version: PROTOCOL_VERSION,
    workspaceId: workspace,
  });
  // A fake server can repeat the cleartext connection ID, but not the fresh client's nonce.
  const replayed = new SecureChannel(key, connectionId, 'client', connectionProof(key, workspace));
  assert.throws(() => replayed.decode(recorded));
});

test('handshake authenticates without disclosing the local AES key and rejects expired or replayed proofs', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-crypto-')),
    auth = new AuthStore(root),
    store = new WorkspaceStore(auth.db);
  try {
    const { workspace, key } = store.create('client');
    const proof = connectionProof(key, workspace.id);
    assert.ok(!proof.includes(key));
    assert.equal(store.authenticate(workspace.id, proof), key);
    assert.equal(store.authenticate(workspace.id, proof), null);
    assert.equal(
      store.authenticate(workspace.id, connectionProof(key, workspace.id, Date.now() - 120000)),
      null,
    );
    assert.equal(
      store.authenticate(
        workspace.id,
        connectionProof(randomBytes(32).toString('base64url'), workspace.id),
      ),
      null,
    );
    const replacement = store.rotate(workspace.id)!;
    assert.notEqual(replacement, key);
    assert.equal(store.authenticate(workspace.id, connectionProof(key, workspace.id)), null);
    assert.equal(
      store.authenticate(workspace.id, connectionProof(replacement, workspace.id)),
      replacement,
    );
    assert.ok(!JSON.stringify(store.list()).includes(replacement));
    assert.ok(workspacePath('GET', '/api/sessions/1111/images/image?index=0'));
    for (const value of [
      '/api/auth/me',
      '/api/users',
      'http://localhost/api/sessions',
      '/api/sessions/../auth',
      '/api/sessions/%2e%2e/auth',
      '/api/sessions\\auth',
    ])
      assert.equal(workspacePath('GET', value), false, value);
  } finally {
    auth.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('existing token registrations migrate once to locally stored fixed AES keys', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-upgrade-')),
    auth = new AuthStore(root);
  try {
    auth.db
      .exec(`CREATE TABLE monitor_workspaces(id TEXT PRIMARY KEY,name TEXT NOT NULL,token_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,last_seen INTEGER,hostname TEXT,platform TEXT);
      INSERT INTO monitor_workspaces(id,name,token_hash,created_at) VALUES('local','原有本机工作空间','old-hash',1)`);
    const store = new WorkspaceStore(auth.db),
      key = store.key('local')!;
    assert.match(key, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(store.get('local')!.name, '原有本机工作空间');
    assert.equal(store.get('local')!.buildCommitAt, null);
    assert.equal(
      new WorkspaceStore(auth.db).key('local'),
      key,
      'restarting keeps the same AES key',
    );
    assert.equal(store.authenticate('local', connectionProof(key, 'local')), key);
    assert.ok(store.create('new client').key);
  } finally {
    auth.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace registrations load with the retired privacy work column present', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { workspace, key } = new WorkspaceStore(db).create('Windows client');
    db.exec(`ALTER TABLE monitor_workspaces ADD COLUMN privacy_work_enabled INTEGER NOT NULL DEFAULT 0;
      UPDATE monitor_workspaces SET privacy_work_enabled=1`);

    const store = new WorkspaceStore(db);
    store.recordConnection(workspace.id, 'windows', 'win32', 1);
    const saved = store.get(workspace.id)!;
    assert.equal(saved.name, workspace.name);
    assert.equal(saved.platform, 'win32');
    assert.equal(saved.buildCommitAt, 1);
    assert.equal('privacyWorkEnabled' in saved, false);
    assert.equal(store.key(workspace.id), key);
    assert.ok(store.create('new client').key);
  } finally {
    db.close();
  }
});
