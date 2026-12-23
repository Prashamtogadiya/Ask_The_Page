// Themes: a palette (CSS tokens in assets/globals.css, keyed by data-theme) plus an optional animated scene.
// Stored in localStorage so it's applied before the first paint (no flash of the wrong theme).
import { useEffect, useState } from 'react';
import type { Scene } from '@/lib/scenes/engine';
import { ember, lagoon, meadow, night } from '@/lib/scenes/scenes';

export type ThemeId = 'plain' | 'lagoon' | 'meadow' | 'ember' | 'night';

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
  { id: 'lagoon', name: 'Lagoon', description: 'ASCII fish, bubbles and a passing shark', dark: false, swatch: ['#c9f1ee', '#13908c', '#ff7a8a'], scene: lagoon },
  { id: 'meadow', name: 'Meadow', description: 'Drifting petals, hearts and butterflies', dark: false, swatch: ['#fff1e2', '#f28cb1', '#6aa84f'], scene: meadow },
  { id: 'ember', name: 'Ember', description: 'Dark grid with rising pixel embers', dark: true, swatch: ['#0e0d0c', '#ff7a1a', '#ffd27a'], scene: ember },
  { id: 'night', name: 'Night', description: 'Pixel stars, a satellite and shooting stars', dark: true, swatch: ['#121638', '#b9a7ff', '#cfe8ff'], scene: night },
];

const KEY = 'askthepage-theme';
export const themeMeta = (id: ThemeId): ThemeMeta => THEMES.find((t) => t.id === id) ?? THEMES[0]!;

export const prefersReducedMotion = () =>
  typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function storedTheme(): ThemeId {
  const t = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null;
  if (THEMES.some((x) => x.id === t)) return t as ThemeId;
  return prefersReducedMotion() ? 'plain' : 'lagoon'; // first run: calm if the OS asks for less motion
}

export function applyTheme(id: ThemeId): void {
  const root = document.documentElement;
  root.dataset.theme = id;
  root.classList.toggle('dark', themeMeta(id).dark);
}

export function useTheme(): [ThemeId, (id: ThemeId) => void] {
  const [theme, setTheme] = useState<ThemeId>(storedTheme);
  useEffect(() => applyTheme(theme), [theme]);
  const choose = (id: ThemeId) => {
    localStorage.setItem(KEY, id);
    setTheme(id);
  };
  return [theme, choose];
}
