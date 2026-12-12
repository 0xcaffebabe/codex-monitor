import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { appendExecutions, executionEvent } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { expectOverviewWidth, overviewUI } from './main-node-linked-overview-fixture.js';
import { captureMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('mixed rows use workspace identity and user time before search, filtering and association changes', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  test.setTimeout(55000);
  const title = '核对仪表盘加载时间';
  const remote = await monitor.addWorkspace('台北节点', title);
  const runner = await monitor.addWorkspace('构建节点', '验证项目构建');
  const now = Date.now();
  for (const node of [remote, runner]) node.data.state.prepare('DELETE FROM threads WHERE id NOT IN (?,?)').run(ids.modern, ids.child);
  local.data.state.prepare('DELETE FROM threads WHERE id=?').run(ids.outside);
  local.data.hist.prepare("UPDATE thread_items SET created_at_ms=? WHERE item_id='user-1'").run(now + 2000);
  remote.data.hist.prepare("UPDATE thread_items SET created_at_ms=? WHERE item_id='user-1'").run(now + 1000);
  local.data.append('正在核对页面性能和构建结果。');
  remote.data.append('首屏加载耗时已降到 860 毫秒，正在复核慢速网络下的表现。');
  runner.data.append('生产构建通过，正在运行浏览器回归测试。');
  appendExecutions(local.data.home, ids.modern, executionEvent(runner.id));
  await page.addInitScript(() => localStorage.setItem('codex-monitor.theme', 'dark'));
  await page.goto('/main-code');
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  const overview = overviewUI(page);
  await overview.open();
  const remoteRow = overview.row(title);
  const rows = overview.list.locator('tbody > tr:first-child .linked-overview-title');
  await expect(remoteRow).toContainText('860 毫秒');
  await expect(remoteRow).toContainText('台北节点 · project');
  await expect(overview.row('验证项目构建')).toContainText('生产构建通过');
  await expect(rows).toHaveText([localTitle, title, '检查旧版本会话解析', '已归档的历史会话']);
  await expect(overview.filters).toContainText('全部 4');
  await expect(overview.filters).toContainText('进行中 2');
  await expect(overview.filters).toContainText('已归档 1');
  await expect(remoteRow.locator('.linked-overview-title')).toHaveCSS('font-weight', '400');
  await remoteRow.getByRole('button', { name: title }).click();
  await expect(overview.detail.getByRole('heading', { name: title })).toBeVisible();
  await expect(overview.detail).toContainText('首屏加载耗时');
  await expect(overview.detail).not.toContainText('子会话关联待确认');
  await expect(remoteRow).toHaveAttribute('data-selected', 'true');
  await expect(overview.row(localTitle)).toHaveAttribute('data-selected', 'false');
  await expectOverviewWidth(page, 1440);
  await captureMainNodeList(page, info, 'mixed-desktop');
  await overview.detail.getByRole('button', { name: '关闭会话详情' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectOverviewWidth(page, 390);
  await captureMainNodeList(page, info, 'mixed-narrow');
  await overview.filters.getByRole('button', { name: /^进行中/ }).click();
  await expect(rows).toHaveText([localTitle, title]);
  await overview.search.fill('台北 project');
  await expect(rows).toHaveText([title]);
  await expect(overview.filters).toContainText('全部 1');
  appendExecutions(local.data.home, ids.modern, executionEvent(remote.id));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(rows).toHaveText([localTitle]);
  await expect(remoteRow).toHaveClass(/linked-overview-child/);
  await overview.search.clear();
  await expect(overview.filters).toContainText('全部 3');
  await overview.row(localTitle).locator('.linked-overview-expand').click();
  await expect(remoteRow).toHaveCount(0);
});

test('overview restores real progress on reload offline and after reconnect without progress', async ({
  page, local, monitor, signedIn: _signedIn,
}, info) => {
  test.setTimeout(60000);
  const remote = await monitor.addWorkspace('海外节点', '同步交付报告');
  remote.data.state.prepare('DELETE FROM threads WHERE id NOT IN (?,?)').run(ids.modern, ids.legacy);
  local.data.state.prepare('DELETE FROM threads WHERE id<>?').run(ids.modern);
  appendExecutions(local.data.home, ids.modern, executionEvent(remote.id));
  remote.data.append('已完成第一轮报告校验。');
  appendExecutions(remote.data.home, ids.legacy, {
    type: 'event_msg', timestamp: new Date().toISOString(),
    payload: { type: 'agent_message', phase: 'final_answer', message: '旧版会话读取成功。' },
  });
  local.data.append('本地正在汇总报告。');
  await page.goto('/main-code');
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  const overview = overviewUI(page);
  await overview.open();
  const child = overview.list.locator('.linked-overview-child');
  const standalone = overview.list.locator('.linked-overview-standalone');
  const parent = overview.row(localTitle);
  const time = child.locator('.linked-overview-progress-at');
  await expect(child).toContainText('第一轮报告校验');
  await expect(parent).toContainText('本地正在汇总报告');
  await expect(standalone).toContainText('旧版会话读取成功');
  const original = await time.getAttribute('datetime');
  await remote.stop();
  await page.reload();
  await expect(child).toContainText('目标节点离线');
  await expect(parent).toContainText('本地正在汇总报告');
  await expect(child).toContainText('第一轮报告校验');
  await expect(time).toHaveAttribute('datetime', original!);
  await expect(standalone).toContainText('旧版会话读取成功');
  await captureMainNodeList(page, info, 'cached-offline');
  await remote.start();
  const gateway = monitor.service.gateway;
  const originalRequest = gateway.requestJson.bind(gateway);
  let mode = 'empty';
  gateway.requestJson = async (...args) => {
    if (args[3].includes('includeLatestActivity=markdown')) {
      if (mode === 'timeout') return { status: 504, body: {} };
      if (mode !== 'fresh') {
        const response = await originalRequest(...args);
        const { targets } = response.body as { targets: Record<string, { latestActivity?: unknown }> };
        for (const target of Object.values(targets)) {
          if (mode === 'empty') delete target.latestActivity;
          else if (mode === 'null') target.latestActivity = null;
          else target.latestActivity = { text: '会话仍在执行', occurredAt: Date.now() + 60000 };
        }
        return response;
      }
    }
    return originalRequest(...args);
  };
  for (mode of ['empty', 'null', 'placeholder', 'timeout']) {
    await page.reload();
    await expect(child).toHaveAttribute('data-row-status', 'running');
    await expect(child).toContainText('第一轮报告校验');
    await expect(time).toHaveAttribute('datetime', original!);
    await expect(parent).toContainText('本地正在汇总报告');
    await expect(standalone).toContainText('旧版会话读取成功');
  }
  mode = 'fresh';
  remote.data.append('新进展：报告已交付。');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(child).toContainText('报告已交付');
  await expect(time).not.toHaveAttribute('datetime', original!);
  await local.stop();
  await page.reload();
  await expect(parent).toHaveAttribute('data-row-status', 'offline');
  await expect(parent).toContainText('本地正在汇总报告');
});

test('overview rejects stale workspace responses and removed project choices', async ({
  page, local, monitor, signedIn: _signedIn,
}) => {
  const remote = await monitor.addWorkspace('慢节点', '构建');
  const [project] = await remote.control.projects();
  const alternate = { ...project, id: randomUUID(), name: '临时项目', path: path.join(remote.data.root, 'alternate') };
  remote.control.projects = async () => [project, alternate];
  await page.goto('/main-code');
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  const overview = overviewUI(page);
  await overview.open();
  await overview.dialog.getByRole('button', { name: '新建会话', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建会话', exact: true });
  const slow = dialog.getByRole('tab', { name: '慢节点' });
  const radio = dialog.getByRole('radio', { name: '临时项目' });
  const submit = dialog.getByRole('button', { name: '创建并发送' });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started = false;
  await page.route(`**/api/workspaces/${remote.id}/control`, async (route) => {
    const response = await route.fetch();
    started = true;
    await held;
    await route.fulfill({ response }).catch(() => {});
  }, { times: 1 });
  await slow.click();
  await expect.poll(() => started).toBe(true);
  await expect(submit).toBeDisabled();
  await dialog.getByRole('tab', { name: '本机工作空间' }).click();
  release();
  await expect(dialog.getByRole('radio', { name: 'work' })).toBeChecked();
  await expect(radio).toHaveCount(0);
  await slow.click();
  await expect(radio).not.toBeChecked();
  await dialog.getByRole('textbox', { name: '发送给 Codex 的消息' }).fill('检查项目是否仍然有效');
  await expect(submit).toBeEnabled();
  remote.control.projects = async () => [alternate];
  await dialog.getByTitle('刷新发送状态').click();
  await expect(dialog.getByText('所选项目不可用，请重新选择项目。')).toBeVisible();
  await expect(submit).toBeDisabled();
  await radio.check();
  await expect(submit).toBeEnabled();
  remote.control.projects = async () => [project];
  await dialog.getByTitle('刷新发送状态').click();
  await expect(dialog.getByText('所选项目不可用，请重新选择项目。')).toBeVisible();
  await expect(submit).toBeDisabled();
  expect(remote.control.creates + local.control.creates).toBe(0);
});

for (const width of [1440, 390]) {
  test(`overview selects a real destination and opens ordinary creations at ${width}px`, async ({
    page, local, monitor, signedIn: _signedIn,
  }, info) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    const remote = await monitor.addWorkspace('发布节点', '验证发布流程');
    const offline = await monitor.addWorkspace('离线节点', '离线样例');
    await offline.stop();
    const extra = { id: randomUUID(), name: '网站文档', path: path.join(local.data.root, 'docs') };
    await mkdir(extra.path);
    const projects = await local.control.projects();
    local.control.projects = async () => [...projects, extra];
    const [original] = await remote.control.projects();
    remote.control.projects = async () => [{ ...original, name: '发布工具' }];
    await page.goto('/main-code');
    await new MainNodeShortcutsPage(page).setMainProject(local.id);
    const overview = overviewUI(page);
    await overview.open();
    for (const node of [remote, local]) {
      await overview.dialog.getByRole('button', { name: '新建会话', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '新建会话', exact: true });
      await expect(dialog.getByRole('tab', { name: /离线节点/ })).toBeDisabled();
      await expect(dialog.getByRole('radio', { name: 'work' })).toBeChecked();
      await dialog.getByRole('tab', { name: '发布节点' }).click();
      await expect(dialog.getByRole('radio', { name: '发布工具' })).toBeChecked();
      await expect(dialog.getByRole('tab', { name: '发布节点' })).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByRole('radio', { name: '网站文档' })).toHaveCount(0);
      if (node === local) {
        await dialog.getByRole('tab', { name: '本机工作空间' }).click();
        await dialog.getByRole('radio', { name: '网站文档' }).check();
      }
      const title = node === local ? '更新网站文档' : '准备发布检查清单';
      await dialog.getByRole('textbox', { name: '发送给 Codex 的消息' }).fill(title);
      await expectOverviewWidth(page, width);
      expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
      await expect(dialog.getByRole('button', { name: '创建并发送' })).toBeInViewport({ ratio: 1 });
      await captureMainNodeList(page, info, `create-${node === local ? 'local' : 'remote'}-${width}`);
      const request = page.waitForRequest((item) => item.method() === 'POST' && new URL(item.url()).pathname === `/api/workspaces/${node.id}/sessions`);
      await dialog.getByRole('button', { name: '创建并发送' }).click();
      expect((await request).postDataJSON().projectId).toBe(node === local ? extra.id : original.id);
      await expect(overview.detail.getByRole('heading', { name: title })).toBeVisible();
      expect(node.control.creates).toBe(1);
      if (width === 390) await overview.detail.getByRole('button', { name: '返回任务全览' }).click();
      await expect(overview.row(title)).toHaveClass(/linked-overview-standalone/);
      await expect(overview.row(title)).toContainText(node === local ? '本机工作空间 · docs' : '发布节点 · project');
    }
  });
}
