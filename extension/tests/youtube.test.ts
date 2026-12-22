import { describe, expect, it } from 'vitest';
import { cleanVideoTitle, fmtTime, timeOfSection, youtubeVideoId } from '@/lib/youtube';

const VID = 'aircAruvnKk';

describe('youtubeVideoId (same rules as the backend)', () => {
  it.each([
    [`https://www.youtube.com/watch?v=${VID}`, VID],
    [`https://www.youtube.com/watch?v=${VID}&t=42s&list=PL1`, VID],
    [`https://m.youtube.com/watch?v=${VID}`, VID],
    [`https://youtu.be/${VID}?t=10`, VID],
    [`https://www.youtube.com/shorts/${VID}`, VID],
    [`https://www.youtube.com/live/${VID}`, VID],
    [`https://www.youtube.com/embed/${VID}`, VID],
    ['https://www.youtube.com/watch?v=short', null],
    ['https://www.youtube.com/@channel', null],
    ['https://www.youtube.com/', null],
    [`https://evil.example.com/watch?v=${VID}`, null],
    ['not a url', null],
  ])('%s', (url, id) => expect(youtubeVideoId(url)).toBe(id));
});

describe('time helpers', () => {
  it('round-trips section times', () => {
    for (const s of [0, 5, 65, 599, 3600, 3725]) expect(timeOfSection(fmtTime(s))).toBe(s);
    expect(timeOfSection('Video > 1:02:05')).toBe(3725);
    expect(timeOfSection('Page 4')).toBeNull();
    expect(timeOfSection('')).toBeNull();
  });

  it('cleans tab titles', () => {
    expect(cleanVideoTitle('(3) But what is a neural network? - YouTube')).toBe('But what is a neural network?');
    expect(cleanVideoTitle('Plain title')).toBe('Plain title');
  });
});
