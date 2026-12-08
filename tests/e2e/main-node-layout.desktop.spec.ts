import { writeFile } from 'node:fs/promises';
import { appendExecutions, executionEvent } from '../execution-fixture.js';
import { ids } from '../fixture.js';
import { openMainNodeList } from './main-node-sessions-fixture.js';
import { expect, test } from './monitor.js';
import { MainNodeShortcutsPage } from './pages/main-node-shortcuts.js';

test('Main Node uses the available width while keeping list, editor and records reachable', async ({
  page,
  signedIn: _signedIn,
  monitor,
}, info) => {
  const title = '优化 Main Node 小屏布局';
  const longTitle = '核对小屏任务台的筛选和会话标题是否仍然容易找到';
  const executionTitle = '验证笔记本与平板的会话详情布局';
  const source = await monitor.addWorkspace('rt-pc', title);
  const target = await monitor.addWorkspace('mac-mini', executionTitle);
  source.data.state.prepare('UPDATE threads SET title=? WHERE id=?').run(longTitle, ids.archived);
  const longLine =
    'const responsiveLayoutSample = "' + 'main-node/session-detail/'.repeat(10) + '";';
  source.data.append(
    [
      '调整任务台左右边距和主会话列表后，长段落仍按视区宽度换行。会话详情与编辑器共用释放的宽度，搜索、筛选、状态和执行记录仍可通过原有入口操作。',
      '```ts\n' + longLine + '\n```',
    ].join('\n\n'),
  );
  target.data.append('已打开隔离工作空间的执行会话。');
  appendExecutions(
    source.data.home,
    ids.modern,
    executionEvent(target.id),
    executionEvent(target.id, { target: ids.legacy }),
  );

  const list = await openMainNodeList(page, source.id);
  const selected = list.getByRole('link', { name: title, exact: true });
  await selected.click();
  const selectedUrl = page.url();
  const detail = page.getByRole('region', { name: '会话详情', exact: true });
  const editor = detail.getByRole('textbox', { name: '发送给 Codex 的消息' });
  const code = detail.locator('pre').filter({ hasText: longLine });
  const aside = page.getByRole('complementary', { name: '执行记录', exact: true });
  const trigger = page.getByRole('button', { name: '执行记录', exact: true });
  const sheet = page.getByRole('dialog', { name: '执行记录', exact: true });
  const draft = '复核小屏会话中长段落、代码和编辑器的显示效果';
  const screenshots = new MainNodeShortcutsPage(page);
  await editor.fill(draft);
  const measurements = [];

  for (const viewport of [
    { width: 1536, height: 864 },
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    const phone = viewport.width <= 760;
    const hasAside = viewport.width > 1100;
    await expect(hasAside ? aside : trigger).toBeVisible();
    if (phone) await expect(list).toBeHidden();
    else await expect(list).toBeVisible();
    await expect(editor).toHaveValue(draft);
    await expect(editor).toBeInViewport({ ratio: 0.95 });
    await code.scrollIntoViewIfNeeded();
    expect(await code.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);

    const content = (await page.locator('.main-node-content').boundingBox())!;
    const listBox = phone ? undefined : (await list.boundingBox())!;
    const readerBox = (await detail.boundingBox())!;
    const editorBox = (await editor.boundingBox())!;
    const rightGutter = viewport.width - content.x - content.width;
    expect(rightGutter).toBeCloseTo(content.x, 1);
    if (listBox) {
      const header = (await page.locator('.main-node-header').boundingBox())!;
      expect(header.x).toBeCloseTo(content.x, 1);
      expect(header.width).toBeCloseTo(content.width, 1);
      expect(content.x).toBeLessThanOrEqual(16);
      expect(listBox.width).toBeLessThanOrEqual(300);
      expect(readerBox.width).toBeGreaterThan(viewport.width * (hasAside ? 0.58 : 0.75));
      await expect(selected).toHaveAttribute('aria-current', 'page');
      await expect(list.getByRole('textbox', { name: '搜索主会话' })).toBeInViewport({ ratio: 1 });
      await expect(list.getByRole('button', { name: '已归档', exact: true })).toBeInViewport({
        ratio: 1,
      });
    }
    measurements.push({
      viewport,
      leftGutter: content.x,
      rightGutter,
      listWidth: listBox?.width ?? 0,
      detailWidth: readerBox.width,
      editorWidth: editorBox.width,
    });
    await screenshots.screenshot(info, `main-node-${viewport.width}`);

    if (!hasAside) await trigger.click();
    await (hasAside ? aside : sheet)
      .getByRole('button', { name: executionTitle, exact: true })
      .click();
    const execution = page.getByRole('dialog', { name: '执行会话详情', exact: true });
    await expect(execution.getByText('已打开隔离工作空间的执行会话。')).toBeVisible();
    await execution.getByRole('button', { name: '关闭执行会话详情' }).click();
    if (!hasAside) await sheet.getByRole('button', { name: '关闭执行记录' }).click();
    await expect(page).toHaveURL(selectedUrl);
    await expect(editor).toHaveValue(draft);
  }

  await page.getByRole('link', { name: '返回主会话列表' }).click();
  await expect(selected).toBeVisible();
  const phoneListWidth = (await list.boundingBox())!.width;
  await selected.click();
  await expect(editor).toHaveValue(draft);

  await page.setViewportSize({ width: 1280, height: 800 });
  await list.getByRole('button', { name: '已归档', exact: true }).click();
  await list.getByRole('textbox', { name: '搜索主会话' }).fill('核对小屏任务台');
  const archived = list.getByRole('link', { name: longTitle, exact: true });
  await expect(archived).toHaveAccessibleDescription(/已归档/);
  await archived.press('Enter');
  await expect(detail.getByRole('heading', { name: longTitle, exact: true })).toBeVisible();
  await expect(archived).toHaveAttribute('aria-current', 'page');

  await writeFile(
    info.outputPath('main-node-widths.json'),
    JSON.stringify(
      {
        viewports: measurements,
        phoneListWidth,
      },
      null,
      2,
    ),
  );
});
