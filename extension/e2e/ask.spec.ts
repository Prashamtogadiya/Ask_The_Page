// The main path, end to end: connect, choose to send the page, ask, get a streamed answer with a citation, and
// click the citation to highlight the quote on the page.
import { type BrowserContext, chromium, expect, type Page, test, type Worker } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXTENSION = resolve(import.meta.dirname, '../.output/chrome-mv3-e2e');
const TOKEN = 'e2e-test-token-0123456789'; // backend/scripts/e2e_server.py
const SITE = 'http://127.0.0.1:8788/pricing.html';

declare const chrome: { tabs: { query(q: { url: string; active?: boolean }): Promise<{ id?: number }[]> } };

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
  await panel.getByRole('button', { name: /My own backend/ }).click();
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

  // the animated background is drawn off the panel's thread (a worker owns the canvas) and has drawn its scene
  await expect(panel.locator('canvas[data-scene="worker"][data-drawn]')).toHaveCount(1);

  // the citation highlights the quote on the page (a click also ripples the background; it never takes the click)
  await cite.click();
  await expect.poll(() => page.evaluate(() => CSS.highlights.has('askthepage'))).toBe(true);
  const highlighted = await page.evaluate(() => [...(CSS.highlights.get('askthepage') ?? [])].map((r) => r.toString()).join(' '));
  expect(highlighted).toContain('Pro plan costs $12 per month');
});

test('attach images by upload, paste and drop, and ask about them', async () => {
  const page = await context.newPage();
  await page.goto(PAGE);
  const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({ url, active: true }))[0]?.id, PAGE);
  expect(tabId).toBeTruthy();
  const extensionId = new URL(worker.url()).host;
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tabId=${tabId}`);
  await connect(panel);

  // a real picture: a PNG of the page (the panel re-encodes it as JPEG before sending)
  const png = await page.screenshot();
  // the thumbnails of prepared images (a placeholder shows while one is prepared)
  const toSend = panel.getByRole('img', { name: /^Image \d to send$/ });

  // 1. upload
  await panel.locator('input[type="file"]').setInputFiles({ name: 'pricing.png', mimeType: 'image/png', buffer: png });
  await expect(toSend).toHaveCount(1);

  // 2. paste (a snip on the clipboard), 3. drop on the panel
  const b64 = png.toString('base64');
  const give = (how: 'paste' | 'drop') =>
    panel.evaluate(
      async ([data, how]) => {
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], 'snip.png', { type: 'image/png' }));
        if (how === 'paste') {
          document
            .querySelector('textarea')!
            .dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        } else {
          const main = document.querySelector('main')!;
          for (const type of ['dragenter', 'dragover', 'drop'])
            main.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
        }
      },
      [b64, how] as const,
    );
  await give('paste');
  await expect(toSend).toHaveCount(2);
  await give('drop');
  await expect(toSend).toHaveCount(3);

  // a fourth is refused, with the reason; the upload button stops too
  await give('paste');
  await expect(panel.getByText('Up to 3 images per question.')).toBeVisible();
  await expect(toSend).toHaveCount(3);
  await panel.getByRole('button', { name: 'Add images and quick actions' }).click(); // in the "+" menu
  await expect(panel.getByRole('menuitem', { name: /Up to 3 images/ })).toHaveAttribute('aria-disabled', 'true');
  await panel.keyboard.press('Escape');

  // remove one, then send with nothing typed: it asks what they show, and both images reach the vision model
  await panel.getByRole('button', { name: 'Remove image 3' }).click();
  await expect(toSend).toHaveCount(2);
  await panel.getByRole('button', { name: 'Send' }).click();
  await expect(panel.getByText('What do these images show?')).toBeVisible();
  await expect(panel.getByRole('list', { name: 'Attached images' }).getByRole('listitem')).toHaveCount(2);
  await expect(panel.getByText('Looking at 2 image(s), the Pro plan costs $12 per month')).toBeVisible();
  await expect(toSend).toHaveCount(0); // sent once, then gone from the input

  // the next question goes without them
  const input = panel.getByLabel('Ask a question');
  await input.fill('And the free plan?');
  await input.press('Enter');
  await expect(panel.getByText('The Pro plan costs $12 per month').last()).toBeVisible();
  await expect(panel.getByRole('list', { name: 'Attached images' })).toHaveCount(1);
});
