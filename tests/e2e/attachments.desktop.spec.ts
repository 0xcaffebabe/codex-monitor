import { readFile } from 'node:fs/promises';
import { ids } from '../fixture.js';
import { previewPng } from '../image-preview-fixture.js';
import { expect, test } from './monitor.js';

test('new session previews an image from the selected workspace and restores focus', async ({
  signedIn: { browserPage: page },
  monitor,
}) => {
  const remote = await monitor.addWorkspace('附件测试工作空间', '远程会话');
  const running = page.getByRole('button', { name: '查看运行中的会话' });
  await expect(running).toHaveText('2');
  await running.click();
  await page.getByRole('button', { name: '全览', exact: true }).click();
  const overview = page.getByRole('dialog', { name: '任务全览' });
  await overview.getByRole('button', { name: '新建会话', exact: true }).click();
  const composer = overview.getByRole('dialog', { name: '新建会话', exact: true });
  await composer.getByRole('tab', { name: '附件测试工作空间' }).click();
  await expect(composer.getByRole('radio', { name: 'work', exact: true })).toBeChecked();
  const draft = composer.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await draft.fill('保留这条草稿');
  await composer.getByLabel('上传图片或文件').setInputFiles({
    name: 'preview.png',
    mimeType: 'image/png',
    buffer: await previewPng(1600, 1000),
  });
  const attachment = composer.getByRole('button', { name: '预览附件 preview.png' });
  await expect(attachment.locator('img')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 650 });
  const imageResponse = page.waitForResponse((response) => {
    const { pathname, searchParams } = new URL(response.url());
    return (
      pathname.startsWith(`/api/workspaces/${remote.id}/uploads/`) &&
      searchParams.get('variant') === 'preview'
    );
  });
  await attachment.click();
  const preview = page.getByRole('dialog', { name: '附件预览' });
  const image = preview.getByRole('img', { name: 'preview.png' });
  expect((await imageResponse).ok()).toBe(true);
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(100);
  await expect(image).toBeInViewport({ ratio: 1 });

  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await expect(attachment).toBeFocused();
  await expect(draft).toHaveValue('保留这条草稿');
  await composer.getByRole('button', { name: '移除附件 preview.png' }).click();
  await expect(attachment).toHaveCount(0);
});

test('an existing session previews a restored text attachment and downloads other files', async ({
  signedIn: { browserPage: page, session },
  local,
}) => {
  await session.open(local.id, ids.modern);
  await expect(session.detail.getByRole('button', { name: '添加内容' })).toBeEnabled();
  const content = '<b>附件原始内容</b>';
  const binary = Buffer.from([0, 1, 2, 255]);
  await session.detail.getByLabel('上传图片或文件').setInputFiles([
    { name: 'notes.txt', mimeType: 'application/octet-stream', buffer: Buffer.from(content) },
    { name: 'data.bin', mimeType: 'application/octet-stream', buffer: binary },
  ]);
  const textAttachment = session.detail.getByRole('button', { name: '预览附件 notes.txt' });
  const binaryAttachment = session.detail.getByRole('button', { name: '预览附件 data.bin' });
  await expect(binaryAttachment).toBeVisible();
  await page.reload();
  await textAttachment.press('Enter');
  const preview = page.getByRole('dialog', { name: '附件预览' });
  await expect(preview.getByLabel('附件内容')).toHaveText(content);
  await preview.getByRole('button', { name: '关闭附件预览' }).click();
  await expect(textAttachment).toBeFocused();
  await binaryAttachment.click();
  await expect(preview).toContainText('此文件格式暂不支持在线预览');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    preview.getByRole('button', { name: '下载附件' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('data.bin');
  expect(await readFile(await download.path())).toEqual(binary);
  expect(local.control.sends).toBe(0);
});
