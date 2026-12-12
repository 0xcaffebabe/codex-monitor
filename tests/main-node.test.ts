import { OverviewProgressCache } from '../server/workspaces/overview-progress.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { AuthStore } from '../server/auth.js';
import { configFromEnv } from '../server/config.js';
import { installAccountApi } from '../server/http/account-api.js';
import { installMainNodeRoutes } from '../server/http/main-node-routes.js';
import { MainNodeStore } from '../server/main-node.js';
import type { WorkspaceGateway } from '../server/workspaces/gateway.js';
import type { MainNodeSettings } from '../src/control-types.js';
import { projectId } from './control-fixture.js';
import { ids } from './fixture.js';

test('Main Node settings and submissions enforce administrator, current target and project membership', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'codex-main-node-'));
  const config = configFromEnv({ MONITOR_DATA_DIR: dataDir, HOST: '127.0.0.1' });
  const auth = new AuthStore(dataDir, config.sessionDays);
  const a = { workspaceId: 'dispatch-a', projectId };
  const b = { workspaceId: 'dispatch-b', projectId };
  const mainPath = (workspaceId: string) => '/projects/' + workspaceId;
  const workspaces = [a, b].map(({ workspaceId: id }) => ({
    id,
    name: id,
    online: true,
    createdAt: Date.now(),
    lastSeen: null,
    hostname: '',
    platform: '',
    resources: null,
  }));
  const writes: { workspaceId: string; route: string; body: object | undefined }[] = [];
  let enterDetail!: () => void;
  let releaseDetail!: () => void;
  const entered = new Promise<void>((resolve) => {
    enterDetail = resolve;
  });
  const released = new Promise<void>((resolve) => {
    releaseDetail = resolve;
  });
  let pauseDetail = false;
  let available = true;
  const gateway: Pick<WorkspaceGateway, 'list' | 'requestJson' | 'overviewProgress'> = {
    overviewProgress: new OverviewProgressCache(),
    list: () => workspaces,
    async requestJson(workspaceId, authorize, method, route, body) {
      assert.equal(authorize()?.user.role, 'admin');
      const workspace = workspaces.find(({ id }) => id === workspaceId);
      if (!workspace || !workspace.online) return { status: workspace ? 503 : 404, body: {} };
      if (route === '/api/control')
        return {
          status: 200,
          body: {
            available: true,
            projects: available
              ? [{ id: projectId, name: '调度项目', path: mainPath(workspaceId) }]
              : [],
          },
        };
      if (method === 'GET') {
        if (pauseDetail) {
          enterDetail();
          await released;
        }
        return {
          status: 200,
          body: { session: { cwd: route.includes(ids.modern) ? mainPath(workspaceId) : '/other' } },
        };
      }
      writes.push({ workspaceId, route, body });
      return { status: 201, body: { state: 'succeeded', threadId: ids.modern } };
    },
  };
  const app = express();
  installAccountApi(app, auth, config);
  installMainNodeRoutes(app, auth, gateway, new MainNodeStore(auth.db, gateway.list), {
    dispatches: () => [],
    waiting: () => new Map(),
  });
  const server = createServer(app);
  server.listen(0, config.host);
  await once(server, 'listening');
  try {
    const admin = auth.issue(await auth.setup('owner', randomUUID()), 'test');
    const viewerId = randomUUID();
    auth.db
      .prepare('INSERT INTO users VALUES (?,?,?,?,?)')
      .run(viewerId, 'observer', 'unused', 'viewer', Date.now());
    const viewer = auth.issue({ id: viewerId, username: 'observer', role: 'viewer' }, 'test');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/main-node`;
    const call = (method: string, route = '', body?: object, token = admin.token) =>
      fetch(base + route, {
        method,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      });
    const writeBody = { requestId: randomUUID(), prompt: 'fixture message' };

    assert.equal((await call('GET', '', undefined, '')).status, 401);
    assert.deepEqual(await (await call('GET')).json(), { target: null, workspace: null });
    assert.equal((await call('PUT', '', a, viewer.token)).status, 403);
    assert.equal((await call('PUT', '', { ...a, projectPath: '/untrusted' })).status, 400);
    assert.equal((await call('PUT', '', { ...a, projectId: randomUUID() })).status, 409);
    const initial = await call('PUT', '', a);
    assert.equal(initial.status, 200);
    const { target } = (await initial.json()) as MainNodeSettings;
    assert.equal(target?.projectPath, mainPath(a.workspaceId));
    const route = `/${target!.revision}/sessions`;
    assert.deepEqual(await (await call('GET', '', undefined, viewer.token)).json(), {
      target,
      workspace: workspaces[0],
    });
    assert.equal((await call('POST', route, writeBody, viewer.token)).status, 403);
    assert.equal((await call('DELETE', '', undefined, viewer.token)).status, 403);
    assert.equal((await call('POST', route + `/${ids.legacy}/messages`, writeBody)).status, 409);
    assert.equal(
      (await call('POST', route, { ...writeBody, projectId: randomUUID() })).status,
      201,
    );
    assert.deepEqual(writes, [
      { workspaceId: a.workspaceId, route: '/api/sessions', body: { ...writeBody, projectId } },
    ]);
    available = false;
    assert.equal((await call('POST', route, writeBody)).status, 409);
    available = true;
    workspaces[0]!.online = false;
    assert.equal((await call('POST', route, writeBody)).status, 503);
    workspaces[0]!.online = true;

    pauseDetail = true;
    const raced = call('POST', route + `/${ids.modern}/messages`, writeBody);
    await entered;
    assert.equal((await call('PUT', '', b)).status, 200);
    releaseDetail();
    assert.equal((await raced).status, 409);
    assert.equal((await call('POST', route, writeBody)).status, 409);
    assert.equal(writes.length, 1);
    assert.deepEqual(await (await call('DELETE')).json(), { target: null, workspace: null });
  } finally {
    releaseDetail();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    auth.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
