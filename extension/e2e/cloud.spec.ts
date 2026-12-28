// AskThePage Cloud, end to end (PROJECT_PLAN.md §24.5b): sign in (Google faked by the e2e build and backend), free
// questions until the daily limit, then a friendly "use your own key", which keeps you going; your account's free
// questions in Settings; and "Delete my data". Backend: backend/scripts/e2e_server.py --hosted (2 free questions).
import { type BrowserContext, chromium, expect, type Page, test, type Worker } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXTENSION = resolve(import.meta.dirname, '../.output/chrome-mv3-e2e');
const SITE = 'http://127.0.0.1:8788/pricing.html';

declare const chrome: { tabs: { query(q: { url: string }): Promise<{ id?: number }[]> } };

let context: BrowserContext;
let worker: Worker;
let profile: string;
let PAGE: string;

test.beforeEach(async () => {
  PAGE = `${SITE}?run=${crypto.randomUUID()}`;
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

async function openPanel(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(PAGE);
  const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0]?.id, PAGE);
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html?tabId=${tabId}`);
  return panel;
}

async function ask(panel: Page, q: string) {
  const input = panel.getByLabel('Ask a question');
  await input.fill(q);
  await input.press('Enter');
}

test('sign in, use the free questions, then continue with your own key', async () => {
  const panel = await openPanel();

  // sign-in needs the terms first
  const signIn = panel.getByRole('button', { name: 'Sign in with Google' });
  await expect(signIn).toBeDisabled();
  await expect(panel.getByText('2 free questions a day')).toBeVisible();
  await panel.getByRole('checkbox').check();
  await signIn.click();

  // signed in: the page's turn (no key needed for the free questions)
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible();
  await ask(panel, 'How much is the Pro plan?');
  // the first answer on a fresh server also loads its model libraries: allow a cold start
  await expect(panel.getByText('The Pro plan costs $12 per month').first()).toBeVisible({ timeout: 20_000 });
  await ask(panel, 'And per year?');
  await expect(panel.getByText('The Pro plan costs $12 per month')).toHaveCount(2);

  // the third: today's free questions are used up, said kindly, with the way forward
  await ask(panel, 'Anything else?');
  await expect(panel.getByText('Free questions used up for today')).toBeVisible();
  await panel.getByRole('button', { name: 'Use your own key' }).click();

  // your own key: questions don't count any more
  await panel.getByRole('button', { name: /^Groq/ }).click();
  await panel.getByLabel('Groq API key').fill('e2e-good-key-0123456789');
  await panel.getByRole('button', { name: 'Check & save' }).click();
  await expect(panel.getByText('Works', { exact: true })).toBeVisible({ timeout: 15_000 }); // a real key check can take seconds
  await expect(panel.getByText(/Free questions today: 0 of 2 left/)).toBeVisible();
  await panel.getByRole('button', { name: 'Back to the chat' }).click();
  await ask(panel, 'One more?');
  await expect(panel.getByText('Your Groq model says: The Pro plan costs $12 per month')).toBeVisible();
});

test('delete my data signs you out and removes your pages', async () => {
  const panel = await openPanel();
  await panel.getByRole('checkbox').check();
  await panel.getByRole('button', { name: 'Sign in with Google' }).click();
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible();

  await panel.getByRole('button', { name: 'AI providers and keys' }).click();
  await expect(panel.getByText('Signed in to')).toBeVisible();
  await panel.getByRole('button', { name: 'Delete my data' }).click();
  await panel.getByRole('button', { name: 'Delete everything' }).click();
  await expect(panel.getByText('Connect AskThePage')).toBeVisible(); // signed out

  // signing in again starts over: the page has to be chosen again (it was deleted)
  await panel.getByRole('checkbox').check();
  await panel.getByRole('button', { name: 'Sign in with Google' }).click();
  await expect(panel.getByText('Use this page?')).toBeVisible();
});
