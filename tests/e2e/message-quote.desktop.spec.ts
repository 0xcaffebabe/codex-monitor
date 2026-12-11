import { ids } from '../fixture.js';
import {
  expectFocusedDraft,
  expectQuoteBesideCopy,
  openLinkedOverview,
  quotedFinal,
  quotedProgress,
  quotedUser,
  seedMessages,
} from './message-quote-fixture.js';
import { expect, localTitle, test } from './monitor.js';

test('quotes and edits messages in the desktop Main Code overview and sends the final draft', async ({
  page,
  local,
  signedIn: _signedIn,
}, info) => {
  await page.setViewportSize({ width: 1340, height: 820 });
  seedMessages(local.data);
  const overview = await openLinkedOverview(page, local.id);
  const first = overview.getByRole('button', { name: localTitle, exact: true });
  const second = overview.getByRole('button', { name: '检查旧版本会话解析', exact: true });
  const detail = overview.getByRole('region', { name: '会话详情' });
  const draft = detail.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await first.click();
  await draft.fill('请继续核对验收清单。\n');
  const progress = detail.locator('#event-agent-1');
  const quoteProgress = await expectQuoteBesideCopy(progress);
  await progress.getByRole('button', { name: '复制消息' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(quoteProgress).toBeFocused();
  await page.keyboard.press('Enter');
  const firstDraft = '请继续核对验收清单。\n\n' + quotedProgress;
  await expectFocusedDraft(draft, firstDraft);
  await detail.locator('#event-user-1').scrollIntoViewIfNeeded();
  await draft.evaluate((element) => {
    element.scrollTop = 0;
  });
  const screenshot = info.outputPath('quoted-message-in-editor.png');
  await page.screenshot({ path: screenshot, animations: 'disabled' });
  await info.attach('quoted-message-in-editor', { path: screenshot, contentType: 'image/png' });

  await second.click();
  await expect(draft).toHaveValue('');
  await draft.fill('只属于第二个会话的草稿');
  await first.click();
  await expect(draft).toHaveValue(firstDraft);
  const quoteUser = await expectQuoteBesideCopy(detail.locator('#event-user-1'));
  await quoteUser.click();
  await expectFocusedDraft(draft, firstDraft + quotedUser);
  const quoteFinal = await expectQuoteBesideCopy(detail.locator('#event-agent-final'));
  await quoteFinal.click();
  const withQuotes = firstDraft + quotedUser + quotedFinal;
  await expectFocusedDraft(draft, withQuotes);
  await expect(
    detail.locator('#event-browser-complete').getByRole('button', { name: '引用消息' }),
  ).toHaveCount(0);

  const edited = withQuotes.replace('表格字段齐全。', '表格字段已复核。');
  await draft.fill(edited);
  await page.keyboard.insertText('请按上述引用整理验收结果。');
  const finalText = edited + '请按上述引用整理验收结果。';
  await expect(draft).toHaveValue(finalText);
  expect(local.control.sends).toBe(0);
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().includes('/api/main-node/') &&
        new URL(response.url()).pathname.endsWith(`/sessions/${ids.modern}/messages`),
    ),
    detail.getByRole('button', { name: '发送消息', exact: true }).click(),
  ]);
  expect(response.request().postDataJSON()).toMatchObject({ prompt: finalText });
  expect(await response.json()).toMatchObject({ state: 'succeeded', threadId: ids.modern });
  expect(local.control.sends).toBe(1);
  await second.click();
  await expect(draft).toHaveValue('只属于第二个会话的草稿');
});

test('ordinary detail appends a quoted draft with its attachment and locks it during the request', async ({
  page,
  local,
  signedIn: { session },
}) => {
  seedMessages(local.data, true);
  await session.open(local.id, ids.modern);
  const { detail, draft } = session;
  await draft.fill('继续执行前请核对。');
  const base = `/api/workspaces/${local.id}`;
  const [uploaded] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === base + '/uploads',
    ),
    detail.getByLabel('上传图片或文件').setInputFiles({
      name: '验收清单.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('核对导出字段'),
    }),
  ]);
  expect(uploaded.status()).toBe(201);
  const { id } = await uploaded.json();
  const user = detail.locator('#event-user-1');
  await expect(user).toContainText('请核对导出报告。');
  await (await expectQuoteBesideCopy(user)).click();
  const quotedDraft = '继续执行前请核对。\n\n' + quotedUser;
  await expectFocusedDraft(draft, quotedDraft);
  await expect(detail.getByRole('list', { name: '待发送附件' })).toContainText('验收清单.txt');

  const messages = base + `/sessions/${ids.modern}/messages`;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) => url.pathname === messages,
    async (route) => {
      await hold;
      await route.continue();
    },
    { times: 1 },
  );
  const response = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === messages,
  );
  try {
    await detail.getByRole('button', { name: '追加消息', exact: true }).click();
    await expect(draft).toBeDisabled();
    await expect(draft).toHaveValue(quotedDraft);
    await expect(detail.getByRole('button', { name: '引用消息' })).toHaveCount(0);
    await expect(user.getByRole('button', { name: '复制消息' })).toBeVisible();
  } finally {
    release();
  }
  const sent = await response;
  expect(sent.request().postDataJSON()).toMatchObject({ prompt: quotedDraft, attachments: [id] });
  expect(await sent.json()).toMatchObject({
    mode: 'append',
    state: 'succeeded',
    threadId: ids.modern,
  });
  await expect(draft).toHaveValue('');
});

test('quoting opens the running overview composer and keeps its existing draft when reopened', async ({
  page,
  local,
  signedIn: _signedIn,
}) => {
  seedMessages(local.data, true);
  await page.goto('/overview?workspace=local&view=all');
  const overview = page.getByRole('dialog', { name: '任务全览', exact: true });
  const paneLabel = '本机工作空间 · ' + localTitle;
  const pane = overview.getByRole('region', { name: paneLabel });
  await expect(pane.getByRole('button', { name: '追加消息', exact: true })).toBeVisible();
  const editor = page.getByRole('dialog', { name: paneLabel, exact: true });
  await expect(editor).toBeHidden();
  const progress = pane.getByRole('article').filter({ hasText: '表格字段齐全。' });
  await (await expectQuoteBesideCopy(progress)).click();
  const draft = editor.getByRole('textbox', { name: '发送给 Codex 的消息' });
  await expectFocusedDraft(draft, quotedProgress);
  await editor.getByRole('button', { name: '收起消息编辑器' }).click();
  await expect(editor).toBeHidden();
  const user = pane.getByRole('article').filter({ hasText: '请核对导出报告。' });
  await (await expectQuoteBesideCopy(user)).click();
  await expectFocusedDraft(draft, quotedProgress + quotedUser);
  expect(local.control.sends).toBe(0);
});
