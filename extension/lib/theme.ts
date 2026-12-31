// Themes: a palette (CSS tokens in assets/globals.css, keyed by data-theme) plus an optional animated scene.
// Stored in localStorage so it's applied before the first paint (no flash of the wrong theme).
import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ReadingLevel, Scene } from '@/lib/scenes/engine';
import { SCENES } from '@/lib/scenes/registry';
import { sceneSettled } from '@/lib/scenes/signals';

export type ThemeId = 'plain' | 'sharks' | 'koi' | 'jellyfish' | 'abyss' | 'whales';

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
  {
    id: 'sharks',
    name: 'Sharks',
    description: 'Sharks hunting schools of fish',
    dark: false,
    swatch: ['#f0ebe2', '#232323', '#5c6676'],
    scene: SCENES.sharks,
  },
  {
    id: 'koi',
    name: 'Koi',
    description: 'Koi weaving between lily pads',
    dark: false,
    swatch: ['#e8f1ec', '#ee6228', '#1e1e22'],
    scene: SCENES.koi,
  },
  {
    id: 'jellyfish',
    name: 'Jellyfish',
    description: 'Four glowing jellies in the dark',
    dark: true,
    swatch: ['#0d0c10', '#ffc478', '#ff7a59'],
    scene: SCENES.jellyfish,
  },
  {
    id: 'abyss',
    name: 'Deep sea',
    description: 'Blue-green glow of the real deep',
    dark: true,
    swatch: ['#06111a', '#5ad1ff', '#3fe0c5'],
    scene: SCENES.abyss,
  },
  {
    id: 'whales',
    name: 'Whales',
    description: 'Humpbacks in deep blue water',
    dark: true,
    swatch: ['#0b1a2e', '#466080', '#d6e2ec'],
    scene: SCENES.whales,
  },
];

const KEY = 'askthepage-theme';
export const themeMeta = (id: ThemeId): ThemeMeta => THEMES.find((t) => t.id === id) ?? THEMES[0]!;

const prefersReducedMotion = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

// The background can be stopped (WCAG 2.2.2: moving content that runs on its own needs a way to pause it), apart
// from the OS's "reduce motion", which always gives a still frame.
const MOTION_KEY = 'askthepage-motion';
const MOTION_EVENT = 'askthepage-motion-change';

export function animationEnabled(): boolean {
  try {
    return localStorage.getItem(MOTION_KEY) !== 'off';
  } catch {
    return true; // storage blocked: the default
  }
}

export function setAnimationEnabled(on: boolean): void {
  try {
    if (on) localStorage.removeItem(MOTION_KEY);
    else localStorage.setItem(MOTION_KEY, 'off');
  } catch {
    // storage blocked: still applies to this page
  }
  window.dispatchEvent(new CustomEvent(MOTION_EVENT, { detail: on }));
}

// How much of the scene shows while you read (lib/scenes/engine.ts READING): Balanced by default.
const READING_KEY = 'askthepage-reading';
const READING_EVENT = 'askthepage-reading-change';
const LEVELS: ReadingLevel[] = ['subtle', 'balanced', 'vivid'];

export function readingLevel(): ReadingLevel {
  try {
    const v = localStorage.getItem(READING_KEY) as ReadingLevel | null;
    return v && LEVELS.includes(v) ? v : 'balanced';
  } catch {
    return 'balanced';
  }
}

export function setReadingLevel(level: ReadingLevel): void {
  try {
    if (level === 'balanced') localStorage.removeItem(READING_KEY);
    else localStorage.setItem(READING_KEY, level);
  } catch {
    // storage blocked: still applies to this page
  }
  window.dispatchEvent(new CustomEvent(READING_EVENT, { detail: level }));
}

/** The reading level, following changes here and in other windows of the extension. */
export function useReadingLevel(): [ReadingLevel, (level: ReadingLevel) => void] {
  const [level, setLevel] = useState(readingLevel);
  useEffect(() => {
    const onChange = (e: Event) => setLevel(e instanceof CustomEvent && LEVELS.includes(e.detail) ? e.detail : readingLevel());
    const onStorage = (e: StorageEvent) => {
      if (e.key === READING_KEY || e.key === null) setLevel(readingLevel());
    };
    window.addEventListener(READING_EVENT, onChange);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(READING_EVENT, onChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  return [level, setReadingLevel];
}

/** Whether the background moves: off under the OS's "reduce motion" or when turned off; follows both live (and
 *  the setting changed in another window of the extension). */
export function useBackgroundMotion(): { moving: boolean; enabled: boolean; reduced: boolean; setEnabled: (on: boolean) => void } {
  const [enabled, setEnabled] = useState(animationEnabled);
  const [reduced, setReduced] = useState(prefersReducedMotion);
  useEffect(() => {
    const mq = typeof matchMedia !== 'undefined' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
    const onReduce = () => setReduced(!!mq?.matches);
    const onPref = (e: Event) => setEnabled(e instanceof CustomEvent ? e.detail !== false : animationEnabled());
    const onStorage = (e: StorageEvent) => {
      if (e.key === MOTION_KEY || e.key === null) setEnabled(animationEnabled());
    };
    mq?.addEventListener('change', onReduce);
    window.addEventListener(MOTION_EVENT, onPref);
    window.addEventListener('storage', onStorage);
    return () => {
      mq?.removeEventListener('change', onReduce);
      window.removeEventListener(MOTION_EVENT, onPref);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  return { moving: enabled && !reduced, enabled, reduced, setEnabled: setAnimationEnabled };
}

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
export function revealTheme(update: () => void | Promise<void>, from?: { x: number; y: number }): void {
  const doc = document as Document & { startViewTransition?: (cb: () => void | Promise<void>) => { ready: Promise<void> } };
  if (!doc.startViewTransition || prefersReducedMotion()) return void update();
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
    // ... and, with the background drawn in a worker, its first frame there: the reveal waits for it (briefly)
    revealTheme(() => {
      applyTheme(id);
      flushSync(() => setTheme(id));
      return sceneSettled();
    }, from);
  };
  return [theme, choose];
}
