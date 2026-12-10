import path from 'node:path';
import { fixtureMemoryTopics, writeMemoryIndex } from '../project-memory-fixture.js';
import { captureMemoryPrompt, expectMemoryWidth, fixtureUserMessages, openMemoryPicker, waitForMainNodeCreation } from './main-node-memory-fixture.js';
import { captureMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('the Main Node overview create button opens a modal over the current list and detail', { tag: '@quick' }, async ({
  page, local, signedIn: _signedIn,
}, info) => {
  const project = path.join(local.data.root, 'project');
  await writeMemoryIndex(project, fixtureMemoryTopics.slice(0, 2));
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
  const initialMemory = await openMemoryPicker(form);
  await expect(initialMemory.getByRole('checkbox')).toHaveCount(2);
  await initialMemory.getByRole('button', { name: '关闭选择记忆主题' }).click();
  await form.getByRole('button', { name: '关闭新建主会话' }).click();
  await expect(create).toBeFocused();
  await expect(page).toHaveURL(url);
  await expect(search).toHaveValue(localTitle);
  await expect(detail.getByRole('heading', { name: localTitle })).toBeVisible();

  // Reopening reads the latest index in the workspace, with no cached list from the first open.
  await writeMemoryIndex(project);
  await create.click();
  const memory = await openMemoryPicker(form);
  await expect(memory.getByRole('checkbox')).toHaveCount(3);
  for (const { name } of fixtureMemoryTopics) await memory.getByRole('checkbox', { name, exact: true }).check();
  await memory.getByRole('checkbox', { name: 'DSS', exact: true }).uncheck();
  await expect(memory.getByRole('checkbox', { checked: true })).toHaveCount(2);
  await expectMemoryWidth(page, form, memory);
  await captureMainNodeList(page, info, 'main-node-memory-overview-1440');
  await memory.getByRole('button', { name: '关闭选择记忆主题' }).click();
  await expect(form.getByText('已选 Codex Monitor、cjp-vm 的 Gitee 代理', { exact: true })).toBeVisible();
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
  await expect(form.getByText('已选 Codex Monitor、cjp-vm 的 Gitee 代理', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(url);
  await page.unroute(scope);
  const request = page.waitForRequest(createRequest);
  const receipt = waitForMainNodeCreation(page);
  await submit.click();
  expect((await request).postDataJSON()).toMatchObject({
    attachments: [expect.any(String)], model: 'gpt-6.1-sol', thinking: 'high',
    permissionMode: 'workspace-write-network',
    memoryTopicIds: [expect.any(String), expect.any(String)],
  });
  await expect(form).toHaveCount(0);
  await expect(detail.getByRole('heading', { name: first })).toBeVisible();
  const { threadId } = await (await receipt).json();
  const [sent] = fixtureUserMessages(local.data, threadId);
  for (const topic of [fixtureMemoryTopics[0], fixtureMemoryTopics[2]])
    for (const value of Object.values(topic)) expect(sent).toContain(value);
  expect(sent).not.toContain('DSS');
  await captureMemoryPrompt(info, sent);
  await expect(list.getByRole('searchbox')).toHaveValue(localTitle);
  await expect(page).toHaveURL(url);
});
