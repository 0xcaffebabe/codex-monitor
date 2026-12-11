import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Page, TestInfo, TestType } from '@playwright/test';
import type { SessionPage } from '../../src/types.js';
import { recordFixtureDispatch } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { overviewUI } from './main-node-linked-overview-fixture.js';
import { expect, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

type Fixtures = typeof test extends TestType<infer T, infer _W> ? T : never;
const childTitle = '校对人员薪资计算与验收报告';
const latest = '已完成隔离数据复核，正在核对免税额和验收报告。';
const update = '验收报告已补充新的免税额复核结果。';
const latency = 1750;
const markPrefix = 'linked-latency:';

async function measureClick(page: Page, button: Locator, mobile: boolean, latestMessage: string) {
  await button.evaluate((element, { title, latestMessage, latest, prefix }) => {
    const mark = (name: string) => performance.mark(prefix + name);
    function clicked(event: Event) {
      if (!element.contains(event.target as Node)) return;
      document.removeEventListener('click', clicked, true);
      for (const entry of performance.getEntriesByType('mark')) {
        if (entry.name.startsWith(prefix)) performance.clearMarks(entry.name);
      }
      const start = mark('click').startTime;
      const measured = new Set<string>();
      const visible = (element: Element | null, clip?: Element) => {
        if (!element?.getClientRects().length) return false;
        const bounds = element.getBoundingClientRect();
        const viewport = clip?.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0 &&
          bounds.bottom > (viewport?.top ?? 0) && bounds.top < (viewport?.bottom ?? innerHeight);
      };
      const observe = () => {
        const detail = document.querySelector('.linked-overview-detail');
        if (detail) {
          const titleElement = detail.querySelector('h1');
          const location = detail.querySelector('.detail-summary-project');
          const summary = detail.querySelector('[aria-label="全览最新进展"]');
          const timeline = detail.querySelector('.timeline-scroll');
          const messages = [...(timeline?.querySelectorAll('.message') ?? [])]
            .filter((message) => visible(message, timeline ?? undefined));
          const checks = {
            heading: titleElement?.textContent === title && visible(titleElement),
            location: location?.textContent === '慢链路节点 · 人员校正' && visible(location),
            summary: summary?.textContent?.includes(latestMessage) && visible(summary, timeline ?? undefined),
            timeline: messages.some((message) => message.textContent?.includes(latest) ||
              message.textContent?.includes(latestMessage)),
            updated: messages.some((message) => message.textContent?.includes(latestMessage)),
          };
          for (const [name, shown] of Object.entries(checks)) {
            if (!shown || measured.has(name)) continue;
            mark(name);
            measured.add(name);
          }
        }
        if (!measured.has('updated') && performance.now() - start < 10000) requestAnimationFrame(observe);
      };
      requestAnimationFrame(observe);
    }
    document.addEventListener('click', clicked, true);
  }, { title: childTitle, latestMessage, latest, prefix: markPrefix });
  if (mobile) await button.tap();
  else await button.click();
  await page.waitForFunction((prefix) => performance.getEntriesByName(prefix + 'updated').length > 0, markPrefix);
  return page.evaluate((prefix) => {
    const [click, ...observations] = performance.getEntriesByType('mark').filter((entry) => entry.name.startsWith(prefix));
    return Object.fromEntries(observations.map((entry) => [
      entry.name.slice(prefix.length), Math.round(entry.startTime - click.startTime),
    ]));
  }, markPrefix);
}

export async function verifySlowLinkedDetail(
  { page, local, monitor }: Pick<Fixtures, 'page' | 'local' | 'monitor'>, mobile: boolean, info: TestInfo,
) {
  const remote = await monitor.addWorkspace('慢链路节点', childTitle);
  remote.data.state.prepare('UPDATE threads SET cwd=? WHERE id=?')
    .run(path.join(remote.data.root, '人员校正'), ids.modern);
  const parent = { workspaceId: local.id, sessionId: ids.modern, turnId: 'turn-1' };
  recordFixtureDispatch(monitor.service, parent, { ...parent, workspaceId: remote.id });
  for (let n = 1; n <= 45; n++) remote.data.append(`隔离验收记录 ${n}。 ${'核对人员批量校正及对应报告。'.repeat(24)}`);
  remote.data.append(latest);
  const previous = Date.now() - 20 * 60_000;
  remote.data.hist.prepare('UPDATE thread_items SET created_at_ms=? WHERE thread_id=? AND rollout_ordinal<=?')
    .run(previous, ids.modern, 18);

  const forwarded: (number | undefined)[] = [];
  const detail = remote.source.detail.bind(remote.source);
  remote.source.detail = async (id, before, limit, turnId) => {
    if (id === ids.modern) {
      forwarded.push(before);
      await delay(latency);
    }
    return detail(id, before, limit, turnId);
  };

  const route = mobile ? '/main-node' : '/main-code';
  const viewport = mobile ? { width: 320, height: 720 } : { width: 1340, height: 820 };
  await page.setViewportSize(viewport);
  await page.goto(route);
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  const detailPath = `/api/workspaces/${remote.id}/sessions/${ids.modern}`;
  const overview = overviewUI(page);
  await overview.open();
  await expect(overview.row(childTitle)).toContainText(latest);
  expect(forwarded).toEqual([]);
  const token = await page.evaluate(() =>
    localStorage.getItem('codex-monitor.auth.v1') ?? sessionStorage.getItem('codex-monitor.auth.v1'));
  const headers = { Authorization: 'Bearer ' + token };
  await expect.poll(async () => {
    // This probe cannot populate the cache. Only the connected Client's reports can do that.
    const response = await page.request.get(detailPath + '?limit=1', { headers });
    if (response.headers()['x-codex-monitor-detail'] !== 'recent') return '';
    return ((await response.json()) as SessionPage).events.at(-1)?.text;
  }).toBe(latest);
  forwarded.length = 0;
  const button = overview.row(childTitle).getByRole('button', { name: childTitle, exact: true });
  const close = overview.detail.getByRole('button', { name: mobile ? '返回任务全览' : '关闭会话详情', exact: true });
  const timeline = overview.detail.getByRole('region', { name: '会话时间线' });
  async function visit(message: string) {
    const head = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.ok() && url.pathname === detailPath && !url.searchParams.has('before');
    });
    const paint = await measureClick(page, button, mobile, message);
    const response = await head;
    const body = (await response.body()).toString();
    const result = JSON.parse(body) as SessionPage;
    const network = {
      responseMs: Math.round(response.request().timing().responseEnd),
      characters: body.length,
      source: response.headers()['x-codex-monitor-detail'] ?? 'client',
      before: result.before,
    };
    return { paint, network, result };
  }
  const cold = await visit(latest);
  const changedAt = performance.now();
  remote.data.append(update);
  await expect(timeline.locator('.message').getByText(update, { exact: true })).toBeInViewport();
  const refreshMs = Math.round(performance.now() - changedAt);
  if (mobile) await close.tap();
  else await close.click();
  await expect(overview.detail).toHaveCount(0);
  if (mobile) await expect(button).toBeFocused();
  const revisit = await visit(update);
  expect(forwarded).toEqual([]);
  const before = revisit.result.before!;
  expect(before).toBe(19);
  const earlier = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.ok() && url.pathname === detailPath && url.searchParams.get('before') === String(before);
  });
  await timeline.evaluate((element) => { element.scrollTop = 0; });
  const oldResponse = await earlier;
  const oldPage = await oldResponse.json() as SessionPage;
  const byOrdinal = remote.data.hist.prepare('SELECT item_id FROM thread_items WHERE thread_id=? AND item_id LIKE ? ORDER BY rollout_ordinal')
    .all(ids.modern, 'live-%').map((row) => String(row.item_id));
  const joined = [...oldPage.events, ...revisit.result.events].map(({ id }) => id).filter((id) => id.startsWith('live-'));
  expect(joined).toEqual(byOrdinal);
  await expect(timeline.locator('.message').getByText(update, { exact: true })).toHaveCount(1);
  await expect(timeline.locator('.message').filter({ hasText: '隔离验收记录 1。' })).toHaveCount(1);
  expect(forwarded).toEqual([before]);
  expect(oldResponse.headers()['x-codex-monitor-detail']).toBeUndefined();
  const report = {
    route, viewport, injectedDelayMs: latency,
    cold: { paint: cold.paint, network: cold.network },
    revisit: { paint: revisit.paint, network: revisit.network },
    refreshMs, oldPageMs: Math.round(oldResponse.request().timing().responseEnd),
    forwardedBefore: forwarded,
  };
  console.log(JSON.stringify(report));
  await info.attach('linked-detail-latency', { body: JSON.stringify(report, null, 2), contentType: 'application/json' });
  for (const visit of [cold, revisit]) {
    expect(visit.network.source).toBe('recent');
    expect(visit.network.responseMs).toBeLessThan(latency / 2);
    expect(visit.paint.heading).toBeLessThan(latency / 2);
    expect(visit.paint.timeline).toBeLessThan(latency / 2);
  }
  expect(report.oldPageMs).toBeGreaterThanOrEqual(latency);
}
