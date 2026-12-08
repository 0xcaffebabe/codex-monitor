import type { Page, TestInfo } from '@playwright/test';
import { projectId } from '../control-fixture.js';
import { expect } from './monitor.js';

export async function openMainNodeList(page: Page, workspaceId: string) {
  await page.goto('/main-node');
  await page.getByRole('button', { name: '配置工作空间和项目' }).click();
  const settings = page.getByRole('region', { name: 'Main Node 配置' });
  await settings.getByLabel('Main Node 工作空间').selectOption(workspaceId);
  await settings.getByLabel('Main Node 项目').selectOption(projectId);
  await settings.getByRole('button', { name: '保存 Main Node' }).click();
  const confirmation = page.getByRole('status').filter({ hasText: '已保存 Main Node 配置' });
  await expect(confirmation).toBeVisible();
  await page.getByTitle('关闭设置').click();
  await confirmation.click();
  return page.getByRole('region', { name: '主会话列表' });
}

export async function captureMainNodeList(page: Page, info: TestInfo, name: string) {
  const path = info.outputPath(name + '.png');
  await page.screenshot({ path, animations: 'disabled' });
  await info.attach(name, { path, contentType: 'image/png' });
}

export function observeMainNodeExecutionReads(page: Page) {
  const reads: { parentId: string; offset: number }[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    const match = url.pathname.match(/^\/api\/main-node\/[^/]+\/sessions\/([^/]+)\/executions$/u);
    if (match && request.method() === 'GET') {
      reads.push({ parentId: match[1], offset: Number(url.searchParams.get('offset')) });
    }
  });
  return reads;
}
