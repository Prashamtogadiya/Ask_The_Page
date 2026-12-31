// Your own AI provider keys, end to end: first-run setup when the backend has no answer key
// of its own, the key check (a rejected key, then a working one), a question answered with the user's own key, and
// the password lock across a "browser restart". The backend fakes the providers (backend/scripts/e2e_server.py).
import { type BrowserContext, chromium, expect, type Page, test, type Worker } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXTENSION = resolve(import.meta.dirname, '../.output/chrome-mv3-e2e');
const TOKEN = 'e2e-test-token-0123456789';
const BACKEND = 'http://127.0.0.1:8787';
const SITE = 'http://127.0.0.1:8788/pricing.html';
const GOOD = 'e2e-good-key-0123456789';

declare const chrome: {
  tabs: { query(q: { url: string }): Promise<{ id?: number }[]> };
  storage: {
    local: { get(k: null): Promise<Record<string, unknown>>; set(v: Record<string, unknown>): Promise<void> };
    session: { clear(): Promise<void> };
  };
};

let context: BrowserContext;
let worker: Worker;
let profile: string;
let PAGE: string;

const setInstallationAnswer = (answer: boolean) =>
  fetch(`${BACKEND}/e2e/installation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answer }),
  });

test.beforeEach(async () => {
  PAGE = `${SITE}?run=${crypto.randomUUID()}`;
  profile = mkdtempSync(join(tmpdir(), 'askthepage-e2e-'));
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
});

const setLimited = (provider: string, on: boolean) =>
  fetch(`${BACKEND}/e2e/limit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, on }),
  });

test.afterEach(async () => {
  await setLimited('groq', false);
  await setInstallationAnswer(true); // the other tests expect the backend's own answer key
  await context?.close();
  rmSync(profile, { recursive: true, force: true });
});

async function openPanel(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(PAGE);
  const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0]?.id, PAGE);
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html?tabId=${tabId}`);
  await panel.getByRole('button', { name: /My own backend/ }).click();
  await panel.getByPlaceholder('API_TOKEN').fill(TOKEN);
  await panel.getByRole('button', { name: 'Save' }).click();
  return panel;
}

test('first run: choose a provider, check the key, and ask with it', async () => {
  await setInstallationAnswer(false); // a backend with no keys of its own, like any new self-hosted install
  const panel = await openPanel();

  await expect(panel.getByText('Choose who answers your questions')).toBeVisible();
  await expect(panel.getByText('Use this page?')).toHaveCount(0); // nothing to answer with yet
  await expect(panel.getByLabel('Ask a question')).toBeDisabled();

  await panel.getByRole('button', { name: /^OpenRouter/ }).click();
  await expect(panel.getByRole('link', { name: /openrouter\.ai/ })).toBeVisible(); // where to get a key
  const input = panel.getByLabel('OpenRouter API key');

  // a pasted line with the variable name and quotes is cleaned; a rejected key is not saved
  await input.fill('OPENROUTER_API_KEY="e2e-bad-key-0123456789"');
  await panel.getByRole('button', { name: 'Check & save' }).click();
  await expect(panel.getByRole('alert').filter({ hasText: 'rejected this key' })).toBeVisible();
  const stored = await worker.evaluate(() => chrome.storage.local.get(null));
  expect(JSON.stringify(stored)).not.toContain('e2e-bad-key');

  await input.fill(GOOD);
  await panel.getByRole('button', { name: 'Check & save' }).click();
  await expect(panel.getByText('Choose who answers your questions')).toHaveCount(0); // set up: the page's turn now
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible();

  const ask = panel.getByLabel('Ask a question');
  await ask.fill('How much is the Pro plan?');
  await ask.press('Enter');
  await expect(panel.getByText('Your OpenRouter model says: The Pro plan costs $12 per month')).toBeVisible();

  // "where your data goes" names the provider the user chose
  await panel.getByRole('button', { name: 'Where your data goes' }).click();
  await expect(panel.getByText('OpenRouter', { exact: true })).toBeVisible();
});

test('lock the keys with a password and unlock them after a restart', async () => {
  const panel = await openPanel();
  await expect(panel.getByText('Use this page?')).toBeVisible(); // the backend can answer on its own

  await panel.getByRole('button', { name: 'AI providers and keys' }).click();
  await panel.getByRole('button', { name: /^Groq/ }).click();
  await panel.getByLabel('Groq API key').fill(GOOD);
  await panel.getByRole('button', { name: 'Check & save' }).click();
  await expect(panel.getByText('Works', { exact: true })).toBeVisible({ timeout: 15_000 }); // a real key check can take seconds
  await expect(panel.getByText('e2e-goo…6789').or(panel.getByText('…6789'))).toBeVisible(); // masked, never in full

  await panel.getByRole('button', { name: 'Lock with a password' }).click();
  await panel.getByPlaceholder(/New password/).fill('correct horse');
  await panel.getByPlaceholder('Repeat it').fill('correct horse');
  await panel.getByRole('button', { name: 'Lock with this password' }).click();
  await expect(panel.getByText(/encrypted with your password/)).toBeVisible({ timeout: 15_000 });
  const stored = JSON.stringify(await worker.evaluate(() => chrome.storage.local.get(null)));
  expect(stored).not.toContain(GOOD);
  expect(stored).not.toContain('e2e-good');

  // the browser restarts: session memory is gone, so the keys are locked
  await worker.evaluate(() => chrome.storage.session.clear());
  await panel.getByRole('button', { name: 'Back to the chat' }).click();
  await expect(panel.getByText('Unlock your keys')).toBeVisible();
  await expect(panel.getByLabel('Ask a question')).toBeDisabled();
  await panel.getByLabel('Password').fill('wrong password');
  await panel.getByRole('button', { name: 'Unlock' }).click();
  await expect(panel.getByText("That password doesn't unlock your keys.")).toBeVisible({ timeout: 15_000 });
  await panel.getByLabel('Password').fill('correct horse');
  await panel.getByRole('button', { name: 'Unlock' }).click();
  await expect(panel.getByText('Use this page?')).toBeVisible({ timeout: 15_000 }); // unlocked: back to the page
  await panel.getByRole('button', { name: 'AI providers and keys' }).click();
  await expect(panel.getByText('Works', { exact: true })).toBeVisible({ timeout: 15_000 }); // a real key check can take seconds
});

test('changing the backend keeps the current connection until a new one is saved, so Cancel goes back', async () => {
  const panel = await openPanel();
  await expect(panel.getByRole('button', { name: 'Use this page' })).toBeVisible();
  await panel.getByRole('button', { name: 'AI providers and keys' }).click();
  await panel.getByRole('button', { name: 'Switch backend' }).click(); // "Change access token" without a cloud
  await expect(panel.getByText('Connect AskThePage')).toBeVisible();
  const stored = await worker.evaluate(async () => (await chrome.storage.local.get(null)).apiToken);
  expect(stored).toBe(TOKEN); // nothing removed yet
  await panel.getByRole('button', { name: 'Cancel, keep my current connection' }).click();
  await expect(panel.getByRole('button', { name: 'Use this page' })).toBeVisible();
  await panel.reload(); // and it survives a reopen of the panel
  await expect(panel.getByRole('button', { name: 'Use this page' })).toBeVisible();
});

test('web search without a Tavily key: the note says which key, and its button opens that provider', async () => {
  const panel = await openPanel();
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible({ timeout: 15_000 });
  await panel.getByLabel('Ask a question').fill('search the web for acme pricing');
  await panel.getByLabel('Ask a question').press('Enter');
  await expect(panel.getByText(/Web search needs a Tavily key/)).toBeVisible({ timeout: 20_000 });
  await panel.getByRole('button', { name: 'Add a Tavily key' }).click();
  await expect(panel.getByLabel('Tavily API key')).toBeVisible(); // Settings, opened at Tavily
});

test('Settings is a proper dialog: nothing behind it is reachable, Escape closes it, and focus goes back', async () => {
  const panel = await openPanel();
  const keysButton = panel.getByRole('button', { name: 'AI providers and keys' });
  await keysButton.click();
  const dialog = panel.getByRole('dialog', { name: /Settings/ });
  await expect(dialog).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Back to the chat' })).toBeFocused();
  // the chat behind is hidden: Tab never leaves Settings, and nothing of the chat is in the accessibility tree
  for (let i = 0; i < 25; i++) {
    await panel.keyboard.press('Tab');
    expect(
      await panel.evaluate(() => Boolean(document.activeElement?.closest('[data-settings]')) || document.activeElement === document.body),
    ).toBe(true);
  }
  await expect(panel.getByLabel('Ask a question')).toBeHidden();
  // a switch says what "off" means
  await panel.getByRole('switch', { name: 'Images on' }).click();
  await expect(dialog.getByText("Off: images can't be attached to questions.")).toBeVisible();
  await panel.getByRole('switch', { name: 'Images on' }).click();
  await expect(dialog.getByText("Off: images can't be attached to questions.")).toHaveCount(0);
  await panel.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(keysButton).toBeFocused();
  await expect(panel.getByLabel('Ask a question')).toBeVisible();
});

test('the model picker: add a provider from it, pick a model for this conversation, a new chat starts with the default', async () => {
  const panel = await openPanel();
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible({ timeout: 15_000 });
  const picker = panel.getByRole('button', { name: /^Model: / });
  await expect(picker).toContainText('gpt-oss'); // no key yet: the backend's own model

  // "Add a provider" from the list opens Settings at that provider
  await picker.click();
  await panel.getByRole('option', { name: 'Add a provider' }).click(); // one way in: Settings, every provider listed
  await panel.getByRole('button', { name: /^Google Gemini/ }).click();
  await panel.getByLabel('Google Gemini API key').fill(GOOD);
  await panel.getByRole('button', { name: 'Check & save' }).click();
  await expect(panel.getByText('Works', { exact: true })).toBeVisible({ timeout: 15_000 });
  await panel.getByRole('button', { name: /^Groq/ }).click();
  await panel.getByLabel('Groq API key').fill(GOOD);
  await panel.getByRole('button', { name: 'Check & save' }).click();
  await expect(panel.getByText('Works', { exact: true }).nth(1)).toBeVisible({ timeout: 15_000 });
  await panel.getByRole('button', { name: 'Back to the chat' }).click();

  // the default is Groq (first in the preference order); pick a Gemini model for this conversation
  await expect(picker).toHaveAttribute('aria-label', /\(Groq\)/);
  await panel.keyboard.press('Control+/'); // the shortcut opens the list
  await expect(panel.getByRole('option', { name: /e2e-model-a/ }).first()).toBeVisible(); // its models, now that it has a key
  await panel.getByPlaceholder('Search models…').fill('gemini model-b');
  await panel.getByRole('option', { name: /e2e-model-b/ }).click();
  await expect(picker).toHaveAttribute('aria-label', /e2e-model-b \(Google Gemini\)/);
  const ask = panel.getByLabel('Ask a question');
  await ask.fill('How much is Pro?');
  await ask.press('Enter');
  await expect(panel.getByText('Your Gemini model says: The Pro plan costs $12 per month')).toBeVisible({ timeout: 20_000 });

  // a new conversation starts with the default again
  await panel.getByRole('button', { name: 'New chat' }).click();
  await expect(picker).toHaveAttribute('aria-label', /\(Groq\)/);
  await ask.fill('How much is Pro?');
  await ask.press('Enter');
  await expect(panel.getByText('Your Groq model says: The Pro plan costs $12 per month')).toBeVisible({ timeout: 20_000 });
});

test('try with another model: the same question again, and that model answers the rest of the conversation', async () => {
  const panel = await openPanel();
  // keys for Groq and Gemini, as saved by Settings (checked, with their model lists)
  await worker.evaluate(async (good) => {
    const check = {
      status: 'valid',
      message: 'Key works.',
      at: Date.now(),
      models: [{ id: 'e2e-model-a', free: true }, { id: 'e2e-model-b' }],
    };
    await chrome.storage.local.set({
      providerKeys: { mode: 'plain', keys: { groq: good, gemini: good } },
      providerPrefs: { models: {}, off: [], checks: { groq: check, gemini: check } },
    });
  }, GOOD);
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible({ timeout: 15_000 });
  const ask = panel.getByLabel('Ask a question');
  await ask.fill('How much is Pro?');
  await ask.press('Enter');
  await expect(panel.getByText('Your Groq model says: The Pro plan costs $12 per month')).toBeVisible({ timeout: 20_000 });

  await panel.getByRole('button', { name: 'Try with another model' }).click();
  await expect(panel.getByRole('option', { name: /this answer/ })).toHaveCount(1); // marks the model that wrote it
  await panel.getByPlaceholder('Answer again with…').fill('gemini model-a');
  await panel.getByRole('option', { name: /e2e-model-a/ }).click();
  await expect(panel.getByText('Your Gemini model says: The Pro plan costs $12 per month')).toBeVisible({ timeout: 20_000 });
  await expect(panel.getByText('Your Groq model says: The Pro plan costs $12 per month')).toHaveCount(0); // replaced
  await expect(panel.getByText('How much is Pro?')).toHaveCount(1); // the question isn't asked twice
  await expect(panel.getByRole('button', { name: /^Model: e2e-model-a \(Google Gemini\)/ })).toBeVisible(); // for what follows

  await ask.fill('And Basic?');
  await ask.press('Enter');
  await expect(panel.getByText('Your Gemini model says: The Pro plan costs $12 per month')).toHaveCount(2, { timeout: 20_000 });
});

test('waiting out a rate limit offers another provider’s model at once; it answers and stays for the conversation', async () => {
  const panel = await openPanel();
  await worker.evaluate(async (good) => {
    const check = { status: 'valid', message: 'Key works.', at: Date.now(), models: [{ id: 'e2e-model-a', free: true }] };
    await chrome.storage.local.set({
      providerKeys: { mode: 'plain', keys: { groq: good, gemini: good } },
      providerPrefs: { models: {}, off: ['fallback'], checks: { groq: check, gemini: check } }, // no automatic backup
    });
  }, GOOD);
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible({ timeout: 15_000 });
  const ask = panel.getByLabel('Ask a question');
  await ask.fill('How much is Pro?'); // a first answer: the conversation exists (its lock must be free again later)
  await ask.press('Enter');
  await expect(panel.getByText('Your Groq model says: The Pro plan costs $12 per month')).toBeVisible({ timeout: 20_000 });

  await setLimited('groq', true);
  await ask.fill('And per year?');
  await ask.press('Enter');
  await expect(panel.getByText("Groq's per-minute limit reached")).toBeVisible({ timeout: 20_000 }); // the countdown
  const t0 = Date.now();
  await panel.getByRole('button', { name: /^Answer with gemini-3\.8-flash \(Google Gemini\)/ }).click();
  await expect(panel.getByText('Your Gemini model says: The Pro plan costs $12 per month')).toBeVisible({ timeout: 15_000 });
  expect(Date.now() - t0).toBeLessThan(15_000); // right away, not after the ~60 s wait
  await expect(panel.getByText('And per year?')).toHaveCount(1); // asked once, not twice
  await expect(panel.getByText('Stopped.')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: /^Model: gemini-3\.8-flash \(Google Gemini\)/ })).toBeVisible();
});

test('Auto: a simple question goes to the fast model, and the footer says which and why', async () => {
  const panel = await openPanel();
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible({ timeout: 15_000 });
  const picker = panel.getByRole('button', { name: /^Model: / });
  await picker.click();
  await panel.getByRole('option', { name: /^Auto/ }).click();
  await expect(picker).toHaveAttribute('aria-label', /^Model: Auto/);
  const ask = panel.getByLabel('Ask a question');
  await ask.fill('How much is Pro?');
  await ask.press('Enter');
  await expect(panel.getByText('The Pro plan costs $12 per month').first()).toBeVisible({ timeout: 20_000 });
  await expect(panel.getByText(/gpt-oss-20b \(Auto: a simple lookup\)/)).toBeVisible(); // the helper's faster model
});

test('the composer: quick actions from the + menu, and the web chip leads to setting up web search', async () => {
  const panel = await openPanel();
  await panel.getByRole('button', { name: 'Use this page' }).click();
  await expect(panel.getByText('Ready', { exact: true })).toBeVisible({ timeout: 15_000 });
  // no Tavily key on this backend: the chip says so, and opens Settings at Tavily
  const chip = panel.getByRole('button', { name: /^Web: off/ });
  await expect(chip).toBeVisible();
  await chip.click();
  await expect(panel.getByLabel('Tavily API key')).toBeVisible();
  await panel.getByRole('button', { name: 'Back to the chat' }).click();
  // a quick action, by keyboard: open "+", pick "Key points"
  await panel.getByRole('button', { name: 'Add images and quick actions' }).click();
  await panel.getByRole('menuitem', { name: /Key points/ }).click();
  await expect(panel.getByText('The Pro plan costs $12 per month').first()).toBeVisible({ timeout: 20_000 });
});
