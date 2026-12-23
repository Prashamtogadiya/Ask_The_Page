import { describe, expect, it } from 'vitest';
import { seeded } from '@/lib/scenes/engine';
import { mirror } from '@/lib/scenes/scenes';
import { storedTheme, THEMES } from '@/lib/theme';

describe('scenes', () => {
  it('mirrors ASCII sprites so fish can swim both ways', () => {
    expect(mirror(['><(((º>'])).toEqual(['<º)))><']);
    expect(mirror(['/\\', '<>'])).toEqual(['/\\', '<>']);
  });

  it('uses a deterministic random source (the still frame looks the same every time)', () => {
    const a = seeded(7);
    const b = seeded(7);
    const xs = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(xs);
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
  });
});

describe('themes', () => {
  it('has a calm theme and four animated ones', () => {
    expect(THEMES.map((t) => t.id)).toEqual(['plain', 'lagoon', 'meadow', 'ember', 'night']);
    expect(THEMES.filter((t) => t.scene).length).toBe(4);
    expect(THEMES.find((t) => t.id === 'plain')?.scene).toBeUndefined();
  });

  it('remembers the choice and ignores unknown values', () => {
    localStorage.setItem('askthepage-theme', 'night');
    expect(storedTheme()).toBe('night');
    localStorage.setItem('askthepage-theme', 'disco');
    expect(['lagoon', 'plain']).toContain(storedTheme()); // default (plain if the OS asks for less motion)
  });
});
