import { describe, expect, it } from 'vitest';
import { fromUnix, inferDateOrder, parseClock, parseDateTime, parseDayLabel, splitWhatsAppStamp, whatsAppTime } from '@/lib/chat/time';

const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).toISOString();
const NOW = new Date(2026, 11, 29, 10, 0); // Tue 29 Dec 2026, 10:00

describe('clock times', () => {
  it.each([
    ['14:03', [14, 3]],
    ['2:03 PM', [14, 3]],
    ['2:03 pm', [14, 3]],
    ['12:05 a.m.', [0, 5]],
    ['12:05 PM', [12, 5]],
    ['09.30', [9, 30]],
    ['14:03:45', [14, 3]],
  ])('%s', (text, want) => expect(parseClock(text)).toEqual(want));
  it.each(['25:00', '13:00 PM', 'noon', '7'])('rejects %s', (text) => expect(parseClock(text)).toBeNull());
});

describe('WhatsApp stamps', () => {
  it('splits the pre-plain text', () => {
    expect(splitWhatsAppStamp('[14:03, 20/12/2026] Riya Sharma: ')).toEqual({ clock: '14:03', date: '20/12/2026', sender: 'Riya Sharma' });
    expect(splitWhatsAppStamp('[2:03 pm, 12/20/2026] +91 98765 43210: ')).toEqual({
      clock: '2:03 pm',
      date: '12/20/2026',
      sender: '+91 98765 43210',
    });
    expect(splitWhatsAppStamp('Riya: hi')).toBeNull();
  });
  it('a day above 12 anywhere in the conversation decides the order; else the locale', () => {
    expect(inferDateOrder(['05/06/2026', '20/12/2026'], 'en-US')).toBe('dmy');
    expect(inferDateOrder(['05/06/2026', '12/20/2026'], 'en-GB')).toBe('mdy');
    expect(inferDateOrder(['05/06/2026'], 'en-US')).toBe('mdy');
    expect(inferDateOrder(['05/06/2026'], 'en-IN')).toBe('dmy');
  });
  it('builds the time in either order, 2-digit years, year-first dates; rejects impossible dates', () => {
    expect(whatsAppTime('14:03', '20/12/2026', 'dmy')).toBe(local(2026, 12, 20, 14, 3));
    expect(whatsAppTime('2:03 pm', '12/20/26', 'mdy')).toBe(local(2026, 12, 20, 14, 3));
    expect(whatsAppTime('14:03', '2026/12/20', 'mdy')).toBe(local(2026, 12, 20, 14, 3));
    expect(whatsAppTime('14:03', '31/02/2026', 'dmy')).toBeNull();
  });
});

describe('day labels and full stamps', () => {
  it.each([
    ['Today', [2026, 12, 29]],
    ['Yesterday', [2026, 12, 28]],
    ['Monday', [2026, 12, 28]],
    ['Tuesday', [2026, 12, 22]], // a week ago: names are used for the past week, never for today
    ['December 28', [2026, 12, 28]],
    ['December 30', [2025, 12, 30]], // no year and in the future: last year
    ['28 December 2025', [2025, 12, 28]],
    ['Dec 28th', [2026, 12, 28]],
  ])('%s', (label, want) => expect(parseDayLabel(label, NOW)).toEqual(want));

  it.each([
    ['Dec 28, 2026, 2:03 PM', local(2026, 12, 28, 14, 3)], // Gmail (US)
    ['Mon, 28 Dec 2026, 14:03', local(2026, 12, 28, 14, 3)], // Gmail (UK)
    ['Mon, Dec 28, 2026, 2:03\u202fPM (1 day ago)', local(2026, 12, 28, 14, 3)],
    ['Yesterday 14:03', local(2026, 12, 28, 14, 3)],
    ['December 28 at 2:03 PM', local(2026, 12, 28, 14, 3)],
    ['14:03', local(2026, 12, 29, 14, 3)], // a clock alone: today
  ])('%s', (text, want) => expect(parseDateTime(text, NOW)).toBe(want));

  it('unix seconds and Slack timestamps', () => {
    expect(fromUnix('1735380000.123456')).toBe(new Date(1735380000123.456).toISOString());
    expect(fromUnix(1735380000)).toBe(new Date(1735380000000).toISOString());
    expect(fromUnix('')).toBeNull();
  });
});
