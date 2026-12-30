// Ask about a repository's code, end to end (PROJECT_PLAN.md §25.2): on a GitLab-style repository page (the e2e
// build treats its local test site as a forge), index the code with the browser's own download, follow the job,
// ask, and open a citation at the file's lines. Backend: backend/scripts/e2e_server.py (jobs in memory).
import { type BrowserContext, chromium, expect, test, type Worker } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXTENSION = resolve(import.meta.dirname, '../.output/chrome-mv3-e2e');
const TOKEN = 'e2e-test-token-0123456789';
const REPO_PAGE = 'http://127.0.0.1:8788/acme/demo/-/tree/main';

declare const chrome: {
  tabs: { query(q: { url?: string }): Promise<{ id?: number; url?: string; pendingUrl?: string }[]> };
  storage: { local: { get(k: null): Promise<Record<string, unknown>> } };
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
});

test.afterEach(async () => {
  await context?.close();
  rmSync(profile, { recursive: true, force: true });
});

test('index a repository and ask about its code, with citations that open the file at its lines', async () => {
  const page = await context.newPage();
  await page.goto(REPO_PAGE);
  const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0]?.id, REPO_PAGE);
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html?tabId=${tabId}`);
  await panel.getByRole('button', { name: /My own backend/ }).click();
  await panel.getByPlaceholder('API_TOKEN').fill(TOKEN);
  await panel.getByRole('button', { name: 'Save' }).click();

  // the repository page offers its code, next to the page itself
  await expect(panel.getByText('Ask about the code')).toBeVisible();
  await expect(panel.getByText('acme/demo', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Index the code' }).click();

  // downloaded, uploaded, indexed as a background job: then the code is what you ask about
  await expect(panel.getByText(/Code ready|^Code$/).first()).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByText('Ask about the code')).toHaveCount(0);
  const ask = panel.getByLabel('Ask a question');
  await ask.fill('What does get_page return?');
  await ask.press('Enter');
  await expect(panel.getByText('The Pro plan costs $12 per month').first()).toBeVisible({ timeout: 20_000 });

  // the page itself is read meanwhile (this one says almost nothing, so its reading takes longest): that result comes
  // after the code is ready, and must not replace it
  await panel.waitForTimeout(3500);
  await expect(panel.getByText(/(Use|Index) this page\?/)).toHaveCount(0);

  // a code citation opens the file at that commit, at its lines (links are https, as on any real forge: the test
  // answers for the local test site)
  // (the tab is created by the extension itself: ask Chrome for its address rather than watch its traffic)
  await panel.getByRole('button', { name: /^Source .*show on page$/ }).first().click();
  const fileTab = async () =>
    (await worker.evaluate(async () => (await chrome.tabs.query({})).map((x) => x.pendingUrl || x.url || ''))).find(
      (u) => u.includes('/-/blob/'),
    );
  let found: string | undefined;
  await expect.poll(async () => (found = await fileTab()), { timeout: 10_000 }).toBeTruthy();
  expect(found).toMatch(/^https:\/\/127\.0\.0\.1:8788\/acme\/demo\/-\/blob\/e2e0{37}\/README\.md#L1-3$/);

  // No reranker on this backend and no Jina key: a one-time tip under the answer, gone for good once dismissed
  const tip = panel.getByRole('note').filter({ hasText: 'a free Jina key ranks' });
  await expect(tip).toBeVisible();
  await tip.getByRole('button', { name: 'Dismiss this tip' }).click();
  await expect(tip).toHaveCount(0);
  const prefs = await worker.evaluate(async () => (await chrome.storage.local.get(null)).providerPrefs as { dismissed?: string[] });
  expect(prefs.dismissed).toContain('rerank-tip'); // saved, so it never shows again
});
