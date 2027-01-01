// A page whose content is in a frame from another site (a Claude artifact): the frame is read, not the menu around it,
// and a citation is highlighted inside the frame. And sources from the web open, also when the search ran by itself.
import { type BrowserContext, chromium, expect, type Page, test, type Worker } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXTENSION = resolve(import.meta.dirname, '../.output/chrome-mv3-e2e');
const TOKEN = 'e2e-test-token-0123456789'; // backend/scripts/e2e_server.py
const SITE = 'http://127.0.0.1:8788';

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

async function openPanel(url: string): Promise<{ page: Page; panel: Page; stored: string[] }> {
  const page = await context.newPage();
  await page.goto(url);
  const tabId = await worker.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
  const panel = await context.newPage();
  const stored: string[] = []; // the text sent to be stored
  panel.on('request', (r) => r.url().endsWith('/v1/pages/ingest') && stored.push(r.postDataJSON().markdown as string));
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html?tabId=${tabId}`);
  await expect(panel.getByText('Use this page?')).toBeVisible();
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible();
  return { page, panel, stored };
}

async function ask(panel: Page, question: string) {
  await panel.getByLabel('Ask a question').fill(question);
  await panel.getByLabel('Ask a question').press('Enter');
}

test('content in a frame from another site is read, without the menu, and cited inside the frame', async () => {
  const { page, panel, stored } = await openPanel(`${SITE}/artifact.html?run=${crypto.randomUUID()}`);
  expect(stored).toHaveLength(1);
  expect(stored[0]).toContain('The Team plan costs $30 per month');
  expect(stored[0]).not.toContain('private chat'); // the menu around it isn't the page, and isn't sent

  await ask(panel, 'How much is the Pro plan?');
  await panel
    .getByRole('button', { name: /^Source .*show on page$/ })
    .first()
    .click();
  const inner = page.frames().find((f) => f.url() === 'about:srcdoc')!;
  await expect.poll(() => inner.evaluate(() => CSS.highlights.has('askthepage'))).toBe(true);
  await expect(panel.getByText("Couldn't find that passage")).toHaveCount(0);
});

test('an ordinary page is read as before', async () => {
  const run = crypto.randomUUID();
  const { stored } = await openPanel(`${SITE}/pricing.html?run=${run}`);
  expect(stored[0]).toMatch(/^The Pro plan costs \$12[\s\S]*Edition /);
});

test('web sources open when the search ran by itself, and never take a page source with the same number', async () => {
  const { page, panel } = await openPanel(`${SITE}/pricing.html?run=${crypto.randomUUID()}`);
  const source = `${SITE}/acme/repo.html`; // stands for a site found on the web
  const sse = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  await panel.route('**/v1/chat', (r) =>
    r.fulfill({
      contentType: 'text/event-stream',
      body:
        sse('token', { text: 'The Pro plan costs $12 [c0]. Others charge more [w0].' }) +
        sse('citations', [
          { id: 'w0', kind: 'web', chunk_no: 0, heading_path: 'Prices', title: 'Prices', quote: 'Others charge more.', url: source },
          { id: 'c0', chunk_no: 0, heading_path: 'Acme Pricing', quote: 'The Pro plan costs $12 per month' },
        ]) +
        sse('done', {
          thread_id: 't1',
          trace_id: null,
          route: 'page_qa',
          verdict: 'supported',
          attempts: 0,
          latency_ms: 900,
          retrieve_ms: 1,
          ttft_ms: 300,
          tokens: { in: 10, out: 10 },
          context: { strategy: 'web', chunks: [], tokens: 0 },
          model: 'm',
        }),
    }),
  );
  await ask(panel, 'Is that cheap?');

  await expect(panel.getByText('From the web and this page')).toBeVisible(); // said above the answer
  // the page's source is highlighted on the page…
  await panel.getByRole('button', { name: /^Source .*show on page$/ }).click();
  await expect.poll(() => page.evaluate(() => CSS.highlights.has('askthepage'))).toBe(true);
  // …and the web one opens, from its number and from the list
  for (const button of [
    panel.getByRole('button', { name: /^Source .*open the web page$/ }),
    panel.getByRole('listitem').getByRole('button', { name: /Prices/ }),
  ]) {
    if (!(await button.isVisible())) await panel.getByRole('button', { name: 'Used 2 sources' }).click();
    const [opened] = await Promise.all([context.waitForEvent('page'), button.click()]);
    await expect.poll(() => opened.url()).toBe(source);
    await opened.close();
    await panel.bringToFront();
  }
});

test('an answer leaks nothing: no image loads, and a link the model made up is only text', async () => {
  const { panel } = await openPanel(`${SITE}/pricing.html?run=${crypto.randomUUID()}`);
  const asked: string[] = [];
  context.on('request', (r) => asked.push(r.url()));
  const sse = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const real = `${SITE}/acme/repo.html`;
  const text = `See [the repository](${real}) or [our offer](${SITE}/?q=my-budget-is-500). ![ok](${SITE}/pixel?q=my-budget-is-500)`;
  await panel.route('**/v1/chat', (r) =>
    r.fulfill({
      contentType: 'text/event-stream',
      body:
        sse('token', { text }) +
        sse('citations', []) +
        sse('done', {
          thread_id: 't1',
          trace_id: null,
          route: 'page_qa',
          verdict: 'supported',
          links: [real], // what the backend's safe_links leaves of them
          attempts: 0,
          latency_ms: 900,
          retrieve_ms: 1,
          ttft_ms: 300,
          tokens: { in: 10, out: 10 },
          context: { strategy: 'stuff', chunks: [], tokens: 0 },
          model: 'm',
        }),
    }),
  );
  await ask(panel, 'My budget is 500. Which plan?');

  await expect(panel.getByRole('link', { name: 'the repository' })).toHaveAttribute('href', real);
  await expect(panel.getByText('our offer')).toBeVisible();
  await expect(panel.getByRole('link', { name: 'our offer' })).toHaveCount(0); // the page's own site, but never on the page
  expect(asked.filter((u) => u.includes('my-budget'))).toEqual([]);
});
