// The animated scenes by theme id: what the theme picker shows and what the background worker draws (kept apart
// from lib/theme.ts so the worker doesn't load React).
import type { Scene } from './engine';
import { jellyfish, koiPond, sharks, whales } from './mosaic';

export const SCENES: Record<string, () => Scene> = {
  sharks,
  koi: koiPond,
  jellyfish: () => jellyfish('amber'),
  abyss: () => jellyfish('abyss'),
  whales,
};
