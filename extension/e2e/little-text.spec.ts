// A page that could hardly be read (only a menu, or drawn on a canvas): the panel says so before and after "Use this
// page", and tells the backend, which then asks before it searches the web (backend/tests/test_web.py).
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

async function openPanel(url: string): Promise<{ page: Page; panel: Page; asked: Record<string, unknown>[] }> {
  const page = await context.newPage();
  await page.goto(url);
  const tabId = await worker.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
  const panel = await context.newPage();
  const asked: Record<string, unknown>[] = [];
  panel.on('request', (r) => r.url().endsWith('/v1/chat') && asked.push(r.postDataJSON()));
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html?tabId=${tabId}`);
  return { page, panel, asked };
}

test('almost no text: says so, and reads it again once there is some', async () => {
  const { page, panel, asked } = await openPanel(`${SITE}/menu.html?run=${crypto.randomUUID()}`);
  await expect(panel.getByText('I found almost no text on this page')).toBeVisible();
  await expect(panel.getByText('Use this page?')).toHaveCount(0);

  // a question asked now gets a reply that says the same
  await panel.getByLabel('Ask a question').fill('How much is the Pro plan?');
  await panel.getByLabel('Ask a question').press('Enter');
  await expect(panel.getByText("I probably can't answer from it")).toBeVisible();

  await page.locator('#open').click();
  await panel.getByRole('button', { name: 'Read again' }).click();
  await expect(panel.getByText('Use this page?')).toBeVisible(); // the usual card: it has text now
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('The Pro plan costs $12 per month')).toBeVisible();
  await expect(panel.getByText('almost no text')).toHaveCount(0);
  expect(asked).toHaveLength(1);
  expect(asked[0]).not.toHaveProperty('little_text');
});

test('drawn on a canvas: usable anyway, with the note above the chat, and the backend is told', async () => {
  const { panel, asked } = await openPanel(`${SITE}/drawn.html?run=${crypto.randomUUID()}`);
  await expect(panel.getByText('This page is drawn as a picture')).toBeVisible();
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible();
  await expect(panel.getByText(/This page is drawn as a picture\. I can read only a little/)).toBeVisible();
  await panel.getByLabel('Ask a question').fill('How much is the Pro plan?');
  await panel.getByLabel('Ask a question').press('Enter');
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toMatchObject({ little_text: 'drawn' });
});
