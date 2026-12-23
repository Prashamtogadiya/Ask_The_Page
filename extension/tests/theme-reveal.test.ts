import { afterEach, describe, expect, it, vi } from 'vitest';
import { revealTheme } from '@/lib/theme';

// the DOM types declare startViewTransition; the tests swap in their own (or none)
const doc = document as unknown as Record<string, unknown>;

describe('theme reveal', () => {
  afterEach(() => {
    delete doc.startViewTransition;
    vi.restoreAllMocks();
  });

  it('switches at once where View Transitions are missing', () => {
    const update = vi.fn();
    revealTheme(update, { x: 10, y: 20 });
    expect(update).toHaveBeenCalledOnce();
  });

  it('opens the new theme as a circle from where it was picked', async () => {
    const update = vi.fn();
    let ready!: () => void;
    doc.startViewTransition = vi.fn((cb: () => void) => {
      cb(); // the browser calls back after snapshotting the old page
      return { ready: new Promise<void>((r) => (ready = r)) };
    });
    const animate = vi.fn();
    document.documentElement.animate = animate as unknown as typeof document.documentElement.animate;
    revealTheme(update, { x: 30, y: 40 });
    expect(update).toHaveBeenCalledOnce();
    expect(animate).not.toHaveBeenCalled(); // not before the snapshots are ready
    ready();
    await Promise.resolve();
    await Promise.resolve();
    expect(animate).toHaveBeenCalledOnce();
    const [frames, opts] = animate.mock.calls[0]! as [{ clipPath: string[] }, KeyframeAnimationOptions];
    expect(frames.clipPath[0]).toBe('circle(0px at 30px 40px)');
    expect(frames.clipPath[1]).toMatch(/^circle\(\d+(\.\d+)?px at 30px 40px\)$/);
    expect(opts.pseudoElement).toBe('::view-transition-new(root)');
  });

  it('switches at once when the system asks for less motion', () => {
    const start = vi.fn();
    doc.startViewTransition = start;
    vi.spyOn(window, 'matchMedia').mockImplementation((q: string) => ({ matches: q.includes('reduce') }) as MediaQueryList);
    const update = vi.fn();
    revealTheme(update);
    expect(update).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });
});
