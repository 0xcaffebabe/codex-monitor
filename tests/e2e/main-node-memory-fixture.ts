import { writeFile } from 'node:fs/promises';
import type { Locator, Page, TestInfo } from '@playwright/test';
import type { fixture } from '../fixture.js';
import { expect } from './monitor.js';

export const memoryTrigger = (form: Locator) =>
  form.getByRole('button', { name: '记忆主题（可选）', exact: true });

export async function openMemoryPicker(form: Locator) {
  await memoryTrigger(form).click();
  const picker = form.getByRole('dialog', { name: '选择记忆主题' });
  await expect(picker).toBeVisible();
  return picker;
}

export async function expectMemoryWidth(page: Page, ...surfaces: Locator[]) {
  const width = page.viewportSize()!.width;
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  for (const surface of surfaces) {
    const bounds = (await surface.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    expect(await surface.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  }
}

export function fixtureUserMessages(data: ReturnType<typeof fixture>, sessionId: string) {
  return data.hist.prepare(
    "SELECT item_json FROM thread_items WHERE thread_id=? AND json_extract(item_json, '$.type')='userMessage' ORDER BY rollout_ordinal",
  ).all(sessionId).map(({ item_json }) => JSON.parse(String(item_json)).content[0].text as string);
}

export async function captureMemoryPrompt(info: TestInfo, prompt: string) {
  const path = info.outputPath('first-user-message.txt');
  await writeFile(path, prompt);
  await info.attach('first-user-message', { path, contentType: 'text/plain' });
}

export function waitForMainNodeCreation(page: Page) {
  return page.waitForResponse((response) =>
    response.request().method() === 'POST' &&
    /^\/api\/main-node\/[^/]+\/sessions$/.test(new URL(response.url()).pathname));
}
