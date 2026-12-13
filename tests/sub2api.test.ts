import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createMonitorServer } from '../server/server-app.js';
import { sub2ApiOutputTps, sub2ApiResetCountdown } from '../src/features/usage/sub2api-format.js';
import {
  legacySub2ApiEndpointId,
  type Sub2ApiSettings,
  type Sub2ApiSummary,
} from '../src/sub2api-types.js';
import {
  sub2ApiAdminKey,
  sub2ApiFixture,
  sub2ApiGate,
  upstreamCredential,
} from './sub2api-fixture.js';

test('Sub2API output TPS uses raw generation milliseconds and preserves zero values', () => {
  const call = { outputTokens: 338, durationMs: 12600, firstTokenMs: 5930 };
  assert.equal(sub2ApiOutputTps(call), '50.7');
  assert.equal(sub2ApiOutputTps({ ...call, durationMs: 5934 }), '84500.0');
  assert.equal(sub2ApiOutputTps({ ...call, firstTokenMs: 0 }), '26.8');
  assert.equal(sub2ApiOutputTps({ ...call, outputTokens: 0 }), '0.0');
});

test('Sub2API output TPS never falls back to whole-request duration for missing or invalid data', () => {
  const call = { outputTokens: 338, durationMs: 12600, firstTokenMs: 5930 };
  for (const firstTokenMs of [null, -1, 12600, 12601, NaN]) {
    assert.equal(sub2ApiOutputTps({ ...call, firstTokenMs }), '–');
  }
  for (const durationMs of [null, -1, 0, Infinity]) {
    assert.equal(sub2ApiOutputTps({ ...call, durationMs }), '–');
  }
  for (const outputTokens of [-1, NaN, Infinity]) {
    assert.equal(sub2ApiOutputTps({ ...call, outputTokens }), '–');
  }
});

async function sub2ApiMonitor(t: TestContext, legacyBaseUrl?: string, legacySnapshot = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-sub2api-'));
  if (legacyBaseUrl) {
    const db = new DatabaseSync(path.join(root, 'monitor.sqlite'));
    try {
      db.exec(`CREATE TABLE sub2api_settings (
        id INTEGER PRIMARY KEY CHECK(id=1), base_url TEXT NOT NULL, admin_key TEXT NOT NULL
      )`);
      db.prepare('INSERT INTO sub2api_settings VALUES(1,?,?)').run(legacyBaseUrl, sub2ApiAdminKey);
      if (legacySnapshot) {
        db.exec(`
          CREATE TABLE sub2api_usage_snapshot (
            id INTEGER PRIMARY KEY REFERENCES sub2api_settings(id) ON DELETE CASCADE,
            generation TEXT NOT NULL, collected_at TEXT, collection_error TEXT
          );
          CREATE TABLE sub2api_usage_accounts (
            snapshot_id INTEGER NOT NULL DEFAULT 1 REFERENCES sub2api_usage_snapshot(id) ON DELETE CASCADE,
            account_type TEXT NOT NULL, account_id INTEGER NOT NULL, position INTEGER NOT NULL,
            search_name TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (account_type, account_id)
          );
          INSERT INTO sub2api_usage_snapshot VALUES (1, 'legacy-generation', '2026-11-20T08:00:00Z', 'legacy-error');
        `);
        db.prepare(
          'INSERT INTO sub2api_usage_accounts(account_type, account_id, position, search_name, payload) VALUES (?, ?, ?, ?, ?)',
        ).run(
          'oauth',
          41,
          0,
          'codex plus',
          JSON.stringify({
            id: 41,
            name: 'Codex Plus',
            platform: 'openai',
            quotas: [{ label: '5 小时', usedPercent: 72, resetsAt: '2026-11-20T13:00:00Z' }],
          }),
        );
      }
    } finally {
      db.close();
    }
  }
  const config = {
    mode: 'server',
    dataDir: root,
    codexHome: root,
    host: '127.0.0.1',
    port: 0,
    sessionDays: 90,
    pollMs: 60000,
    secure: false,
  } as const;
  const requests: string[] = [];
  let monitor: ReturnType<typeof createMonitorServer>;
  let server: ReturnType<typeof createServer> | undefined;
  let base: string;
  async function start() {
    monitor = createMonitorServer({ ...config, origins: [] });
    server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      monitor.app(req, res);
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return monitor;
  }
  async function stop() {
    if (!server) return;
    const http = server;
    server = undefined;
    await monitor.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
  const initial = await start();
  t.after(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
  });
  const owner = await initial.auth.setup('owner', 'sub2api-test-password');
  const headers = {
    Authorization: `Bearer ${initial.auth.issue(owner, 'test').token}`,
    'Content-Type': 'application/json',
  };
  const request = (route: string, options?: RequestInit) =>
    fetch(`${base}/api/sub2api/${route}`, { headers, ...options });
  const settings = async () => (await (await request('settings')).json()) as Sub2ApiSettings;
  const create = (name: string, baseUrl: string, adminKey: string) =>
    request('settings', { method: 'POST', body: JSON.stringify({ name, baseUrl, adminKey }) });
  const save = async (baseUrl: string, adminKey?: string) => {
    const saved = (await settings()).endpoints[0];
    return saved
      ? request(`settings/${saved.id}`, {
          method: 'PUT',
          body: JSON.stringify({ name: saved.name, baseUrl, adminKey }),
        })
      : create('测试端点', baseUrl, adminKey!);
  };
  const remove = async (id?: string) => {
    const target = id ?? (await settings()).endpoints[0].id;
    return request(`settings/${target}`, { method: 'DELETE' });
  };
  const summarize = async () => {
    const response = await request('summary');
    assert.equal(response.status, 200);
    return (await response.json()) as Sub2ApiSummary;
  };
  return {
    get auth() {
      return monitor.auth;
    },
    get base() {
      return base;
    },
    headers,
    request,
    requests,
    save,
    settings,
    create,
    remove,
    summarize,
    start,
    stop,
    refresh: () => request('refresh', { method: 'POST' }),
  };
}

async function until<T>(read: () => T | Promise<T>, condition: (value: T) => boolean) {
  const deadline = Date.now() + 5000;
  let result = await read();
  while (!condition(result) && Date.now() < deadline) {
    await delay(10);
    result = await read();
  }
  assert.ok(condition(result), `Condition not met: ${JSON.stringify(result)}`);
  return result;
}

test('Sub2API countdown distinguishes unknown, expired and future resets', () => {
  const now = Date.parse('2026-11-20T08:00:00Z');
  for (const invalid of [undefined, null, 0, -1, NaN, Infinity]) {
    assert.equal(sub2ApiResetCountdown(invalid, now), '–');
  }
  assert.equal(sub2ApiResetCountdown(now - 1, now), '现在');
  assert.equal(sub2ApiResetCountdown(now, now), '现在');
  assert.equal(sub2ApiResetCountdown(now + 1, now), '1m');
  assert.equal(sub2ApiResetCountdown(now + 75 * 60_000, now), '1h 15m');
  assert.equal(sub2ApiResetCountdown(now + 157 * 3600_000, now), '6d 13h');
});

test('Sub2API pairs each maximum with its reset and breaks ties by the earliest valid instant', async (t) => {
  const upstream = await sub2ApiFixture();
  t.after(() => upstream.close());
  const monitor = await sub2ApiMonitor(t);
  const early = '2026-11-20T17:00:00.123456789+08:00';
  const late = '2026-11-20T12:00:00Z';
  upstream.behavior.resets.set(41, { fiveHour: late, sevenDay: early });
  upstream.behavior.resets.set(46, { fiveHour: early, sevenDay: late });
  upstream.behavior.resets.set(43, { fiveHour: '2026-11-20T08:00:00Z' });
  await monitor.save(upstream.baseUrl, sub2ApiAdminKey);
  const initial = await until(monitor.summarize, (summary) => !!summary.endpoints[0]?.collectedAt);
  assert.deepEqual(initial.highest.resetAtMs, {
    fiveHour: Date.parse(late),
    sevenDay: Date.parse(late),
  });
  assert.equal(
    initial.accounts.find(({ id }) => id === 46)?.resetAtMs.fiveHour,
    Date.parse('2026-11-20T09:00:00.123Z'),
  );
  assert.equal(initial.accounts.find(({ id }) => id === 43)?.resetAtMs.sevenDay, null);

  upstream.behavior.fiveHour = 0;
  await monitor.refresh();
  assert.equal((await monitor.summarize()).highest.resetAtMs.fiveHour, Date.parse(early));
  upstream.behavior.resets.set(46, { fiveHour: 1234567890, sevenDay: '2026-02-30T00:00:00Z' });
  await monitor.refresh();
  const invalid = await monitor.summarize();
  assert.deepEqual(invalid.highest, {
    fiveHour: 0,
    sevenDay: 54,
    resetAtMs: { fiveHour: Date.parse(late), sevenDay: null },
  });
  assert.equal(invalid.accounts.find(({ id }) => id === 46)?.fiveHour, 0);
  upstream.behavior.resets.set(41, { fiveHour: '2026-11-20T12:00:00', sevenDay: null });
  await monitor.refresh();
  assert.equal((await monitor.summarize()).highest.resetAtMs.fiveHour, null);
});

test('Sub2API admin usage reads one cached subscription snapshot and queries keys and calls live', async (t) => {
  const upstream = await sub2ApiFixture({ extraAccounts: 10, creditVariants: true });
  const first = sub2ApiGate();
  upstream.behavior.holdAccounts = first.promise;
  t.after(async () => {
    first.resolve();
    await upstream.close();
  });
  const monitor = await sub2ApiMonitor(t);
  const { base, headers, request, save } = monitor;
  await fetch(`${base}/api/users`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ username: 'viewer', password: 'sub2api-viewer-password' }),
  });
  const viewer = await monitor.auth.login('viewer', 'sub2api-viewer-password');
  assert.ok(viewer);
  const viewerHeaders = { Authorization: `Bearer ${monitor.auth.issue(viewer, 'test').token}` };
  const range = 'startDate=2026-11-18&endDate=2026-11-20&timezone=Asia%2FHong_Kong';

  for (const route of [
    'settings',
    'summary',
    'accounts',
    'account-credits?accountId=41',
    'account-details?accountId=41&platform=openai',
    `keys?${range}`,
    `calls?${range}`,
  ]) {
    assert.equal((await request(route, { headers: {} })).status, 401);
    assert.equal((await request(route, { headers: viewerHeaders })).status, 403);
  }
  assert.equal((await request('refresh', { method: 'POST', headers: {} })).status, 401);
  assert.equal((await request('refresh', { method: 'POST', headers: viewerHeaders })).status, 403);
  assert.equal((await monitor.refresh()).status, 409);
  assert.equal((await monitor.summarize()).endpoints.length, 0);
  assert.equal((await request('accounts')).status, 409);
  assert.equal((await request('account-details?accountId=41&platform=openai')).status, 409);
  assert.equal((await request(`calls?${range}`)).status, 409);
  assert.equal((await save('file:///etc/passwd', sub2ApiAdminKey)).status, 400);
  assert.equal(upstream.calls.length, 0);
  const config = await save(`${upstream.baseUrl}/api/v1/`, sub2ApiAdminKey);
  assert.equal(config.status, 200);
  const {
    endpoints: [endpoint],
  } = (await config.json()) as Sub2ApiSettings;
  assert.deepEqual(Object.keys(endpoint).sort(), ['baseUrl', 'id', 'name', 'version']);
  assert.equal(endpoint.baseUrl, upstream.baseUrl);
  assert.deepEqual(await monitor.settings(), { endpoints: [endpoint] });
  assert.equal((await save(upstream.baseUrl)).status, 200);
  assert.equal((await save(`${upstream.baseUrl}/different`)).status, 400);
  assert.equal((await request('accounts?type=apikey')).status, 400);
  assert.equal((await request('account-details?accountId=41&platform=gemini')).status, 400);
  assert.equal((await request(`calls?${range}&apiKey=CI&userId=0`)).status, 400);
  assert.equal((await request(`calls?${range}&requestType=unsupported`)).status, 400);
  assert.equal(
    (await request('calls?startDate=2026-11-20&endDate=2026-11-19&timezone=Asia%2FHong_Kong'))
      .status,
    400,
  );
  await until(
    () => upstream.calls.length,
    (count) => count === 1,
  );
  assert.deepEqual(await (await request('accounts?page=2&search=Codex')).json(), {
    items: [],
    total: 0,
    pageSize: 10,
    collectedAt: null,
    collectionError: null,
  });
  assert.deepEqual(await (await request('account-details?accountId=41&platform=openai')).json(), {
    credits: null,
    resetCredits: null,
  });
  assert.deepEqual(await (await request('account-credits?accountId=41')).json(), null);
  assert.deepEqual(await monitor.summarize(), {
    endpoints: [{ id: endpoint.id, name: endpoint.name, collectedAt: null, collectionError: null }],
    highestEndpointIds: { fiveHour: null, sevenDay: null },
    highest: { fiveHour: null, sevenDay: null, resetAtMs: { fiveHour: null, sevenDay: null } },
    accounts: [],
  });
  assert.equal(upstream.calls.length, 1);
  const refreshes = () =>
    monitor.requests.filter((line) => line === 'POST /api/sub2api/refresh').length;
  const beforeRefresh = refreshes();
  const overlapping = Promise.all([monitor.refresh(), monitor.refresh()]);
  await until(refreshes, (count) => count === beforeRefresh + 2);
  assert.equal(upstream.calls.length, 1);
  first.resolve();
  for (const result of await overlapping) assert.equal(result.status, 204);
  assert.deepEqual(
    upstream.calls
      .filter(({ path }) => path === '/accounts')
      .map(({ query }) => [query.get('type'), query.get('page'), query.get('search')]),
    [
      ['oauth', '1', ''],
      ['oauth', '2', ''],
      ['setup-token', '1', ''],
    ],
  );
  const cachedCallCount = upstream.calls.length;

  const accounts = await request('accounts');
  assert.equal(accounts.status, 200);
  const accountData = await accounts.text();
  assert.ok(!accountData.includes(upstreamCredential));
  const { items: accountItems, total: accountTotal, collectedAt } = JSON.parse(accountData);
  assert.equal(accountTotal, 15);
  assert.ok(Number.isFinite(Date.parse(collectedAt)));
  assert.equal(accountItems[0].quotas[0].usedPercent, 18.5);
  assert.equal(accountItems[0].quotas[1].usedPercent, 0);
  assert.equal(accountItems[1].quotaUnavailable, true);
  assert.equal(accountItems[0].details.credits.balance, '1250.50');
  const summary = await monitor.summarize();
  assert.equal(summary.endpoints[0]?.collectedAt, collectedAt);
  assert.equal(summary.accounts.length, 16);
  assert.deepEqual(summary.highest, {
    fiveHour: 18.5,
    sevenDay: 54,
    resetAtMs: {
      fiveHour: Date.parse('2026-11-20T13:00:00Z'),
      sevenDay: Date.parse('2026-11-24T04:00:00Z'),
    },
  });
  assert.deepEqual(await monitor.summarize(), summary);
  const pageTwo = await (await request('accounts?page=2')).json();
  assert.equal(pageTwo.items.length, 5);
  assert.equal(pageTwo.items.at(-1).name, 'Gemini subscription 10');
  assert.deepEqual(
    upstream.calls.slice(0, 2).map(({ method, path }) => [method, path]),
    [
      ['GET', '/accounts'],
      ['POST', '/accounts/usage/batch'],
    ],
  );
  assert.equal(
    (await (await request('accounts?type=setup-token')).json()).items[0].quotas[0].usedPercent,
    null,
  );
  assert.equal(
    (await (await request('accounts?search=cOdEx%20pLuS')).json()).items[0].quotas[0].usedPercent,
    18.5,
  );

  const credits = (accountId: number) => request(`account-credits?accountId=${accountId}`);
  assert.equal((await credits(0)).status, 400);
  for (const [accountId, expected] of [
    [41, { balance: '1250.50', hasCredits: true, unlimited: false }],
    [42, { balance: '0', hasCredits: false, unlimited: false }],
    [44, { balance: null, hasCredits: true, unlimited: true }],
    [45, null],
  ] as const) {
    const result = await credits(accountId);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), expected);
  }

  for (const [accountId, platform, expected] of [
    [
      41,
      'openai',
      {
        credits: { balance: '1250.50', hasCredits: true, unlimited: false },
        resetCredits: {
          available: 2,
          remaining: null,
          expirations: ['2026-12-01T20:00:00+08:00', '2027-01-02T12:00:00Z'],
        },
      },
    ],
    [
      42,
      'openai',
      {
        credits: { balance: '0', hasCredits: false, unlimited: false },
        resetCredits: { available: 0, remaining: null, expirations: [] },
      },
    ],
    [
      44,
      'openai',
      { credits: { balance: null, hasCredits: true, unlimited: true }, resetCredits: null },
    ],
    [
      45,
      'openai',
      { credits: null, resetCredits: { available: 5, remaining: null, expirations: [] } },
    ],
    [
      46,
      'anthropic',
      {
        credits: null,
        resetCredits: {
          available: 1,
          remaining: 3,
          expirations: ['2026-12-02T12:00:00Z', '2026-12-05T12:00:00Z'],
        },
      },
    ],
  ] as const) {
    const result = await request(`account-details?accountId=${accountId}&platform=${platform}`);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), expected);
  }
  assert.equal(upstream.calls.length, cachedCallCount);
  const payloads = monitor.auth.db.prepare('SELECT payload FROM sub2api_usage_accounts').all();
  assert.ok(!JSON.stringify(payloads).includes(upstreamCredential));

  upstream.behavior.legacyBatch = true;
  upstream.behavior.rejectCredits = true;
  upstream.behavior.fiveHour = 27;
  assert.equal((await monitor.refresh()).status, 204);
  assert.equal((await monitor.summarize()).highest.fiveHour, 27);
  assert.ok(
    upstream.calls.slice(cachedCallCount).some(({ path }) => path === '/accounts/41/usage'),
  );
  const retained = (await (await request('accounts?search=Plus')).json()).items[0];
  assert.equal(retained.details.credits.balance, '1250.50');
  assert.match(retained.detailsError, /读取权限/);
  assert.deepEqual(await (await credits(41)).json(), retained.details.credits);

  const keys = await request(`keys?${range}`);
  assert.equal(keys.status, 200);
  const keyData = await keys.text();
  assert.ok(!keyData.includes(upstreamCredential));
  assert.deepEqual(JSON.parse(keyData).items[0], {
    id: 7,
    name: 'CI runner',
    requests: 9,
    tokens: 1000,
    actualCost: 0.1234,
  });
  const trend = upstream.calls.find(({ path }) => path === '/dashboard/api-keys-trend')!;
  assert.equal(trend.query.get('start_date'), '2026-11-18');
  assert.equal(trend.query.get('end_date'), '2026-11-20');
  assert.equal(trend.query.get('timezone'), 'Asia/Hong_Kong');
  const inactive = await (await request(`keys?${range}&search=%2399`)).json();
  assert.deepEqual(inactive.items, [{ id: 99, name: '', requests: 0, tokens: 0, actualCost: 0 }]);
  upstream.behavior.rejectCost = true;
  const partial = await (await request(`keys?${range}`)).json();
  assert.equal(partial.items[0].tokens, 1000);
  assert.equal(partial.items[0].actualCost, null);
  assert.match(partial.warning, /读取权限/);

  const records = await request(
    `calls?${range}&apiKey=CI%20runner&model=gpt-6.2-sol&userId=1&accountId=41&groupId=3&requestType=stream&billingMode=token&billingType=0`,
  );
  assert.equal(records.status, 200);
  const recordsJson = await records.text();
  assert.ok(!recordsJson.includes(upstreamCredential));
  const { items: callItems, total } = JSON.parse(recordsJson);
  assert.equal(total, 10);
  assert.deepEqual(callItems[0], {
    id: 110,
    createdAt: '2026-11-20T14:06:24+08:00',
    user: { id: 1, name: 'dev@example.test' },
    apiKey: { id: 7, name: 'CI runner' },
    account: { id: 41, name: 'Codex Plus' },
    group: { id: 3, name: 'Development' },
    model: 'gpt-6.2-sol',
    upstreamModel: 'gpt-6.1-sol',
    inboundEndpoint: '/v1/responses',
    upstreamEndpoint: '/v1/responses',
    requestType: 'stream',
    billingMode: 'token',
    billingType: 0,
    inputTokens: 12439,
    outputTokens: 186,
    cacheReadTokens: 82400,
    cacheCreationTokens: 512,
    actualCost: 0.034981,
    durationMs: 5770,
    firstTokenMs: 2480,
    ipAddress: '192.0.2.21',
  });
  const [lookup, list] = upstream.calls.slice(-2);
  assert.equal(lookup.path, '/usage/search-api-keys');
  assert.equal(lookup.query.get('q'), 'CI runner');
  assert.deepEqual(Object.fromEntries(list.query), {
    page: '1',
    page_size: '10',
    start_date: '2026-11-18',
    end_date: '2026-11-20',
    timezone: 'Asia/Hong_Kong',
    sort_by: 'created_at',
    sort_order: 'desc',
    api_key_id: '7',
    user_id: '1',
    account_id: '41',
    group_id: '3',
    model: 'gpt-6.2-sol',
    request_type: 'stream',
    billing_mode: 'token',
    billing_type: '0',
  });
  const page2 = await (await request(`calls?${range}&page=2`)).json();
  assert.equal(upstream.calls.at(-1)?.query.get('page'), '2');
  assert.equal(page2.total, 11);
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0].account, null);
  assert.equal(page2.items[0].requestType, 'sync');
  assert.equal(page2.items[0].actualCost, 0);
  const beforeId = upstream.calls.length;
  const byId = await (await request(`calls?${range}&apiKey=%238`)).json();
  assert.equal(byId.items[0].apiKey.name, 'Editor');
  assert.equal(upstream.calls.length, beforeId + 1);
  const ambiguous = await (await request(`calls?${range}&apiKey=CI`)).json();
  assert.match(ambiguous.warning, /多个 API Key/);
  assert.equal(upstream.calls.at(-1)?.path, '/usage/search-api-keys');

  const last = await monitor.summarize();
  upstream.behavior.redirect = true;
  assert.equal((await monitor.refresh()).status, 204);
  const redirected = await monitor.summarize();
  assert.equal(redirected.endpoints[0]?.collectedAt, last.endpoints[0]?.collectedAt);
  assert.deepEqual(redirected.accounts, last.accounts);
  assert.match(redirected.endpoints[0]?.collectionError ?? '', /无法连接/);
  assert.ok(!upstream.calls.some(({ path }) => path === '/unexpected-redirect'));
  await save(upstream.baseUrl, 'wrong-key');
  const unauthorized = await until(
    monitor.summarize,
    (snapshot) => !!snapshot.endpoints[0]?.collectionError,
  );
  assert.match(unauthorized.endpoints[0]?.collectionError ?? '', /管理员 Key 无效/);
  assert.equal(unauthorized.endpoints[0]?.collectedAt, null);
  assert.deepEqual(unauthorized.accounts, []);
  assert.equal((await fetch(`${base}/api/auth/me`, { headers })).status, 200);
  assert.deepEqual(await (await monitor.remove()).json(), { endpoints: [] });
});

test('Sub2API collects at startup and every five minutes, and preserves SQLite through failures and shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const upstream = await sub2ApiFixture();
  const startup = sub2ApiGate();
  const closing = sub2ApiGate();
  t.after(async () => {
    startup.resolve();
    closing.resolve();
    await upstream.close();
  });
  const monitor = await sub2ApiMonitor(t, upstream.baseUrl);
  const [legacy] = (await monitor.settings()).endpoints;
  assert.equal(legacy.id, legacySub2ApiEndpointId);
  assert.equal(legacy.name, '默认端点');
  assert.equal(legacy.baseUrl, upstream.baseUrl);
  const initial = await until(
    monitor.summarize,
    (snapshot) => !!snapshot.endpoints[0]?.collectedAt,
  );
  const initialCalls = upstream.calls.length;
  upstream.behavior.fiveHour = 30;
  t.mock.timers.tick(5 * 60_000 - 1);
  assert.deepEqual(await monitor.summarize(), initial);
  assert.equal(upstream.calls.length, initialCalls);
  t.mock.timers.tick(1);
  const scheduled = await until(monitor.summarize, (snapshot) => snapshot.highest.fiveHour === 30);
  assert.ok(
    Date.parse(scheduled.endpoints[0]?.collectedAt!) >=
      Date.parse(initial.endpoints[0]?.collectedAt!),
  );

  await monitor.stop();
  const stoppedCalls = upstream.calls.length;
  t.mock.timers.tick(5 * 60_000);
  assert.equal(upstream.calls.length, stoppedCalls);
  upstream.behavior.holdAccounts = startup.promise;
  upstream.behavior.fiveHour = 60;
  await monitor.start();
  await until(
    () => upstream.calls.length,
    (count) => count === stoppedCalls + 1,
  );
  assert.deepEqual(await monitor.summarize(), scheduled);
  assert.equal(
    (await (await monitor.request('account-credits?accountId=41')).json()).balance,
    '1250.50',
  );
  assert.equal(upstream.calls.length, stoppedCalls + 1);
  upstream.behavior.holdAccounts = undefined;
  startup.resolve();
  const restarted = await until(monitor.summarize, (snapshot) => snapshot.highest.fiveHour === 60);

  upstream.behavior.failBatch = true;
  t.mock.timers.tick(5 * 60_000);
  const failed = await until(
    monitor.summarize,
    (snapshot) => !!snapshot.endpoints[0]?.collectionError,
  );
  assert.match(failed.endpoints[0]?.collectionError ?? '', /503/);
  assert.deepEqual(
    {
      ...failed,
      endpoints: failed.endpoints.map((endpoint) => ({ ...endpoint, collectionError: null })),
    },
    restarted,
  );
  const accounts = await (await monitor.request('accounts')).json();
  assert.equal(accounts.collectedAt, restarted.endpoints[0]?.collectedAt);
  assert.equal(accounts.items[0].quotas[0].usedPercent, 60);
  assert.equal(accounts.items[0].details.credits.balance, '1250.50');

  upstream.behavior.failBatch = false;
  upstream.behavior.holdAccounts = closing.promise;
  const beforeClosing = upstream.calls.length;
  t.mock.timers.tick(5 * 60_000);
  await until(
    () => upstream.calls.length,
    (count) => count === beforeClosing + 1,
  );
  t.mock.timers.tick(5 * 60_000);
  assert.deepEqual(await monitor.summarize(), failed);
  assert.equal(upstream.calls.length, beforeClosing + 1);
  // Shutdown finishes while the mock upstream is still holding the request.
  await monitor.stop();
  t.mock.timers.tick(5 * 60_000);
  assert.equal(upstream.calls.length, beforeClosing + 1);
});

test('Sub2API never publishes data from a superseded configuration', async (t) => {
  const upstream = await sub2ApiFixture();
  const replacement = await sub2ApiFixture();
  const old = sub2ApiGate();
  const next = sub2ApiGate();
  const removed = sub2ApiGate();
  t.after(async () => {
    old.resolve();
    next.resolve();
    removed.resolve();
    await Promise.all([upstream.close(), replacement.close()]);
  });
  const monitor = await sub2ApiMonitor(t);
  assert.equal((await monitor.save(upstream.baseUrl, sub2ApiAdminKey)).status, 200);
  await until(monitor.summarize, (snapshot) => !!snapshot.endpoints[0]?.collectedAt);
  upstream.behavior.holdAccounts = old.promise;
  upstream.behavior.accountName = 'Superseded subscription';
  const before = upstream.calls.length;
  const pending = monitor.refresh();
  await until(
    () => upstream.calls.length,
    (count) => count === before + 1,
  );

  replacement.behavior.holdAccounts = next.promise;
  replacement.behavior.accountName = 'New subscription';
  assert.equal((await monitor.save(replacement.baseUrl, sub2ApiAdminKey)).status, 200);
  await until(
    () => replacement.calls.length,
    (count) => count === 1,
  );
  old.resolve();
  assert.equal((await pending).status, 204);
  assert.deepEqual((await monitor.summarize()).accounts, []);
  assert.deepEqual(
    await (await monitor.request('account-details?accountId=41&platform=openai')).json(),
    {
      credits: null,
      resetCredits: null,
    },
  );
  replacement.behavior.holdAccounts = undefined;
  next.resolve();
  const current = await until(
    monitor.summarize,
    (snapshot) => !!snapshot.endpoints[0]?.collectedAt,
  );
  assert.equal(current.accounts[0].name, 'New subscription');

  const beforeRemoval = replacement.calls.length;
  replacement.behavior.holdAccounts = removed.promise;
  const last = monitor.refresh();
  await until(
    () => replacement.calls.length,
    (count) => count === beforeRemoval + 1,
  );
  assert.equal((await monitor.remove()).status, 200);
  removed.resolve();
  assert.equal((await last).status, 204);
  assert.equal((await monitor.summarize()).endpoints.length, 0);
  assert.equal((await monitor.request('accounts')).status, 409);
  assert.equal(
    monitor.auth.db.prepare('SELECT count(*) AS n FROM sub2api_usage_accounts').get()?.n,
    0,
  );
});

test('Sub2API migrates the SQLite snapshot and isolates overlapping endpoint IDs and failures', async (t) => {
  const primary = await sub2ApiFixture();
  const otherKey = 'other-fixture-admin-key';
  const secondary = await sub2ApiFixture({ adminKey: otherKey });
  const hold = sub2ApiGate();
  t.after(async () => {
    hold.resolve();
    await Promise.all([primary.close(), secondary.close()]);
  });
  primary.behavior.holdAccounts = hold.promise;
  primary.behavior.sevenDay = 71;
  secondary.behavior.fiveHour = 36;
  secondary.behavior.balance = '20.25';
  secondary.behavior.keyRequests = 12;
  secondary.behavior.model = 'secondary-model';
  const monitor = await sub2ApiMonitor(t, primary.baseUrl, true);
  const { request, settings, create, summarize, remove } = monitor;
  const legacy = legacySub2ApiEndpointId;
  assert.deepEqual((await summarize()).endpoints, [
    {
      id: legacy,
      name: '默认端点',
      collectedAt: '2026-11-20T08:00:00Z',
      collectionError: 'legacy-error',
    },
  ]);
  assert.equal((await summarize()).highest.fiveHour, 72);
  assert.equal((await create('默认端点', secondary.baseUrl, otherKey)).status, 409);
  assert.equal((await create('第二端点', secondary.baseUrl, otherKey)).status, 200);
  const [first, second] = (await settings()).endpoints;
  assert.equal(first.id, legacy);
  assert.equal((await request('accounts')).status, 400);
  await until(summarize, (summary) => !!summary.endpoints[1]?.collectedAt);
  assert.equal((await summarize()).highest.fiveHour, 72);

  primary.behavior.holdAccounts = undefined;
  hold.resolve();
  await until(summarize, (summary) => summary.endpoints[0]?.collectionError === null);
  const beforeFailure = await summarize();
  assert.deepEqual(
    beforeFailure.accounts
      .filter(({ id }) => id === 41)
      .map(({ endpointId, name, fiveHour }) => ({ endpointId, name, fiveHour })),
    [
      { endpointId: first.id, name: 'Codex Plus', fiveHour: 18.5 },
      { endpointId: second.id, name: 'Codex Plus', fiveHour: 36 },
    ],
  );
  assert.deepEqual(beforeFailure.highestEndpointIds, { fiveHour: second.id, sevenDay: first.id });

  const range = 'startDate=2026-11-18&endDate=2026-11-20&timezone=Asia%2FHong_Kong';
  for (const [endpoint, balance, keyRequests, model, percent] of [
    [first, '1250.50', 9, 'gpt-6.2-sol', 18.5],
    [second, '20.25', 17, 'secondary-model', 36],
  ] as const) {
    const query = (path: string, params: string) =>
      request(`${path}?endpointId=${endpoint.id}&${params}`).then((res) => res.json());
    assert.equal((await query('accounts', 'search=Plus')).items[0].quotas[0].usedPercent, percent);
    assert.equal(
      (await query('account-details', 'accountId=41&platform=openai')).credits.balance,
      balance,
    );
    assert.equal((await query('keys', range)).items[0].requests, keyRequests);
    assert.equal((await query('calls', range)).items[0].model, model);
  }

  primary.behavior.failBatch = true;
  secondary.behavior.fiveHour = 83;
  const refresh = (id: string) => request(`refresh?endpointId=${id}`, { method: 'POST' });
  assert.equal((await refresh(first.id)).status, 204);
  const failed = await summarize();
  assert.match(failed.endpoints[0].collectionError!, /503/);
  assert.equal(failed.endpoints[0].collectedAt, beforeFailure.endpoints[0].collectedAt);
  assert.deepEqual(failed.endpoints[1], beforeFailure.endpoints[1]);
  assert.deepEqual(failed.accounts, beforeFailure.accounts);
  assert.equal((await refresh(second.id)).status, 204);
  assert.equal((await summarize()).highest.fiveHour, 83);

  await monitor.stop();
  primary.behavior.holdAccounts = hold.promise;
  await monitor.start();
  assert.deepEqual((await settings()).endpoints, [first, second]);
  assert.equal(
    (
      await request(`account-credits?endpointId=${second.id}&accountId=41`).then((res) =>
        res.json(),
      )
    ).balance,
    '20.25',
  );
  assert.equal((await remove(first.id)).status, 200);
  assert.equal((await request(`accounts?endpointId=${first.id}`)).status, 404);
  assert.deepEqual((await settings()).endpoints, [second]);
});
