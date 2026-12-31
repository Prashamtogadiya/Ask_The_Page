// Attached images in the composer: thumbnails, removing one, the upload button, and sending.
import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AttachedImage, Composer, imageQuestion } from '@/entrypoints/sidepanel/composer';
import { TooltipProvider } from '@/components/ui/tooltip';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Radix menus measure themselves with ResizeObserver, which jsdom doesn't have
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const URL1 = 'data:image/jpeg;base64,/9j/AAAA';
type Props = {
  value?: string;
  items?: AttachedImage[];
  note?: string | null;
  busy?: boolean;
  onSubmit?: (q: string) => void;
  onAdd?: (f: File[]) => void;
  onRemove?: (id: number) => void;
};

function Harness(p: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  return createElement(
    TooltipProvider,
    null,
    createElement(Composer, {
      value: p.value ?? '',
      onChange: () => {},
      onSubmit: p.onSubmit ?? (() => {}),
      onStop: () => {},
      busy: p.busy ?? false,
      disabled: false,
      placeholder: 'Ask about this page…',
      context: null,
      inputRef: ref,
      images: { items: p.items ?? [], note: p.note, onAdd: p.onAdd ?? (() => {}), onRemove: p.onRemove ?? (() => {}) },
    }),
  );
}

describe('attached images in the composer', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const q = <T extends Element>(sel: string) => host.querySelector<T>(sel);
  const send = () => q<HTMLButtonElement>('button[aria-label="Send"]')!;
  const plus = () => q<HTMLButtonElement>('button[aria-label="Add images and quick actions"]')!;
  /** "Attach images" lives in the "+" menu: open it (by keyboard, as Radix menus open) and find the item. */
  const attachItem = () => {
    act(() => {
      plus().focus();
      plus().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => /images/i.test(el.textContent ?? ''))!;
  };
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

  it('shows each image to send, and removes one on request', () => {
    const onRemove = vi.fn();
    mount({
      items: [
        { id: 7, url: URL1 },
        { id: 8, url: URL1 },
      ],
      onRemove,
    });
    expect(host.querySelectorAll('[aria-label="Images to send"] img')).toHaveLength(2);
    act(() => q<HTMLButtonElement>('button[aria-label="Remove image 2"]')!.click());
    expect(onRemove).toHaveBeenCalledWith(8);
  });

  it('waits until every image is prepared before it can send', () => {
    mount({
      value: 'What is this?',
      items: [
        { id: 1, url: URL1 },
        { id: 2, url: null },
      ],
    });
    expect(send().disabled).toBe(true);
    expect(q('[aria-label="Preparing image 2…"]')).not.toBeNull();
    mount({
      value: 'What is this?',
      items: [
        { id: 1, url: URL1 },
        { id: 2, url: URL1 },
      ],
    });
    expect(send().disabled).toBe(false);
  });

  it('with images and nothing typed, asks what they show', () => {
    const onSubmit = vi.fn();
    mount({ items: [], onSubmit });
    expect(send().disabled).toBe(true); // nothing typed, nothing attached
    mount({ items: [{ id: 1, url: URL1 }], onSubmit });
    act(() => send().click());
    expect(onSubmit).toHaveBeenCalledWith(imageQuestion(1));
    expect(imageQuestion(1)).toBe('What does this image show?');
    expect(imageQuestion(3)).toBe('What do these images show?');
  });

  it('the upload button passes on the chosen files, and stops at three images', () => {
    const onAdd = vi.fn();
    mount({ onAdd });
    expect(attachItem().getAttribute('aria-disabled')).not.toBe('true');
    const input = q<HTMLInputElement>('input[type="file"]')!;
    expect(input.multiple).toBe(true);
    expect(input.accept).toContain('image/png');
    const png = new File([new Uint8Array(4)], 'a.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [png], configurable: true });
    act(() => void input.dispatchEvent(new Event('change', { bubbles: true })));
    expect(onAdd).toHaveBeenCalledWith([png]);
    act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    mount({ onAdd, items: [1, 2, 3].map((id) => ({ id, url: URL1 })) });
    const full = attachItem();
    expect(full.getAttribute('aria-disabled')).toBe('true');
    expect(full.textContent).toContain('Up to 3 images');
  });

  it('says why an image was not attached', () => {
    mount({ note: 'Up to 3 images per question.' });
    expect(q('[role="status"]')?.textContent).toBe('Up to 3 images per question.');
  });

  it('images can be attached while an answer is coming, for the next question', () => {
    mount({ busy: true });
    expect(plus().disabled).toBe(false);
    expect(attachItem().getAttribute('aria-disabled')).not.toBe('true');
  });
});
