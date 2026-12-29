import { act, createElement, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer, type WebMode } from '@/entrypoints/sidepanel/composer';
import { TooltipProvider } from '@/components/ui/tooltip';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Harness(props: { hints?: string[]; initial?: string; web?: WebMode; onValue: (v: string) => void }) {
  const [value, setValue] = useState(props.initial ?? '');
  const ref = useRef<HTMLTextAreaElement>(null);
  return createElement(
    TooltipProvider,
    null,
    createElement(Composer, {
      value,
      onChange: (v: string) => {
        setValue(v);
        props.onValue(v);
      },
      onSubmit: () => {},
      onStop: () => {},
      busy: false,
      disabled: false,
      placeholder: 'Ask about this page…',
      context: null,
      inputRef: ref,
      hints: props.hints,
      web: props.web,
    }),
  );
}

describe('suggestions in the input', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let value = '';
  const input = () => host.querySelector('textarea')!;
  const press = (key: string, shiftKey = false) => {
    const e = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
    act(() => void input().dispatchEvent(e));
    return e;
  };
  const mount = (props: { hints?: string[]; initial?: string; web?: WebMode }) =>
    act(() => root.render(createElement(Harness, { key: props.initial ?? '', ...props, onValue: (v: string) => (value = v) })));

  beforeEach(() => {
    vi.useFakeTimers();
    value = '';
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('first says what the input is for, then rotates the suggestions', () => {
    mount({ hints: ['Summarize this page', 'What are the key points?'] });
    expect(input().placeholder).toBe('Ask about this page…');
    act(() => void vi.advanceTimersByTime(4500));
    expect(input().placeholder).toBe('Try: Summarize this page');
    expect(host.querySelector('kbd')?.textContent).toBe('⇥ tab');
    act(() => void vi.advanceTimersByTime(4500));
    expect(input().placeholder).toBe('Try: What are the key points?');
    act(() => void vi.advanceTimersByTime(4500));
    expect(input().placeholder).toBe('Try: Summarize this page'); // wraps around
  });

  it('Tab fills the suggestion shown; it never traps focus', () => {
    mount({ hints: ['Summarize this page'] });
    expect(press('Tab').defaultPrevented).toBe(false); // no suggestion shown yet: Tab moves on
    act(() => void vi.advanceTimersByTime(4500));
    expect(press('Tab', true).defaultPrevented).toBe(false); // Shift+Tab always moves back
    expect(press('Tab').defaultPrevented).toBe(true);
    expect(value).toBe('Summarize this page');
    expect(press('Tab').defaultPrevented).toBe(false); // text present: Tab moves on
    expect(host.querySelector('kbd')).toBeNull();
  });

  it('shows no suggestions without hints or once there is text', () => {
    mount({});
    act(() => void vi.advanceTimersByTime(10_000));
    expect(input().placeholder).toBe('Ask about this page…');
    mount({ hints: ['Summarize this page'], initial: 'my question' });
    act(() => void vi.advanceTimersByTime(10_000));
    expect(host.querySelector('kbd')).toBeNull();
  });

  it('the web chip says what it does: on a private chat it searches only when asked', () => {
    const web = (o: Partial<WebMode>): WebMode => ({ mode: 'auto', available: true, onToggle: () => {}, onSetup: () => {}, ...o });
    const chip = () => [...host.querySelectorAll('button')].map((b) => b.textContent).filter((t) => /^(Web|Page)/.test(t ?? ''));
    for (const [o, label] of [
      [{}, 'Web: auto'],
      [{ ifAsked: true }, 'Web: if asked'],
      [{ ifAsked: true, mode: 'page' }, 'Page only'],
      [{ ifAsked: true, available: false }, 'Web: off'],
    ] as [Partial<WebMode>, string][]) {
      mount({ web: web(o) });
      expect(chip()).toEqual([label]);
    }
  });
});
