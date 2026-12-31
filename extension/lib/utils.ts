import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Frosted-glass surface (tokens in assets/globals.css). As classes, so tailwind-merge resolves conflicts
 *  with a component's own border/background (Card, InputGroup, Button). */
export const glass =
  'border border-[var(--glass-edge)] bg-[var(--glass-bg)] shadow-[var(--glass-shadow)] backdrop-blur-xl backdrop-saturate-125';
