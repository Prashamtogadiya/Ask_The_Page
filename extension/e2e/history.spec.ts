// Conversations outlive the panel: reopened, the page's conversation is there and goes on where it was.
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
  storage: { local: { get(k: null): Promise<object>; set(v: object): Promise<void> } };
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

async function openPanel(url: string): Promise<Page> {
  const tabId = await worker.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html?tabId=${tabId}`);
  return panel;
}
async function ask(panel: Page, question: string) {
  await panel.getByLabel('Ask a question').fill(question);
  await panel.getByLabel('Ask a question').press('Enter');
}
const saved = () =>
  worker.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith('conversation:')));

test('closed and opened again: the conversation is there, goes on, and is gone after New chat', async () => {
  const url = `${SITE}?run=${crypto.randomUUID()}`;
  await (await context.newPage()).goto(url);
  let panel = await openPanel(url);
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible();
  await ask(panel, 'How much is the Pro plan?');
  await expect(panel.getByRole('button', { name: /^Source .*show on page$/ })).toBeVisible();
  await expect.poll(saved).toHaveLength(1);
  await panel.close();

  panel = await openPanel(url);
  await expect(panel.getByText('How much is the Pro plan?')).toBeVisible();
  await expect(panel.getByText('The Pro plan costs $12 per month')).toBeVisible();
  await expect(panel.getByRole('button', { name: /^Source .*show on page$/ })).toBeVisible();

  // the next question goes on in the same conversation
  const sent = panel.waitForRequest((r) => r.url().endsWith('/v1/chat'));
  await ask(panel, 'And for a year?');
  expect((await sent).postDataJSON().thread_id).toBeTruthy();
  await expect(panel.getByText('The Pro plan costs $12 per month')).toHaveCount(2);

  await panel.getByRole('button', { name: 'New chat' }).click();
  await expect(panel.getByText('How much is the Pro plan?')).toHaveCount(0);
  await expect.poll(saved).toHaveLength(0);
  await panel.close();
  panel = await openPanel(url);
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible();
  await expect(panel.getByText('How much is the Pro plan?')).toHaveCount(0);
});

test('closed while it was answering: the question is still there, to ask again', async () => {
  const url = `${SITE}?run=${crypto.randomUUID()}`;
  await (await context.newPage()).goto(url);
  let panel = await openPanel(url);
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible();
  await panel.route('**/v1/chat', () => {}); // no answer yet
  await ask(panel, 'How much is the Pro plan?');
  await expect.poll(saved).toHaveLength(1);
  await panel.close();

  panel = await openPanel(url);
  await expect(panel.getByText('How much is the Pro plan?')).toBeVisible();
  await panel.getByRole('button', { name: 'Ask again' }).click();
  await expect(panel.getByText('The Pro plan costs $12 per month')).toBeVisible();
  await expect(panel.getByText('How much is the Pro plan?')).toHaveCount(1);
});

test('"Forget this page" takes its conversation along', async () => {
  const url = `${SITE}?run=${crypto.randomUUID()}`;
  await (await context.newPage()).goto(url);
  const panel = await openPanel(url);
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await ask(panel, 'How much is the Pro plan?');
  await expect(panel.getByText('The Pro plan costs $12 per month')).toBeVisible();
  await expect.poll(saved).toHaveLength(1);
  await panel.getByRole('button', { name: 'Where your data goes' }).click();
  await panel.getByRole('button', { name: 'Forget this page' }).click();
  await panel.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(panel.getByText('Use this page?')).toBeVisible();
  await expect.poll(saved).toHaveLength(0);
});
