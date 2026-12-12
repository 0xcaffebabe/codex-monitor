import { expect, test } from './monitor.js';
import { WebSocket } from 'ws';

test('workspace latency starts all probes together even when HTTP slots would queue slow clients', async ({
  signedIn: { browserPage: page }, monitor,
}) => {
  test.setTimeout(45000);
  for (let index = 1; index < 10; index++) await monitor.addWorkspace(`节点${index}`, '回包测试');
  await page.reload();
  await page.getByRole('button', { name: '管理工作空间' }).click();
  const dialog = page.getByRole('dialog', { name: '管理工作空间' });
  const rows = dialog.getByRole('button', { name: /服务端 ↔ 客户端/ });
  await expect(rows).toHaveCount(10);
  const original = WebSocket.prototype.pong;
  const arrivals: number[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  WebSocket.prototype.pong = function (payload, mask, callback) {
    if (!payload?.length) return original.call(this, payload, mask, callback);
    arrivals.push(performance.now());
    const delay = arrivals.length === 2 ? 0 : arrivals.length === 11 ? 6100 : 4300;
    timers.add(setTimeout(() => original.call(this, payload, mask, callback), delay));
  };
  try {
    await rows.last().click();
    await expect(rows.last()).toContainText(/4\d{3} ms/);
    await dialog.getByRole('button', { name: '测量延迟' }).click();
    await expect(rows.filter({ hasText: '测量中' })).toHaveCount(9, { timeout: 3000 });
    await expect(rows.filter({ hasText: 'WS 等待超过 5 秒' })).toHaveCount(1);
    await expect(dialog.getByRole('button', { name: '全部重测' })).toBeEnabled({ timeout: 15000 });
    console.log('Batch ping arrivals (ms)', arrivals.slice(1).map((at) => Math.round(at - arrivals[1])));
    expect(arrivals).toHaveLength(11);
    expect(arrivals[10] - arrivals[1]).toBeLessThan(2000);
    await expect(rows.filter({ hasText: /4\d{3} ms/ })).toHaveCount(8);
    await expect(rows.filter({ hasText: /6\d{3} ms（迟到）/ })).toHaveCount(1);
  } finally {
    WebSocket.prototype.pong = original;
    for (const timer of timers) clearTimeout(timer);
  }
});

test('workspace latency separates HTTP entry timeout from missing streamed results and WS timeout', async ({
  signedIn: { browserPage: page },
}) => {
  await page.getByRole('button', { name: '管理工作空间' }).click();
  const dialog = page.getByRole('dialog', { name: '管理工作空间' });
  const local = dialog.getByRole('button', { name: /服务端 ↔ 客户端/ });
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/latency/stream?*', async (route) => {
    await wait;
    await route.abort();
  }, { times: 1 });
  try {
    await local.click();
    await expect(local).toContainText('HTTP 接入超时 8 秒');
  } finally {
    release();
  }
  await page.route('**/latency/stream?*', (route) => route.fulfill({
    contentType: 'text/event-stream', body: 'event: ready\ndata: {}\n\n',
  }), { times: 1 });
  await local.click();
  await expect(local).toContainText('HTTP 结果流中断');
  await local.click();
  await expect(local).toContainText('ms');
});

test('workspace latency measures both links on demand and isolates retries and reconnects', async ({
  signedIn: { browserPage: page }, monitor,
}, info) => {
  const remote = await monitor.addWorkspace('办公室电脑', '测量连接');
  await page.evaluate(() => localStorage.setItem('codex-monitor.theme', 'dark'));
  await page.reload();
  const calls: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/latency/stream') || url.pathname === '/api/health') calls.push(url.pathname + url.search);
  });
  const open = page.getByRole('button', { name: '管理工作空间' });
  await open.click();
  const dialog = page.getByRole('dialog', { name: '管理工作空间' });
  const client = (name: string) => dialog.getByRole('article').filter({ hasText: name })
    .getByRole('button', { name: /服务端 ↔ 客户端/ });
  const local = client('本机工作空间');
  const office = client('办公室电脑');
  const browser = dialog.getByText(/浏览器 ↔ 服务端/);
  await expect(office).toContainText('未测');
  expect(calls).toEqual([]);
  await dialog.getByRole('button', { name: '测量延迟' }).click();
  for (const result of [browser, local, office]) await expect(result).toContainText(/\d+ ms/);
  const keys = monitor.service.gateway.list().map((workspace) => workspace.connectionId);
  const path = '/api/workspaces/latency/stream?connections=';
  expect(calls.sort()).toEqual(['/api/health', path + keys.join(',')]);
  await dialog.screenshot({ path: info.outputPath('latency-dark.png'), animations: 'disabled' });

  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/latency/stream?*', async (route) => {
    await wait;
    await route.fulfill({ status: 504, json: { error: '超时' } });
  }, { times: 1 });
  await office.click();
  try {
    await expect(office).toBeDisabled();
    await expect(office).toContainText('测量中');
    await expect(local).toBeEnabled();
    await expect(browser).toContainText('ms');
  } finally {
    release();
  }
  await expect(office).toContainText('HTTP 504');
  await office.click();
  await expect(office).toContainText('ms');
  expect(calls.slice(2)).toEqual([path + keys[1], path + keys[1]]);
  await remote.stop();
  await expect(office).toContainText('离线');
  await expect(office).toBeDisabled();
  await remote.start();
  await expect(office).toContainText('未测');
  await dialog.getByRole('button', { name: '关闭工作空间管理' }).click();
  await open.click();
  await expect(local).toContainText('未测');
  await expect(browser).toContainText('未测');
});
