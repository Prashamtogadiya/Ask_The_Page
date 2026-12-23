// The main path, end to end: connect, choose to send the page, ask, get a streamed answer with a citation, and
// click the citation to highlight the quote on the page.
import { type BrowserContext, chromium, expect, type Page, test, type Worker } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXTENSION = resolve(import.meta.dirname, '../.output/chrome-mv3-e2e');
const TOKEN = 'e2e-test-token-0123456789'; // backend/scripts/e2e_server.py
const SITE = 'http://127.0.0.1:8788/pricing.html';

declare const chrome: {
  tabs: { query(q: { url: string; active?: boolean }): Promise<{ id?: number }[]> };
  windows: { create(o: { url: string; focused?: boolean }): Promise<unknown> };
};

let context: BrowserContext;
let worker: Worker;
let profile: string;

// each test starts as a new user: a fresh profile (no token, no page sent yet)
let PAGE: string; // this test's own copy of the page (see e2e/serve.mjs)

test.beforeEach(async () => {
  PAGE = `${SITE}?run=${crypto.randomUUID()}`;
  profile = mkdtempSync(join(tmpdir(), 'askthepage-e2e-'));
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', // the full Chromium build: it can load extensions, also headless
    args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
});

test.afterEach(async () => {
  await context?.close();
  rmSync(profile, { recursive: true, force: true });
});

/** First run: connect to the backend with the token, then choose to send the page (nothing is sent before). */
async function connect(panel: Page) {
  await panel.getByPlaceholder('API_TOKEN').fill(TOKEN);
  await panel.getByRole('button', { name: 'Save' }).click();
  await expect(panel.getByText('Use this page?')).toBeVisible();
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible();
}

test('ask about a page and follow the citation back to it', async () => {
  const page = await context.newPage();
  await page.goto(PAGE);
  const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0]?.id, PAGE);
  expect(tabId).toBeTruthy();

  // the panel, opened as a tab and pointed at the page's tab (a test can't open Chrome's side panel)
  const extensionId = new URL(worker.url()).host;
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tabId=${tabId}`);

  await connect(panel);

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

test('ask about what is on screen, with a screenshot', async () => {
  const page = await context.newPage();
  await page.goto(PAGE);
  const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({ url, active: true }))[0]?.id, PAGE);
  expect(tabId).toBeTruthy();

  // the panel in a window of its own: the page stays the tab showing in its window, as beside the real side panel
  // (a screenshot is of the tab in front)
  const extensionId = new URL(worker.url()).host;
  const url = `chrome-extension://${extensionId}/sidepanel.html?tabId=${tabId}`;
  const [panel] = await Promise.all([
    context.waitForEvent('page', (p) => p.url() === url),
    worker.evaluate((u) => chrome.windows.create({ url: u }), url),
  ]);

  await connect(panel);

  // switch the screenshot on, ask: the question goes with it (the fake vision model only answers when a real
  // JPEG screenshot reached it), and the switch turns itself off for the next question
  const shot = panel.getByRole('button', { name: 'Include a screenshot' });
  await expect(shot).toHaveAttribute('aria-pressed', 'false');
  await shot.click();
  await expect(shot).toHaveAttribute('aria-pressed', 'true');
  const input = panel.getByLabel('Ask a question');
  await input.fill('What does the pricing table show?');
  await input.press('Enter');
  await expect(panel.getByText('With a screenshot')).toBeVisible();
  await expect(panel.getByText('In the screenshot, the Pro plan costs $12 per month')).toBeVisible();
  await expect(shot).toHaveAttribute('aria-pressed', 'false');

  // the next question goes without one
  await input.fill('And the free plan?');
  await input.press('Enter');
  await expect(panel.getByText('The Pro plan costs $12 per month').last()).toBeVisible();
  await expect(panel.getByText('With a screenshot')).toHaveCount(1);
});
