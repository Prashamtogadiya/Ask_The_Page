// Time in the panel: how long something has been running, and how long a rate limit still lasts.
import { useEffect, useState } from 'react';

export function fmtDuration(s: number): string {
  return s < 90 ? `${Math.max(1, Math.round(s))}s` : `${Math.round(s / 60)} min`;
}

export function Elapsed(props: { label: string; startedAt?: number; estSeconds?: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const secs = props.startedAt ? Math.round((now - props.startedAt) / 1000) : null;
  return (
    <span className="shimmer">
      {props.label}
      {secs !== null ? ` ${secs}s` : ''}
      {props.estSeconds ? ` / ~${fmtDuration(props.estSeconds)}` : ''}
    </span>
  );
}

/** Seconds left until `until` (epoch ms), re-rendering every second; null without a deadline. */
export function useSecondsLeft(until?: number): number | null {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!until) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [until]);
  return until ? Math.max(0, Math.ceil((until - now) / 1000)) : null;
}

export const clock = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);

export function StatusLine({ text, until }: { text: string; until?: number }) {
  const left = useSecondsLeft(until);
  return (
    <div className="shimmer text-sm">
      {text}
      {left !== null ? (left > 0 ? ` in ${clock(left)}…` : '…') : ''}
    </div>
  );
}
