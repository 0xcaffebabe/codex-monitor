import { captureMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('the Main Node overview create button opens a modal over the current list and detail', async ({
  page, local, signedIn: _signedIn,
}, info) => {
  await page.goto('/main-code');
  await new MainNodeShortcutsPage(page).setMainProject(local.id);
  await page.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  const list = overview.getByRole('region', { name: '主子会话列表' });
  const search = list.getByRole('searchbox');
  await search.fill(localTitle);
  await list.getByRole('button', { name: localTitle, exact: true }).click();
  const detail = overview.getByRole('region', { name: '会话详情' });
  await expect(detail.getByRole('heading', { name: localTitle })).toBeVisible();

  const url = page.url();
  const create = overview.getByRole('button', { name: '新建会话', exact: true });
  await create.click();
  const form = page.getByRole('dialog', { name: '新建主会话', exact: true });
  if (await page.getByRole('link', { name: '新建主会话', exact: true }).isVisible())
    await page.getByRole('link', { name: '新建主会话', exact: true }).click();
  await expect(form).toBeVisible();
  await expect(page).toHaveURL(url);
  await expect(form.getByText('首条消息')).toBeVisible();
  await captureMainNodeList(page, info, 'main-node-overview-create-1440');
  await form.getByRole('button', { name: '关闭新建主会话' }).click();
  await expect(create).toBeFocused();
  await expect(page).toHaveURL(url);
  await expect(search).toHaveValue(localTitle);
  await expect(detail.getByRole('heading', { name: localTitle })).toBeVisible();

  await create.click();
  const first = '在任务全览创建的校验会话';
  const editor = form.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await editor.fill(first);
  await form.getByLabel('新会话权限').selectOption('workspace-write-network');
  await form.getByRole('button', { name: '发送设置' }).click();
  await form.getByLabel('新会话模型').selectOption('gpt-6.1-sol');
  await form.getByLabel('新会话思考级别').selectOption('high');
  await form.getByRole('button', { name: '关闭发送设置' }).click();
  await form.getByLabel('上传图片或文件').setInputFiles({
    name: 'overview.txt', mimeType: 'text/plain', buffer: Buffer.from('overview verification'),
  });
  await expect(form.getByRole('list', { name: '待发送附件' })).toContainText('overview.txt');
  const submit = form.getByRole('button', { name: '创建并发送' });
  const createRequest = (request: { url(): string; method(): string }) =>
    request.method() === 'POST' && /^\/api\/main-node\/[^/]+\/sessions$/.test(new URL(request.url()).pathname);
  const scope = '**/api/main-node/*/sessions';
  await page.route(scope, (route) => createRequest(route.request())
    ? route.fulfill({ status: 400, json: { state: 'failed', error: '隔离夹具的首条消息提交失败' } })
    : route.continue());
  await submit.click();
  await expect(form.getByText('隔离夹具的首条消息提交失败')).toBeVisible();
  await expect(form.getByRole('list', { name: '待发送附件' })).toContainText('overview.txt');
  await expect(editor).toHaveValue(first);
  await expect(page).toHaveURL(url);
  await page.unroute(scope);
  const request = page.waitForRequest(createRequest);
  await submit.click();
  expect((await request).postDataJSON()).toMatchObject({
    attachments: [expect.any(String)], model: 'gpt-6.1-sol', thinking: 'high',
    permissionMode: 'workspace-write-network',
  });
  await expect(form).toHaveCount(0);
  await expect(detail.getByRole('heading', { name: first })).toBeVisible();
  await expect(list.getByRole('searchbox')).toHaveValue(localTitle);
  await expect(page).toHaveURL(url);
});
