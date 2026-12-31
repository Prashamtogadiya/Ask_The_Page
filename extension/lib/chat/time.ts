// Times as chat sites show them → ISO 8601. Each site shows time differently; when a stamp alone is ambiguous
// (WhatsApp's 05/06/2026: 5 June or May 6?), the whole conversation decides.

export type DateOrder = 'dmy' | 'mdy';

/** "14:03" / "2:03 PM" / "2:03 pm" → [hours, minutes] (24 h), or null. */
export function parseClock(text: string): [number, number] | null {
  const m = text.trim().match(/^(\d{1,2})[:.](\d{2})(?::\d{2})?\s*([ap])?\.?\s*m?\.?$/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const ap = m[3]?.toLowerCase();
  if (min > 59 || h > 23) return null;
  if (ap) {
    if (h < 1 || h > 12) return null;
    if (ap === 'p' && h !== 12) h += 12;
    if (ap === 'a' && h === 12) h = 0;
  }
  return [h, min];
}

const iso = (y: number, mo: number, d: number, h = 0, mi = 0): string | null => {
  const dt = new Date(y, mo - 1, d, h, mi);
  // reject impossible dates (31/02), which Date would roll over silently
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return dt.toISOString();
};

/** WhatsApp's data-pre-plain-text: "[14:03, 20/12/2026] Riya: " → the parts. Dates can be d/m/y or m/d/y
 *  (the phone's locale), with 2- or 4-digit years and any of / . - as separators. */
export function splitWhatsAppStamp(pre: string): { clock: string; date: string; sender: string } | null {
  const m = pre.match(/^\s*\[([^,\]]+),\s*([^\]]+)\]\s*(.*?):\s*$/s);
  return m ? { clock: m[1]!.trim(), date: m[2]!.trim(), sender: m[3]!.trim() } : null;
}

function dateParts(date: string): [number, number, number] | null {
  const m = date.match(/^(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4})$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** The order the dates of one conversation must be in: a part above 12 settles it; else the browser's locale. */
export function inferDateOrder(dates: string[], locale = typeof navigator !== 'undefined' ? navigator.language : 'en-GB'): DateOrder {
  for (const d of dates) {
    const p = dateParts(d);
    if (!p || p[0] > 31) continue; // y/m/d is unambiguous anyway
    if (p[0] > 12) return 'dmy';
    if (p[1] > 12) return 'mdy';
  }
  return /^en-(US|PH)|^fil/i.test(locale) ? 'mdy' : 'dmy';
}

export function whatsAppTime(clock: string, date: string, order: DateOrder): string | null {
  const c = parseClock(clock);
  const p = dateParts(date);
  if (!c || !p) return null;
  if (p[0] > 31) return iso(p[0], p[1], p[2], ...c); // 2026/12/20: year first, no ambiguity
  const [first, second, year] = p;
  const [day, month] = order === 'dmy' ? [first, second] : [second, first];
  return iso(year < 100 ? 2000 + year : year, month, day, ...c);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** A day as chat apps label it ("Today", "Yesterday", "Monday", "December 28", "28 December 2025",
 *  "Dec 28, 2026") → [y, m, d] relative to `now`, or null. */
export function parseDayLabel(label: string, now = new Date()): [number, number, number] | null {
  const t = label.trim().toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ');
  const ymd = (d: Date): [number, number, number] => [d.getFullYear(), d.getMonth() + 1, d.getDate()];
  if (t === 'today') return ymd(now);
  if (t === 'yesterday') return ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const wd = WEEKDAYS.indexOf(t);
  if (wd >= 0) {
    // the last such weekday before today (chat apps use names for the past week)
    const back = (now.getDay() - wd + 7) % 7 || 7;
    return ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back));
  }
  const words = t.split(' ');
  let month = -1;
  let day = 0;
  let year = 0;
  for (const w of words) {
    const mi = MONTHS.indexOf(w.slice(0, 3));
    if (mi >= 0 && /^[a-z]+$/.test(w)) month = mi + 1;
    else if (/^\d{1,2}(st|nd|rd|th)?$/.test(w)) day = parseInt(w, 10);
    else if (/^\d{4}$/.test(w)) year = Number(w);
  }
  if (month < 0 || !day) return null;
  if (!year) {
    // no year: this year, unless that would be in the future (then last year)
    year = now.getFullYear();
    if (new Date(year, month - 1, day) > now) year -= 1;
  }
  return [year, month, day];
}

/** "Dec 28, 2026, 2:03 PM", "Mon, 28 Dec 2026, 14:03", "Yesterday 14:03", "December 28 at 2:03 PM" → ISO. */
export function parseDateTime(text: string, now = new Date()): string | null {
  const t = text.replace(/\u202f|\u00a0/g, ' ').trim();
  const clock = t.match(/(\d{1,2}[:.]\d{2}(?::\d{2})?\s*(?:[ap]\.?\s*m\.?)?)\s*(?:\(.*\))?$/i);
  const c = clock ? parseClock(clock[1]!) : null;
  const dayPart = (clock ? t.slice(0, clock.index) : t)
    .replace(/\b(at|um|à)\b/gi, ' ')
    .replace(/\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b(?=.*\d)/i, ' ') // "Mon, 28 Dec 2026": the weekday adds nothing
    .trim();
  const day = dayPart
    ? parseDayLabel(dayPart, now)
    : c
      ? ([now.getFullYear(), now.getMonth() + 1, now.getDate()] as [number, number, number])
      : null;
  if (!day) return null;
  return iso(day[0], day[1], day[2], ...(c ?? [0, 0]));
}

/** Unix seconds (Telegram) or Slack's "1735380000.123456" → ISO. */
export function fromUnix(value: string | number | null | undefined): string | null {
  const n = typeof value === 'number' ? value : Number.parseFloat(value ?? '');
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}
