// The animated scenes by theme id: what the theme picker shows and what the background worker draws (kept apart
// from lib/theme.ts so the worker doesn't load React).
import type { Scene } from './engine';
import { jellyfish, koiPond, whales } from './mosaic';
import { oceanScene } from './ocean';

export const SCENES: Record<string, () => Scene> = {
  sharks: () => oceanScene('light'), // ascii-sharks (MIT), see lib/scenes/ocean
  koi: koiPond,
  jellyfish: () => jellyfish('amber'),
  abyss: () => jellyfish('abyss'),
  whales,
};
