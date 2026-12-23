// The main path, end to end: connect, choose to send the page, ask, get a streamed answer with a citation, and
// click the citation to highlight the quote on the page.
import { type BrowserContext, chromium, expect, test, type Worker } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXTENSION = resolve(import.meta.dirname, '../.output/chrome-mv3-e2e');
const TOKEN = 'e2e-test-token-0123456789'; // backend/scripts/e2e_server.py
const PAGE = 'http://127.0.0.1:8788/pricing.html';

declare const chrome: { tabs: { query(q: { url: string }): Promise<{ id?: number }[]> } };

let context: BrowserContext;
let worker: Worker;
let profile: string;

test.beforeAll(async () => {
  profile = mkdtempSync(join(tmpdir(), 'askthepage-e2e-'));
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', // the full Chromium build: it can load extensions, also headless
    args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
});

test.afterAll(async () => {
  await context?.close();
  rmSync(profile, { recursive: true, force: true });
});

test('ask about a page and follow the citation back to it', async () => {
  const page = await context.newPage();
  await page.goto(PAGE);
  const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0]?.id, PAGE);
  expect(tabId).toBeTruthy();

  // the panel, opened as a tab and pointed at the page's tab (a test can't open Chrome's side panel)
  const extensionId = new URL(worker.url()).host;
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tabId=${tabId}`);

  // first run: connect to the backend with the token
  await panel.getByPlaceholder('API_TOKEN').fill(TOKEN);
  await panel.getByRole('button', { name: 'Save' }).click();

  // nothing is sent until the user chooses to
  await expect(panel.getByText('Use this page?')).toBeVisible();
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible();

  // ask: the answer streams in, with its citation
  const input = panel.getByLabel('Ask a question');
  await input.fill('How much is the Pro plan?');
  await input.press('Enter');
  await expect(panel.getByText('How much is the Pro plan?')).toBeVisible(); // the question, in the chat
  await expect(panel.getByText('The Pro plan costs $12 per month')).toBeVisible();
  const cite = panel.getByRole('button', { name: /^Source .*show on page$/ }).first();
  await expect(cite).toBeVisible();

  // the citation highlights the quote on the page
  await cite.click();
  await expect.poll(() => page.evaluate(() => CSS.highlights.has('askthepage'))).toBe(true);
  const highlighted = await page.evaluate(() => [...(CSS.highlights.get('askthepage') ?? [])].map((r) => r.toString()).join(' '));
  expect(highlighted).toContain('Pro plan costs $12 per month');
});
