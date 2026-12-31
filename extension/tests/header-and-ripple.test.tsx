// The top bar's page button (the page's title and status, opening to details and Re-read), and the send/stop
// ripple button (in jsdom there's no WebGL2: the CSS ripple it falls back to).
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RippleButton } from '@/components/ui/ripple-button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AssistantMessage } from '@/entrypoints/sidepanel/message';
import { Header, PageButton, type PageTone } from '@/entrypoints/sidepanel/header';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});
const render = (el: React.ReactElement) => act(() => root.render(createElement(TooltipProvider, null, el)));

function header(tone: PageTone, onRefresh?: () => void) {
  render(
    createElement(Header, {
      backendOk: true,
      canReset: true,
      onNewChat: () => {},
      theme: 'plain',
      onTheme: () => {},
      page: createElement(PageButton, {
        title: 'Large language model - Wikipedia',
        url: 'https://en.wikipedia.org/wiki/Large_language_model',
        status: createElement('span', null, 'Ready · 12,046 tokens'),
        statusText: 'Ready, 12,046 tokens',
        tone,
        onRefresh,
      }),
    }),
  );
}

describe('the page button in the top bar', () => {
  it('shows the page and its status in the bar, named for screen readers', () => {
    header('ready');
    const button = document.querySelector('button[aria-label^="Page:"]')!;
    expect(button.getAttribute('aria-label')).toBe('Page: Large language model - Wikipedia. Ready, 12,046 tokens');
    expect(button.textContent).toContain('Large language model - Wikipedia');
    expect(button.textContent).toContain('Ready · 12,046 tokens');
    expect(document.querySelector('header')!.textContent).not.toContain('AskThePage'); // the page takes the name's place
  });

  it('opens to the full title, the address, the status, and Re-read', () => {
    const refresh = vi.fn();
    header('ready', refresh);
    act(() => (document.querySelector('button[aria-label^="Page:"]') as HTMLButtonElement).click());
    const dialog = document.querySelector('[data-slot=popover-content]') ?? document.querySelector('[role=dialog]');
    expect(dialog?.textContent).toContain('en.wikipedia.org');
    expect(dialog?.textContent).toContain('Ready · 12,046 tokens');
    const reread = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Re-read this page'))!;
    act(() => reread.click());
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('no Re-read while the page is still being read; the dot says how it stands', () => {
    for (const [tone, cls] of [
      ['ready', 'bg-success'],
      ['busy', 'bg-brand'],
      ['error', 'bg-destructive'],
      ['none', 'bg-muted-foreground/40'],
    ] as const) {
      header(tone);
      const button = document.querySelector('button[aria-label^="Page:"]')!;
      expect(button.querySelector(`[class*="${cls}"]`), tone).not.toBeNull();
    }
    header('busy');
    act(() => (document.querySelector('button[aria-label^="Page:"]') as HTMLButtonElement).click());
    expect([...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Re-read'))).toBe(false);
  });

  it("without a page, the bar shows the app's name", () => {
    render(createElement(Header, { backendOk: null, canReset: false, onNewChat: () => {}, theme: 'plain', onTheme: () => {} }));
    expect(document.querySelector('header')!.textContent).toContain('AskThePage');
  });

  it('an unreadable address is shown as it is, without breaking', () => {
    render(createElement(PageButton, { title: '', url: 'not a url', status: 'x', statusText: 'x', tone: 'attention' }));
    act(() => (document.querySelector('button') as HTMLButtonElement).click());
    expect(document.body.textContent).toContain('Untitled page');
    expect(document.body.textContent).toContain('not a url');
  });
});

describe('the ripple button (CSS fallback without WebGL2)', () => {
  const press = (b: HTMLButtonElement, x = 5, y = 6) => {
    b.getBoundingClientRect = () => ({ left: 100, top: 200, width: 32, height: 32, right: 132, bottom: 232, x: 100, y: 200 }) as DOMRect;
    act(() => b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 100 + x, clientY: 200 + y })));
  };

  it('a press starts a ripple where it was pressed, which goes once it has run', () => {
    render(createElement(RippleButton, { 'aria-label': 'Send' }, 'go'));
    const b = document.querySelector('button')!;
    expect(b.dataset.surface).toBe('css'); // no WebGL2 here
    press(b, 5, 6);
    const r = b.querySelector('.ripple-css') as HTMLElement;
    expect(r).not.toBeNull();
    expect(b.dataset.ripples).toBe('1');
    expect(parseFloat(r.style.left) + parseFloat(r.style.width) / 2).toBeCloseTo(5);
    expect(parseFloat(r.style.top) + parseFloat(r.style.height) / 2).toBeCloseTo(6);
    // jsdom has no AnimationEvent, so React listens for the prefixed name there (Chrome: animationend)
    act(() => {
      r.dispatchEvent(new Event('animationend', { bubbles: true }));
      r.dispatchEvent(new Event('webkitAnimationEnd', { bubbles: true }));
    });
    expect(b.querySelector('.ripple-css')).toBeNull();
  });

  it('Enter or Space starts one in the middle; a held key repeats nothing', () => {
    render(createElement(RippleButton, { 'aria-label': 'Send' }, 'go'));
    const b = document.querySelector('button')!;
    act(() => b.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    act(() => b.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })));
    act(() => b.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true })));
    act(() => b.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true })));
    expect(b.dataset.ripples).toBe('2');
  });

  it('at most three at once (a burst of presses stays calm)', () => {
    render(createElement(RippleButton, { 'aria-label': 'Send' }, 'go'));
    const b = document.querySelector('button')!;
    for (let i = 0; i < 8; i++) press(b, i, i);
    expect(b.querySelectorAll('.ripple-css').length).toBeLessThanOrEqual(3);
  });

  it('none when disabled or when the system asks for less motion; clicks still work', () => {
    const click = vi.fn();
    render(createElement(RippleButton, { 'aria-label': 'Send', disabled: true }, 'go'));
    press(document.querySelector('button')!);
    expect(document.querySelector('.ripple-css')).toBeNull();
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), addEventListener() {}, removeEventListener() {} }));
    render(createElement(RippleButton, { 'aria-label': 'Stop', onClick: click }, 'x'));
    const b = document.querySelector('button')!;
    press(b);
    expect(b.querySelector('.ripple-css')).toBeNull();
    act(() => b.click());
    expect(click).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });
});

describe('a stopped answer', () => {
  const answer = (msg: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    render(
      createElement(AssistantMessage, {
        msg: { id: 2, role: 'assistant', text: '', note: 'Stopped.', ...msg },
        onCite: () => {},
        onFeedback: () => {},
        ...extra,
      } as never),
    );
  const button = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(name));

  it('says so and offers to ask again or edit the question', () => {
    const retry = vi.fn();
    const edit = vi.fn();
    answer({ stopped: true }, { onRetry: retry, onEdit: edit });
    expect(document.body.textContent).toContain('Stopped.');
    act(() => button('Ask again')!.click());
    act(() => button('Edit question')!.click());
    expect(retry).toHaveBeenCalledOnce();
    expect(edit).toHaveBeenCalledOnce();
  });

  it('a partial answer keeps its text and says it was cut short', () => {
    answer({ stopped: true, text: 'The Pro plan costs' }, { onRetry: () => {}, onEdit: () => {} });
    expect(document.body.textContent).toContain('The Pro plan costs');
    expect(document.body.textContent).toContain('Stopped before the end.');
  });

  it('while another answer is running (no handlers), no buttons; an ordinary note stays a note', () => {
    answer({ stopped: true });
    expect(button('Ask again')).toBeUndefined();
    expect(button('Edit question')).toBeUndefined();
    answer({ note: 'Answered from cache.' });
    expect(document.body.textContent).toContain('Answered from cache.');
  });
});
