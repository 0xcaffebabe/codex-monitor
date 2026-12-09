import { readFile } from 'node:fs/promises';
import type { Locator, Page } from '@playwright/test';
import {
  attachmentCountError,
  MAX_ATTACHMENTS,
  type Attachment,
} from '../../src/attachment-types.js';
import { ids } from '../fixture.js';
import { previewPng } from '../image-preview-fixture.js';
import { expect, test } from './monitor.js';

const originalDraft = '继续处理当前会话';
const text500 = ` ${'短'.repeat(495)}🧪 \n`;
const text501 = ` \r\n${'界'.repeat(490)}🧪e\u0301\n \t `;
const pastedFilename = /^粘贴文本-.+\.txt$/;

async function paste(
  draft: Locator,
  text: string,
  files: { name: string; type: string; bytes: number[] }[] = [],
) {
  await draft.evaluate(
    (element, { text, files }) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', text);
      for (const { name, type, bytes } of files) {
        clipboardData.items.add(new File([new Uint8Array(bytes)], name, { type }));
      }
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
      );
    },
    { text, files },
  );
}

const uploadsPath = (workspaceId: string) => `/api/workspaces/${workspaceId}/uploads`;

async function pauseNextUpload(page: Page, workspaceId: string, error?: string) {
  const origin = new URL(page.url()).origin;
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route(
    (url) => url.origin === origin && url.pathname === uploadsPath(workspaceId),
    async (route) => {
      await paused;
      if (error) await route.fulfill({ status: 503, json: { error } });
      else await route.continue();
    },
    { times: 1 },
  );
  return resume;
}

test.beforeEach(async ({ signedIn: { session }, local }) => {
  const completedAt = Math.floor(Date.now() / 1000) - 10 * 60;
  local.data.hist
    .prepare(
      "UPDATE thread_turns SET status='completed',started_at=?,completed_at=? WHERE thread_id=?",
    )
    .run(completedAt - 60, completedAt, ids.modern);
  await session.open(local.id, ids.modern);
  await expect(session.detail.getByText('继续此会话', { exact: true })).toBeVisible();
  await expect(session.detail.getByRole('button', { name: '添加内容' })).toBeEnabled();
  await session.writeDraft(originalDraft);
});

test('501 characters upload exact UTF-8 bytes while 500 characters paste into the draft', async ({
  signedIn: { browserPage: page, session },
  context,
  local,
}, testInfo) => {
  expect(text500.length).toBe(500);
  expect(text501.length).toBe(501);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate((text) => navigator.clipboard.writeText(text), text500);
  await session.draft.press('End');
  await session.draft.press('ControlOrMeta+v');
  const preservedDraft = originalDraft + text500;
  await expect(session.draft).toHaveValue(preservedDraft);
  const pending = session.detail.getByRole('list', { name: '待发送附件' });
  await expect(pending).toHaveCount(0);

  await session.draft.selectText();
  const [upload] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === uploadsPath(local.id) &&
        response.request().method() === 'POST',
    ),
    paste(session.draft, text501),
  ]);
  expect(upload.status()).toBe(201);
  const attachment: Attachment = await upload.json();
  const expectedBytes = Buffer.from(text501, 'utf8');
  expect(attachment.name).toMatch(pastedFilename);
  expect(attachment.type).toBe('text/plain;charset=utf-8');
  expect(attachment.size).toBe(expectedBytes.length);
  await expect(session.draft).toHaveValue(preservedDraft);
  expect(session.currentId()).toBe(ids.modern);
  expect(local.control.sends).toBe(0);

  await pending.getByRole('button', { name: `预览附件 ${attachment.name}` }).click();
  const preview = page.getByRole('dialog', { name: '附件预览' });
  expect(await preview.getByLabel('附件内容').textContent()).toBe(text501);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    preview.getByRole('button', { name: '下载附件' }).click(),
  ]);
  const receivedBytes = await readFile(await download.path());
  expect(receivedBytes).toEqual(expectedBytes);
  await testInfo.attach('uploaded-paste.txt', { body: receivedBytes, contentType: 'text/plain' });
  await preview.getByRole('button', { name: '关闭附件预览' }).click();

  const [sent] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname ===
          `/api/workspaces/${local.id}/sessions/${ids.modern}/messages` &&
        response.request().method() === 'POST',
    ),
    session.detail.getByRole('button', { name: '发送消息', exact: true }).click(),
  ]);
  expect(sent.request().postDataJSON()).toMatchObject({
    prompt: preservedDraft,
    attachments: [attachment.id],
  });
  expect(await sent.json()).toMatchObject({ state: 'succeeded', threadId: ids.modern });
  expect(local.control.sends).toBe(1);
  expect(session.currentId()).toBe(ids.modern);
});

test('clipboard files take precedence and a subsequent text paste waits for their uploads', async ({
  signedIn: { browserPage: page, session },
  local,
}) => {
  const { detail, draft } = session;
  const resume = await pauseNextUpload(page, local.id);
  try {
    await paste(draft, text501, [
      { name: 'screenshot.png', type: 'image/png', bytes: [...(await previewPng(32, 16))] },
      { name: 'file.bin', type: 'application/octet-stream', bytes: [0, 1, 255] },
    ]);
    await expect(detail.getByText('正在上传 screenshot.png（剩余 2 个）')).toBeVisible();
    await paste(draft, text501);
    await expect(detail.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
  } finally {
    resume();
  }

  const pending = detail.getByRole('list', { name: '待发送附件' });
  await expect(pending.getByRole('listitem')).toHaveCount(3);
  await expect(pending.getByRole('button', { name: '预览附件 screenshot.png' })).toBeVisible();
  await expect(pending.getByRole('button', { name: '预览附件 file.bin' })).toBeVisible();
  await expect(pending.getByRole('button', { name: /^预览附件 粘贴文本-.+\.txt$/ })).toHaveCount(1);
  await expect(draft).toHaveValue(originalDraft);
});

test('a failed upload keeps both the failed and queued text available as downloads', async ({
  signedIn: { browserPage: page, session },
  local,
}) => {
  const { detail, draft } = session;
  const queuedText = `${text501}\n第二次粘贴  `;
  const error = '附件上传暂不可用，请稍后再试。';
  const resume = await pauseNextUpload(page, local.id, error);
  try {
    await paste(draft, text501);
    await expect(detail.getByText(/^正在上传 粘贴文本-/)).toBeVisible();
    await paste(draft, queuedText);
  } finally {
    resume();
  }

  await expect(detail.getByRole('alert').filter({ hasText: error })).toBeVisible();
  const recovery = detail.getByRole('list', { name: '未上传的粘贴文本' });
  await expect(recovery.getByRole('link')).toHaveCount(2);
  for (const [index, text] of [text501, queuedText].entries()) {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      recovery.getByRole('link').nth(index).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(pastedFilename);
    expect(await readFile(await download.path())).toEqual(Buffer.from(text, 'utf8'));
  }
  await expect(detail.getByRole('list', { name: '待发送附件' })).toHaveCount(0);
  await expect(draft).toHaveValue(originalDraft);
  expect(local.control.sends).toBe(0);
});

test('a paste rejected by the reserved attachment limit can still be recovered', async ({
  signedIn: { browserPage: page, session },
  local,
}) => {
  const { detail, draft } = session;
  const resume = await pauseNextUpload(page, local.id);
  const recovery = detail.getByRole('list', { name: '未上传的粘贴文本' });
  try {
    await detail.getByLabel('上传图片或文件').setInputFiles(
      Array.from({ length: MAX_ATTACHMENTS }, (_, i) => ({
        name: `file-${i + 1}.txt`,
        mimeType: 'text/plain',
        buffer: Buffer.from(`File ${i + 1}`),
      })),
    );
    await expect(detail.getByText(/^正在上传 file-1\.txt/)).toBeVisible();
    await paste(draft, text501);
    await expect(detail.getByRole('alert').filter({ hasText: attachmentCountError })).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      recovery.getByRole('link').click(),
    ]);
    expect(await readFile(await download.path())).toEqual(Buffer.from(text501, 'utf8'));
  } finally {
    resume();
  }
  await expect(detail.getByRole('list', { name: '待发送附件' }).getByRole('listitem')).toHaveCount(
    MAX_ATTACHMENTS,
  );
  await recovery.getByRole('button', { name: /^移除未上传的粘贴文本/ }).click();
  await expect(recovery).toHaveCount(0);
  await expect(draft).toHaveValue(originalDraft);
});
