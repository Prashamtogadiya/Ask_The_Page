// "Include a screenshot" in the composer: a toggle the user switches on for the next question.
import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer } from '@/entrypoints/sidepanel/composer';
import { TooltipProvider } from '@/components/ui/tooltip';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Props = { on?: boolean; busy?: boolean; disabled?: boolean; withToggle?: boolean; onToggle?: () => void };

function Harness(p: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  return createElement(
    TooltipProvider,
    null,
    createElement(Composer, {
      value: '',
      onChange: () => {},
      onSubmit: () => {},
      onStop: () => {},
      busy: p.busy ?? false,
      disabled: p.disabled ?? false,
      placeholder: 'Ask about this page…',
      context: null,
      inputRef: ref,
      screenshot: p.withToggle === false ? undefined : { on: p.on ?? false, onToggle: p.onToggle ?? (() => {}) },
    }),
  );
}

describe('include a screenshot', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const toggle = () => host.querySelector<HTMLButtonElement>('button[aria-label="Include a screenshot"]');
  const mount = (p: Props) => act(() => root.render(createElement(Harness, p)));

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('is a toggle that says whether it is on', () => {
    const onToggle = vi.fn();
    mount({ on: false, onToggle });
    expect(toggle()?.getAttribute('aria-pressed')).toBe('false');
    act(() => toggle()!.click());
    expect(onToggle).toHaveBeenCalledTimes(1);
    mount({ on: true, onToggle });
    expect(toggle()?.getAttribute('aria-pressed')).toBe('true');
  });

  it("can't change while an answer is coming or there's nothing to ask about", () => {
    mount({ busy: true });
    expect(toggle()?.disabled).toBe(true);
    mount({ disabled: true });
    expect(toggle()?.disabled).toBe(true);
    mount({});
    expect(toggle()?.disabled).toBe(false);
  });

  it('is only there when the panel offers it', () => {
    mount({ withToggle: false });
    expect(toggle()).toBeNull();
  });

  it("doesn't submit the form", () => {
    mount({});
    expect(toggle()?.type).toBe('button');
  });
});
