import { expect, test } from './monitor.js';

test('workspace latency measures both links on demand and isolates retries and reconnects', async ({
  signedIn: { browserPage: page }, monitor,
}, info) => {
  const remote = await monitor.addWorkspace('办公室电脑', '测量连接');
  await page.evaluate(() => localStorage.setItem('codex-monitor.theme', 'dark'));
  await page.reload();
  const calls: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/latency') || path === '/api/health') calls.push(path);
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
  const path = `/api/workspaces/${remote.id}/latency`;
  expect(calls.sort()).toEqual(['/api/health', path, '/api/workspaces/local/latency'].sort());
  await dialog.screenshot({ path: info.outputPath('latency-dark.png'), animations: 'disabled' });

  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**${path}`, async (route) => {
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
  await expect(office).toContainText('超时');
  await office.click();
  await expect(office).toContainText('ms');
  expect(calls.slice(3)).toEqual([path, path]);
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
