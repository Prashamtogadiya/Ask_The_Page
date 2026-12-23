// Themes: a palette (CSS tokens in assets/globals.css, keyed by data-theme) plus an optional animated scene.
// Stored in localStorage so it's applied before the first paint (no flash of the wrong theme).
import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Scene } from '@/lib/scenes/engine';
import { jellyfish, koiPond, sharks, whales } from '@/lib/scenes/mosaic';

export type ThemeId = 'plain' | 'sharks' | 'koi' | 'jellyfish' | 'whales';

export interface ThemeMeta {
  id: ThemeId;
  name: string;
  description: string;
  dark: boolean;
  swatch: [string, string, string]; // background, accent, detail
  scene?: () => Scene;
}

export const THEMES: ThemeMeta[] = [
  { id: 'plain', name: 'Plain', description: 'Calm, no animation', dark: false, swatch: ['#f2f2f2', '#1f1f1f', '#2563eb'] },
  { id: 'sharks', name: 'Sharks', description: 'Mosaic sharks gliding over a fine grid', dark: false, swatch: ['#f7f7f6', '#5c6676', '#7e6e5a'], scene: sharks },
  { id: 'koi', name: 'Koi', description: 'Koi weaving between lily pads', dark: false, swatch: ['#e8f1ec', '#ee6228', '#1e1e22'], scene: koiPond },
  { id: 'jellyfish', name: 'Jellyfish', description: 'Glowing jellies drifting through the dark', dark: true, swatch: ['#0d0c10', '#ffc478', '#ff7a59'], scene: jellyfish },
  { id: 'whales', name: 'Whales', description: 'Humpbacks drifting through deep water', dark: true, swatch: ['#0b1a2e', '#466080', '#d6e2ec'], scene: whales },
];

const KEY = 'askthepage-theme';
export const themeMeta = (id: ThemeId): ThemeMeta => THEMES.find((t) => t.id === id) ?? THEMES[0]!;

export const prefersReducedMotion = () =>
  typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function storedTheme(): ThemeId {
  const t = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null;
  if (THEMES.some((x) => x.id === t)) return t as ThemeId;
  return prefersReducedMotion() ? 'plain' : 'sharks'; // first run: calm if the OS asks for less motion
}

export function applyTheme(id: ThemeId): void {
  const root = document.documentElement;
  root.dataset.theme = id;
  root.classList.toggle('dark', themeMeta(id).dark);
}

const REVEAL_MS = 650;

/** Switch theme with a reveal: the new theme opens as a circle from `from` (where it was picked), over the old
 *  one (a View Transition: the browser snapshots the old page, we update, then the new page is clipped to a growing
 *  circle). Instant where View Transitions aren't supported, under "reduce motion", or when nothing changes. */
export function revealTheme(update: () => void, from?: { x: number; y: number }): void {
  const doc = document as Document & { startViewTransition?: (cb: () => void) => { ready: Promise<void> } };
  if (!doc.startViewTransition || prefersReducedMotion()) return update();
  const x = from?.x ?? innerWidth / 2;
  const y = from?.y ?? innerHeight / 2;
  const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const t = doc.startViewTransition(update);
  t.ready
    .then(() =>
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
        { duration: REVEAL_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', pseudoElement: '::view-transition-new(root)' },
      ),
    )
    .catch(() => {}); // skipped (e.g. the panel was hidden): the theme is already applied
}

export function useTheme(): [ThemeId, (id: ThemeId, from?: { x: number; y: number }) => void] {
  const [theme, setTheme] = useState<ThemeId>(storedTheme);
  useEffect(() => applyTheme(theme), [theme]);
  const choose = (id: ThemeId, from?: { x: number; y: number }) => {
    localStorage.setItem(KEY, id);
    if (id === theme) return;
    // inside the transition the new theme must be on screen when the callback returns: apply the tokens and let
    // React render (and start the new scene) synchronously
    revealTheme(() => {
      applyTheme(id);
      flushSync(() => setTheme(id));
    }, from);
  };
  return [theme, choose];
}
