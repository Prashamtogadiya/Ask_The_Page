import { useId } from 'react';

/** The app's mark: a P whose bowl is a page with a folded corner. Its bright strip and the dot are a question mark; the
 *  dot is the spot on the page with the answer. Its own colours in every theme (they read on light and on dark).
 *  The same drawing as public/icon/*.png. */
export function Logo({ className }: { className?: string }) {
  const id = useId();
  const fill = (part: string) => `url(#${id}${part})`;
  return (
    <svg viewBox="0 0 100 100" className={className} role="img" aria-label="AskThePage">
      <defs>
        <linearGradient id={`${id}front`} gradientUnits="userSpaceOnUse" x1="20" y1="4" x2="60" y2="72">
          <stop stopColor="#ffb52b" />
          <stop offset="1" stopColor="#ef8c00" />
        </linearGradient>
        <linearGradient id={`${id}back`} gradientUnits="userSpaceOnUse" x1="0" y1="22" x2="0" y2="46">
          <stop stopColor="#8a4200" />
          <stop offset="1" stopColor="#bd6200" />
        </linearGradient>
        <linearGradient id={`${id}fold`} gradientUnits="userSpaceOnUse" x1="62" y1="26" x2="78" y2="10">
          <stop stopColor="#ffe9b3" />
          <stop offset="1" stopColor="#ffcb5c" />
        </linearGradient>
      </defs>
      <path d="M14 18H33V60H14Z" fill={fill('back')} />
      <path
        d="M14 7.5A3.5 3.5 0 0 1 17.5 4H61.2L84 26.8V52A11 11 0 0 1 73 63H33V68.4A3 3 0 0 1 30 71.4H17A3 3 0 0 1 14 68.4V52A8 8 0 0 1 22 44H62A3 3 0 0 0 65 41V31.6L56.4 23H14Z"
        fill={fill('front')}
      />
      <path d="M61.2 4V22.3A4.5 4.5 0 0 0 65.7 26.8H84Z" fill={fill('fold')} />
      <circle cx="23.5" cy="86.2" r="10.6" fill="#ffc233" />
    </svg>
  );
}
