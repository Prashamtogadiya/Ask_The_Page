// Asking before the page is ready: the box is never locked. The question gets a reply saying what to choose, nothing
// is sent meanwhile, and it's answered by itself after the choice. And a busy page is read without waiting for silence.
import { type BrowserContext, chromium, expect, type Page, test, type Worker } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXTENSION = resolve(import.meta.dirname, '../.output/chrome-mv3-e2e');
const TOKEN = 'e2e-test-token-0123456789'; // backend/scripts/e2e_server.py
const SITE = 'http://127.0.0.1:8788/pricing.html';

type Tab = { id?: number; url?: string };
declare const chrome: {
  tabs: { query(q: object): Promise<Tab[]> };
  storage: { local: { set(v: object): Promise<void> } };
};

let context: BrowserContext;
let worker: Worker;
let profile: string;

test.beforeEach(async () => {
  profile = mkdtempSync(join(tmpdir(), 'askthepage-e2e-'));
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  await worker.evaluate((t) => chrome.storage.local.set({ apiToken: t, connection: { mode: 'self' } }), TOKEN);
});
test.afterEach(async () => {
  await context?.close();
  rmSync(profile, { recursive: true, force: true });
});

async function openPanel(url: string): Promise<{ page: Page; panel: Page; sent: string[] }> {
  const page = await context.newPage();
  await page.goto(url);
  const tabId = await worker.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
  const panel = await context.newPage();
  const sent: string[] = []; // what reaches the backend as a page or a question
  panel.on('request', (r) => /\/v1\/(chat|pages\/ingest)/.test(r.url()) && sent.push(new URL(r.url()).pathname));
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html?tabId=${tabId}`);
  return { page, panel, sent };
}

test('a question before choosing: a reply says what to press, then it is answered by itself', async () => {
  const { panel, sent } = await openPanel(`${SITE}?run=${crypto.randomUUID()}`);
  await expect(panel.getByText('Use this page?')).toBeVisible();
  const input = panel.getByLabel('Ask a question');
  await expect(input).toBeEnabled();
  await expect(input).toHaveAttribute('placeholder', /type your question/);

  await input.fill('How much is the Pro plan?');
  await input.press('Enter');
  await expect(panel.getByText('How much is the Pro plan?')).toBeVisible();
  await expect(panel.getByText("I haven't read this page yet, so I can't answer.")).toBeVisible();
  await expect(input).toHaveValue('');
  await panel.waitForTimeout(300);
  expect(sent).toEqual([]); // still nothing sent without a click

  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('The Pro plan costs $12 per month')).toBeVisible();
  await expect(panel.getByText("I haven't read this page yet")).toHaveCount(0);
  await expect(panel.getByText('How much is the Pro plan?')).toHaveCount(1); // asked once, shown once
  expect(sent.filter((p) => p.endsWith('/chat'))).toHaveLength(1);
});

test('two questions before choosing: both are answered, in order', async () => {
  const { panel, sent } = await openPanel(`${SITE}?run=${crypto.randomUUID()}`);
  await expect(panel.getByText('Use this page?')).toBeVisible();
  const input = panel.getByLabel('Ask a question');
  for (const q of ['How much is the Pro plan?', 'And for a year?']) {
    await input.fill(q);
    await input.press('Enter');
  }
  await expect(panel.getByText("I haven't read this page yet")).toHaveCount(1); // one reply for both
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('The Pro plan costs $12 per month')).toHaveCount(2);
  expect(sent.filter((p) => p.endsWith('/chat'))).toHaveLength(2);
});

test('leaving the page puts the question back in the box, and never asks it about another page', async () => {
  const { page, panel, sent } = await openPanel(`${SITE}?run=${crypto.randomUUID()}`);
  await expect(panel.getByText('Use this page?')).toBeVisible();
  const input = panel.getByLabel('Ask a question');
  await input.fill('How much is the Pro plan?');
  await input.press('Enter');
  await expect(panel.getByText("I haven't read this page yet")).toBeVisible();
  // (the test's panel follows one tab; the panel hears of changes in the active tab only)
  await page.goto(`${SITE}?run=${crypto.randomUUID()}`);
  await page.bringToFront();
  await page.reload();
  await expect(input).toHaveValue('How much is the Pro plan?');
  await expect(panel.getByText("I haven't read this page yet")).toHaveCount(0);
  expect(sent).toEqual([]);
});

test('a page with a clock and an ad that never stop is read without waiting for silence', async () => {
  await context.route('**/busy.html*', async (route) => {
    const res = await route.fetch({ url: `${SITE}?run=${crypto.randomUUID()}` });
    const ticking = `<div id="clock"></div><div id="ad"></div><script>setInterval(() => {
      clock.textContent = new Date().toISOString(); ad.innerHTML = '<b>' + Math.random() + '</b><style>' + 'x'.repeat(900) + '</style>';
    }, 50)</script></body>`;
    await route.fulfill({ response: res, body: (await res.text()).replace('</body>', ticking) });
  });
  const { page, panel } = await openPanel('http://127.0.0.1:8788/busy.html');
  await expect(panel.getByText('Use this page?')).toBeVisible();
  await page.waitForTimeout(3000); // now it's a page that has been open for a while
  const t0 = Date.now();
  await panel.reload();
  await expect(panel.getByText('Use this page?')).toBeVisible();
  expect(Date.now() - t0).toBeLessThan(2800); // it was over 3 s of waiting alone
});

test('a page that first says "Loading…" is read once its text has arrived', async () => {
  await context.route('**/late.html', async (route) => {
    const text = 'The Pro plan costs $12 per month. '.repeat(60);
    await route.fulfill({
      contentType: 'text/html',
      body: `<title>Late</title><main id="app">Loading…</main><script>setTimeout(() => {
        app.innerHTML = '<h1>Late</h1><p>${text}</p>'; }, 2000)</script>`,
    });
  });
  const { panel } = await openPanel('http://127.0.0.1:8788/late.html');
  await expect(panel.getByText(/Small page \(\d{3,} tokens\)/)).toBeVisible(); // its text, not the 2 tokens of "Loading…"
});
