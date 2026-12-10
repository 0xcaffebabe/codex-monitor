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
  const topics = [
    ...fixtureMemoryTopics,
    {
      name: 'WorkBuddy Copy',
      scope: 'WorkBuddy 功能复核',
      shortTermPath: 'memory/workbuddy-copy/short-term.md',
    },
    {
      name: '部署归档',
      scope: '部署历史',
      longTermPath: 'memory/deploy/long-term.md',
    },
  ];
  const selected = topics.filter(({ name }) => name !== 'DSS');
  const summary = '已选 ' + selected.map(({ name }) => name).join('、');
  await writeMemoryIndex(project, topics);
  await create.click();
  const memory = await openMemoryPicker(form);
  await expect(memory.getByRole('checkbox')).toHaveCount(topics.length);
  for (const { name } of topics) await memory.getByRole('checkbox', { name, exact: true }).check();
  await memory.getByRole('checkbox', { name: 'DSS', exact: true }).uncheck();
  await expect(memory.getByRole('checkbox', { checked: true })).toHaveCount(selected.length);
  await expectMemoryWidth(page, form, memory);
  await captureMainNodeList(page, info, 'main-node-memory-overview-1440');
  await memory.getByRole('button', { name: '关闭选择记忆主题' }).click();
  await expect(form.getByText(summary, { exact: true })).toBeVisible();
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
  await expect(form.getByText(summary, { exact: true })).toBeVisible();
  await expect(page).toHaveURL(url);
  await page.unroute(scope);
  const request = page.waitForRequest(createRequest);
  const receipt = waitForMainNodeCreation(page);
  await submit.click();
  expect((await request).postDataJSON()).toMatchObject({
    attachments: [expect.any(String)], model: 'gpt-6.1-sol', thinking: 'high',
    permissionMode: 'workspace-write-network',
    memoryTopicIds: selected.map(() => expect.any(String)),
  });
  await expect(form).toHaveCount(0);
  await expect(detail.getByRole('heading', { name: first })).toBeVisible();
  const { threadId } = await (await receipt).json();
  const [sent] = fixtureUserMessages(local.data, threadId);
  for (const topic of selected)
    for (const value of Object.values(topic)) expect(sent).toContain(value);
  expect(sent.split('\n').filter((line) => /^  - [短长]期记忆 /.test(line))).toEqual([
    '  - 短期记忆 memory/codex-monitor/short-term.md',
    '  - 长期记忆 memory/codex-monitor/long-term.md',
    '  - 短期记忆 memory/cjp-vm-gitee-proxy/short-term.md',
    '  - 长期记忆 memory/cjp-vm-gitee-proxy/long-term.md',
    '  - 短期记忆 memory/workbuddy-copy/short-term.md',
    '  - 长期记忆 memory/deploy/long-term.md',
  ]);
  expect(sent).not.toContain('DSS');
  await captureMemoryPrompt(info, sent);
  await expect(list.getByRole('searchbox')).toHaveValue(localTitle);
  await expect(page).toHaveURL(url);
});
