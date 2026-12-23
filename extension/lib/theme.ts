// Theme: System (follows Windows/macOS), Light or Dark. Stored in localStorage so it can be applied
// synchronously before the first paint (no flash of the wrong theme).
import { useEffect, useState } from 'react';

export type Theme = 'system' | 'light' | 'dark';
const KEY = 'askthepage-theme';
const NEXT: Record<Theme, Theme> = { system: 'light', light: 'dark', dark: 'system' };

export function storedTheme(): Theme {
  const t = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null;
  return t === 'light' || t === 'dark' ? t : 'system';
}

const prefersDark = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches;

export function applyTheme(theme: Theme): void {
  const dark = theme === 'dark' || (theme === 'system' && prefersDark());
  document.documentElement.classList.toggle('dark', dark);
}

export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(storedTheme);
  useEffect(() => {
    applyTheme(theme);
    if (theme !== 'system') return;
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyTheme('system'); // follow the OS live
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [theme]);
  const cycle = () =>
    setTheme((t) => {
      const next = NEXT[t];
      localStorage.setItem(KEY, next);
      return next;
    });
  return [theme, cycle];
}
