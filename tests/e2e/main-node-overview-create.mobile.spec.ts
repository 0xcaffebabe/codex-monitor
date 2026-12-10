import path from 'node:path';
import { fixtureMemoryTopics, writeMemoryIndex } from '../project-memory-fixture.js';
import { expectOverviewWidth, overviewUI } from './main-node-linked-overview-fixture.js';
import { captureMemoryPrompt, expectMemoryWidth, fixtureUserMessages, memoryTrigger, openMemoryPicker, waitForMainNodeCreation } from './main-node-memory-fixture.js';
import { captureMainNodeList } from './main-node-sessions-fixture.js';
import { expect, localTitle, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

for (const [width, height, split] of [[390, 844, false], [320, 720, true]] as const) {
  test(`Main Node creates inside the ${split ? 'split' : 'linked'} overview at ${width}px`, { tag: '@quick' }, async ({
    page, local, signedIn: _signedIn,
  }, info) => {
    await writeMemoryIndex(path.join(local.data.root, 'project'));
    await page.setViewportSize({ width, height });
    await page.goto('/main-node');
    const shortcuts = new MainNodeShortcutsPage(page);
    await shortcuts.setMainProject(local.id);

    await shortcuts.openMainSession();
    const creationPage = page.getByRole('region', { name: '新建主会话' });
    const pagePicker = await openMemoryPicker(creationPage);
    const pageChoice = pagePicker.getByRole('checkbox', { name: fixtureMemoryTopics[2].name });
    await pageChoice.tap();
    await expect(pageChoice).toBeChecked();
    await expectMemoryWidth(page, creationPage, pagePicker);
    await captureMainNodeList(page, info, 'main-node-memory-new-' + width);
    await pageChoice.tap();
    await expect(pageChoice).not.toBeChecked();
    await pagePicker.getByRole('button', { name: '关闭选择记忆主题' }).tap();
    await expect(memoryTrigger(creationPage)).toBeFocused();
    await page.goto('/main-node');

    const overview = overviewUI(page);
    await overview.open();
    if (split) await overview.dialog.getByRole('button', { name: '分屏', exact: true }).tap();
    else await overview.search.fill(localTitle);
    const create = overview.dialog.getByRole('button', { name: '新建会话', exact: true });
    const form = page.getByRole('dialog', { name: '新建主会话', exact: true });
    const url = page.url();
    await create.tap();
    await expect(form).toBeVisible();
    const bounds = (await form.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    await expectOverviewWidth(page, width);
    await form.getByRole('button', { name: '关闭新建主会话' }).tap();
    await expect(create).toBeFocused();
    if (!split) await expect(overview.search).toHaveValue(localTitle);
    await expect(page).toHaveURL(url);
    await create.tap();
    const picker = await openMemoryPicker(form);
    const options = picker.getByRole('checkbox');
    await expect(options).toHaveCount(3);
    if (split) {
      await options.nth(0).tap();
      await options.nth(1).tap();
      await options.nth(2).tap();
      await options.nth(1).tap();
    }
    await expect(picker.getByRole('checkbox', { checked: true })).toHaveCount(split ? 2 : 0);
    await expectMemoryWidth(page, form, picker);
    await captureMainNodeList(page, info, 'main-node-memory-overview-' + width);
    await picker.getByRole('button', { name: '关闭选择记忆主题' }).tap();
    const first = `在手机全览创建 ${width} 像素的会话`;
    await form.getByRole('textbox', { name: '发送给 Codex 的消息' }).fill(first);
    const creation = waitForMainNodeCreation(page);
    await form.getByRole('button', { name: '创建并发送' }).tap();
    const response = await creation;
    expect(response.status()).toBe(200);
    const { threadId } = await response.json();
    const [sent] = fixtureUserMessages(local.data, threadId);
    if (split) {
      expect(sent.startsWith(first + '\n\n')).toBe(true);
      for (const topic of [fixtureMemoryTopics[0], fixtureMemoryTopics[2]])
        for (const value of Object.values(topic)) expect(sent).toContain(value);
      expect(sent).not.toContain('DSS');
    } else {
      expect(response.request().postDataJSON()).not.toHaveProperty('memoryTopicIds');
      expect(sent).toBe(first);
    }
    await captureMemoryPrompt(info, sent);
    await expect(form).toHaveCount(0);
    await expect(overview.dialog.getByRole('heading', { name: first, exact: !split })).toBeVisible();
    await expect(page).toHaveURL(url);
    if (!split) {
      await overview.detail.getByRole('button', { name: '返回任务全览' }).tap();
      await expect(overview.search).toHaveValue(localTitle);
    }
  });
}
