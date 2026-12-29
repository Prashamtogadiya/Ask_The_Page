// Chat threads, end to end (PROJECT_PLAN.md §24.7, C1): on a chat app's page the panel reads nothing until asked,
// then reads the whole conversation, scrolling up for older messages (the test page loads 30 at a time, like
// WhatsApp Web does).
import { type BrowserContext, chromium, expect, type Page, test, type Worker } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXTENSION = resolve(import.meta.dirname, '../.output/chrome-mv3-e2e');
const TOKEN = 'e2e-test-token-0123456789';
const CHAT = 'http://127.0.0.1:8788/whatsapp.html';

declare const chrome: { tabs: { query(q: { url: string }): Promise<{ id?: number }[]> } };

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
});

test.afterEach(async () => {
  await context?.close();
  rmSync(profile, { recursive: true, force: true });
});

async function openPanel(url: string): Promise<{ panel: Page; sent: string[] }> {
  const page = await context.newPage();
  await page.goto(url);
  const tabId = await worker.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0]?.id, url);
  const panel = await context.newPage();
  const sent: string[] = [];
  panel.on('request', (r) => /\/v1\/(pages|chats)/.test(r.url()) && sent.push(new URL(r.url()).pathname));
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html?tabId=${tabId}`);
  await panel.getByRole('button', { name: /My own backend/ }).click();
  await panel.getByPlaceholder('API_TOKEN').fill(TOKEN);
  await panel.getByRole('button', { name: 'Save' }).click();
  return { panel, sent };
}

test('a WhatsApp chat: nothing is sent until asked; then all 120 messages are read, stored and asked about', async () => {
  test.setTimeout(120_000);
  const { panel, sent } = await openPanel(CHAT);
  await expect(panel.getByText('WhatsApp chat:')).toBeVisible({ timeout: 15_000 });
  await expect(panel.getByText('Family')).toBeVisible();
  await expect(panel.getByText(/30 messages showing/)).toBeVisible();
  expect(sent).toEqual([]); // a private conversation: not a word sent to the backend so far

  await panel.getByRole('button', { name: 'Read this chat' }).click();
  // 30 in the page + 90 loaded by scrolling up; then stored on the backend, ready for questions
  await expect(panel.getByText(/120 messages · 3 people/)).toBeVisible({ timeout: 60_000 });
  expect(sent).toEqual(['/v1/chats/ingest']); // once, and only after the click
  // its knowledge graph is built in the background, and the status line says when it's ready
  await expect(panel.getByText(/graph: 1 topic, 0 decisions/)).toBeVisible({ timeout: 30_000 });
  // suggestions for a conversation rotate in the empty input
  await expect(panel.getByLabel('Ask a question')).toHaveAttribute('placeholder', /Try: (What was decided|Who sent the most messages|Summarize the last day|What is still open)\?/);

  const ask = panel.getByLabel('Ask a question');
  await ask.fill('Who talked about message number 7?');
  await ask.press('Enter');
  await expect(panel.getByText('The Pro plan costs $12 per month').first()).toBeVisible({ timeout: 20_000 }); // the fake model's answer
});

test('a chat that redraws its rows as you scroll, like Teams: every message once, none lost, in order', async () => {
  test.setTimeout(120_000);
  const { panel } = await openPanel('http://127.0.0.1:8788/teams.html');
  // not a site with a reader of its own: it opens as a page, which offers to be read as a conversation
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await panel.getByRole('button', { name: 'Read as a conversation' }).click();
  await expect(panel.getByText(/40 messages showing/)).toBeVisible({ timeout: 15_000 });
  const ingest = panel.waitForRequest((r) => r.url().endsWith('/v1/chats/ingest'), { timeout: 60_000 });
  await panel.getByRole('button', { name: 'Read this chat' }).click();
  const { messages } = (await ingest).postDataJSON() as { messages: { id: string; time: string }[] };
  expect(messages).toHaveLength(140);
  expect(new Set(messages.map((m) => m.id)).size).toBe(140);
  expect(messages.map((m) => m.time)).toEqual(messages.map((m) => m.time).sort());
  await expect(panel.getByText(/140 messages · 3 people/)).toBeVisible({ timeout: 60_000 });
});
