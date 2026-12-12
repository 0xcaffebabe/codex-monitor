import { expect, test } from './monitor.js';

test('workspace latency fits narrow phones and retries a failed browser measurement', async ({
  signedIn: { browserPage: page },
}, info) => {
  await page.setViewportSize({ width: 320, height: 810 });
  await page.getByRole('button', { name: '管理工作空间' }).tap();
  const dialog = page.getByRole('dialog', { name: '管理工作空间' });
  const local = dialog.getByRole('button', { name: /服务端 ↔ 客户端/ });
  const browser = dialog.getByText(/浏览器 ↔ 服务端/);
  await page.route('**/api/health', (route) => route.abort(), { times: 1 });
  await dialog.getByRole('button', { name: '测量延迟' }).tap();
  await expect(browser).toContainText('失败');
  await expect(local).toContainText('ms');
  await dialog.getByRole('button', { name: '全部重测' }).tap();
  await expect(browser).toContainText('ms');
  await expect(local).toContainText('ms');
  await page.route('**/latency/stream?*', async (route) => {
    const connectionId = new URL(route.request().url()).searchParams.get('connections');
    const probe = {
      connectionId, state: 'timeout', elapsedMs: 12003, writeMs: 5, bufferedBytes: 65536, resourceAgeMs: 26000,
      reporting: { timerDelayMs: 2120, sendSkips: 2, peakBufferedBytes: 131072 },
    };
    await route.fulfill({ contentType: 'text/event-stream',
      body: `event: ready\ndata: {}\n\nevent: probe\ndata: ${JSON.stringify(probe)}\n\n` });
  }, { times: 1 });
  await local.tap();
  await expect(local).toContainText('WS 超时 12 秒');
  await expect(dialog.getByText(/定时器迟到 2120 ms/)).toContainText('发送忙跳过 2 次');
  await expect(dialog.getByText(/测量时距上次资源上报/)).toContainText('26 秒');
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 810 });
    await expect(local).toBeInViewport({ ratio: 1 });
    await expect(browser).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate((element) => [element, ...element.querySelectorAll('.settings-body,.client-metrics,.client-latency')]
      .every((item) => item.scrollWidth <= item.clientWidth))).toBe(true);
    await page.screenshot({ path: info.outputPath(`latency-${width}.png`), scale: 'css' });
  }
  await local.tap();
  await expect(local).toContainText('ms');
  await expect(dialog.getByText(/定时器迟到 2120 ms/)).toHaveCount(0);
});
