import type { ManagedWorkspace } from '../../src/workspaces.js';
import { test, expect } from './monitor.js';

test('server maintenance action confirms the update and shows its status after a disconnect', async ({
  signedIn: { browserPage: page },
}) => {
  let status: 'restarting' | 'succeeded' | undefined;
  let disconnected = false;
  await page.route('**/api/workspaces', async (route) => {
    if (disconnected) return route.fulfill({ status: 503 });
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({
      response,
      json: { ...data, serverUpdateSupported: true, serverUpdate: status && { phase: status } },
    });
  });
  await page.route('**/api/server/update', async (route) => {
    expect(route.request().method()).toBe('POST');
    status = 'restarting';
    await route.fulfill({ status: 202, json: { ok: true } });
  });
  await page.getByRole('button', { name: '管理工作空间' }).click();
  const dialog = page.getByRole('dialog', { name: '管理工作空间' });
  const button = dialog.getByRole('button', { name: '更新并重启服务端' });
  const confirmation = page.getByRole('dialog', { name: '更新服务端' });
  await button.click();
  await expect(confirmation).toHaveAccessibleDescription('服务端重启时，网页和客户端连接会短暂中断。');
  await confirmation.getByRole('button', { name: '取消' }).click();
  await expect(confirmation).toBeHidden();
  expect(status).toBeUndefined();
  await page.setViewportSize({ width: 390, height: 844 });
  await button.click();
  await expect(confirmation).toBeInViewport({ ratio: 1 });
  await confirmation.getByRole('button', { name: '确认更新服务端' }).click();
  await expect(confirmation).toBeHidden();
  await expect(button).toBeDisabled();
  await expect(dialog.getByRole('status')).toContainText('正在重启');

  disconnected = true;
  await expect(dialog.getByRole('alert')).toBeVisible();
  disconnected = false;
  status = 'succeeded';
  await expect(dialog.getByRole('status')).toHaveText('服务端更新完成');
  await expect(button).toBeEnabled();
  await expect(button).toBeInViewport();
});

test('workspace management confirms one batch and updates only eligible clients', async ({
  signedIn: { browserPage: page },
}, info) => {
  const client = (id: string, name: string): ManagedWorkspace => ({
    id,
    name,
    online: true,
    createdAt: 0,
    lastSeen: null,
    hostname: 'fixture',
    platform: 'darwin',
    clientUpdateSupported: true,
  });
  const first = client('batch-first', '批量更新甲');
  const second = client('batch-second', '批量更新乙');
  const rejected = client('batch-rejected', '批量更新丙');
  const disconnecting = client('batch-disconnecting', '确认时断线');
  const clients = [
    first,
    second,
    rejected,
    disconnecting,
    { ...client('batch-offline', '离线客户端'), online: false },
    { ...client('batch-legacy', '旧版本客户端'), clientUpdateSupported: false },
    { ...client('batch-busy', '正在更新的客户端'), clientUpdate: { phase: 'building' as const } },
  ];
  const submitted: string[] = [];
  let finishFirst!: () => void;
  const firstResponse = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  const local = client('local', '本机工作空间');
  await page.route('**/api/workspaces', (route) =>
    route.fulfill({ json: { workspaces: [local, ...clients] } }),
  );
  const requestFailure = '模拟客户端暂时无法收到更新请求';
  await page.route('**/api/workspaces/*/update', async (route) => {
    expect(route.request().method()).toBe('POST');
    const id = new URL(route.request().url()).pathname.split('/')[3];
    submitted.push(id);
    if (id === first.id) await firstResponse;
    const accepted = [first, second].find((target) => target.id === id);
    if (accepted) {
      accepted.clientUpdate = { phase: 'pulling' };
      return route.fulfill({ status: 202, json: { ok: true } });
    }
    await route.fulfill({ status: 503, json: { error: requestFailure } });
  });

  try {
    const manage = page.getByRole('button', { name: '管理工作空间' });
    await manage.click();
    const dialog = page.getByRole('dialog', { name: '管理工作空间' });
    const update = dialog.getByRole('button', { name: '一键更新客户端', exact: true });
    const add = dialog.getByRole('button', { name: '添加', exact: true });
    const rows = dialog.getByRole('article');
    const row = (workspace: ManagedWorkspace) =>
      rows.filter({ has: page.getByText(workspace.name, { exact: true }) });
    await expect(row(disconnecting)).toBeVisible();
    await expect(update).toBeEnabled();
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(update).toBeInViewport({ ratio: 1 });
      const addBox = (await add.boundingBox())!;
      const updateBox = (await update.boundingBox())!;
      const rowBox = (await rows.first().boundingBox())!;
      expect(updateBox.y).toBeGreaterThanOrEqual(addBox.y + addBox.height);
      expect(updateBox.y + updateBox.height).toBeLessThanOrEqual(rowBox.y);
      expect(updateBox.x + updateBox.width).toBeCloseTo(addBox.x + addBox.width, 0);
      if (width === 1440) {
        const path = info.outputPath('workspace-manager-client-update.png');
        await dialog.screenshot({ path, animations: 'disabled' });
        await info.attach('workspace-manager-client-update', { path, contentType: 'image/png' });
      }
    }

    const confirmation = page.getByRole('dialog', { name: '批量更新客户端' });
    const confirm = confirmation.getByRole('button', { name: '确认批量更新' });
    const cancel = confirmation.getByRole('button', { name: '取消' });
    await update.click();
    await expect(confirmation).toBeInViewport({ ratio: 1 });
    await expect(confirmation).toHaveAccessibleDescription(
      '将更新确认时在线、支持独立更新且未在更新的客户端。各客户端的部署目录将硬重置到 Git 上游。本地已跟踪文件的改动和仅在本地的提交会被丢弃，客户端重启时将短暂离线。',
    );
    await expect(cancel).toBeFocused();
    expect(submitted).toEqual([]);
    await cancel.click();
    await expect(confirmation).toBeHidden();
    await expect(update).toBeFocused();
    expect(submitted).toEqual([]);

    await update.click();
    await expect(confirm).toBeEnabled();
    disconnecting.online = false;
    await confirm.click();
    await expect(confirmation).toBeHidden();
    const targetIds = [first.id, second.id, rejected.id].sort();
    await expect.poll(() => [...submitted].sort()).toEqual(targetIds);
    await expect(dialog.getByText('正在发起客户端更新请求…')).toBeVisible();
    await expect(update).toBeDisabled();
    await expect(row(rejected).getByRole('button', { name: '更新并重启' })).toBeDisabled();
    await dialog.getByRole('button', { name: '关闭工作空间管理' }).click();
    await manage.click();
    await expect(update).toBeDisabled();
    await expect(row(first).getByRole('button', { name: '更新并重启' })).toBeDisabled();

    finishFirst();
    const summary = dialog.getByText('本次已发起 2 个客户端更新请求，1 个请求失败。');
    await expect(summary).toBeVisible();
    const failure = dialog.getByRole('alert');
    await expect(failure).toContainText(rejected.name);
    await expect(failure).toContainText(rejected.id);
    await expect(failure).toContainText(requestFailure);
    for (const accepted of [first, second]) {
      await expect(row(accepted).getByRole('status')).toHaveText('正在拉取更新');
    }
    await expect(update).toBeEnabled();
    await expect(row(rejected).getByRole('button', { name: '更新并重启' })).toBeEnabled();
    expect([...submitted].sort()).toEqual(targetIds);

    rejected.online = false;
    await expect(update).toBeDisabled();
    first.clientUpdate = { phase: 'succeeded' };
    await expect(row(first).getByRole('status')).toHaveText('更新完成');
    await expect(summary).toBeVisible();
    await expect(update).toBeEnabled();
  } finally {
    finishFirst();
    await page.unrouteAll({ behavior: 'wait' });
  }
});
