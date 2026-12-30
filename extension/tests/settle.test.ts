import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FRESH, SETTLED, waitFor, waitForStableText, waitForText } from '@/lib/settle';

const text = (n: number) => 'word '.repeat(Math.ceil(n / 5)).slice(0, n);

describe('waiting for the page to be readable', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="clock"></div><div id="ad"></div><main id="app"></main>';
  });
  afterEach(() => vi.useRealTimers());

  /** How long the wait took (ms), while `every` runs each 50 ms with the time so far. */
  async function took(wait: typeof FRESH, every: (t: number) => void = () => {}): Promise<number> {
    let end = -1;
    let t = 0;
    void waitForStableText(wait).then(() => (end = t));
    while (end < 0 && t < 10_000) {
      every(t);
      t += 50;
      await vi.advanceTimersByTimeAsync(50); // also delivers the mutation records
    }
    return end;
  }
  const app = () => document.getElementById('app')!;

  it('a still page: one quiet period', async () => {
    expect(await took(FRESH)).toBeLessThanOrEqual(450);
    expect(await took(SETTLED)).toBeLessThanOrEqual(150);
  });

  it("a clock and an ad that keep changing don't hold it up", async () => {
    const ms = await took(FRESH, (t) => {
      document.getElementById('clock')!.textContent = new Date(t).toISOString();
      if (t % 100 === 0) document.getElementById('ad')!.innerHTML = `<b>${t}</b><script>${text(900)}</script><style>${text(900)}</style>`;
    });
    expect(ms).toBeLessThanOrEqual(450);
  });

  it("a counter inside a long text, changed in place, doesn't either", async () => {
    app().innerHTML = `<p>${text(3000)} 0</p>`;
    await vi.advanceTimersByTimeAsync(0);
    const node = app().querySelector('p')!.firstChild as Text;
    expect(await took(FRESH, (t) => (node.data = `${text(3000)} ${t}`))).toBeLessThanOrEqual(450);
  });

  it('new content arriving starts the quiet period again', async () => {
    const ms = await took(FRESH, (t) => {
      if (t === 300) app().innerHTML = `<p>${text(500)}</p>`;
      if (t === 600) app().insertAdjacentHTML('beforeend', `<p>${text(500)}</p>`);
    });
    expect(ms).toBeGreaterThanOrEqual(950);
    expect(ms).toBeLessThanOrEqual(1100);
  });

  it('content arriving in many small pieces counts too, and so does the old page going away', async () => {
    const pieces = await took(FRESH, (t) => t <= 1000 && app().insertAdjacentHTML('beforeend', `<p>${text(80)}</p>`));
    expect(pieces).toBeGreaterThanOrEqual(1300);
    app().innerHTML = `<p>${text(500)}</p>`;
    await vi.advanceTimersByTimeAsync(0);
    const removed = await took(FRESH, (t) => t === 300 && app().replaceChildren());
    expect(removed).toBeGreaterThanOrEqual(650);
  });

  it('a page that says "Loading…": waits for its text to arrive, not for its spinner', async () => {
    let got: boolean | undefined;
    void waitForText(2500).then((v) => (got = v));
    document.getElementById('clock')!.textContent = 'Loading…';
    await vi.advanceTimersByTimeAsync(900);
    expect(got).toBeUndefined();
    app().innerHTML = `<p>${text(500)}</p>`;
    await vi.advanceTimersByTimeAsync(0);
    expect(got).toBe(true);

    void waitForText(2500).then((v) => (got = v));
    await vi.advanceTimersByTimeAsync(2500);
    expect(got).toBe(false); // nothing came
  });

  it('a page that never stops: the hard limit', async () => {
    const ms = await took(FRESH, () => app().insertAdjacentHTML('beforeend', `<p>${text(400)}</p>`));
    expect(ms).toBeGreaterThanOrEqual(3000);
    expect(ms).toBeLessThanOrEqual(3100);
  });
});

describe('how long to wait', () => {
  const at = (now: number, loadEventEnd: number, readyState: DocumentReadyState = 'complete') => {
    vi.spyOn(performance, 'now').mockReturnValue(now);
    // jsdom has no navigation timing
    (performance as { getEntriesByType: unknown }).getEntriesByType = () => [{ loadEventEnd }];
    vi.spyOn(document, 'readyState', 'get').mockReturnValue(readyState);
  };
  afterEach(() => vi.restoreAllMocks());

  it('a page open for a while is read almost at once; a new one gets the full wait', () => {
    at(60_000, 1200);
    expect(waitFor(false)).toBe(SETTLED);
    at(2000, 1200);
    expect(waitFor(false)).toBe(FRESH);
  });
  it('the full wait too when the panel saw it navigate, or it is still loading', () => {
    at(60_000, 1200);
    expect(waitFor(true)).toBe(FRESH);
    at(60_000, 0, 'interactive');
    expect(waitFor(false)).toBe(FRESH);
  });
});
