import { describe, expect, it } from 'vitest';
import { littleText } from '@/lib/little-text';

const links = (n: number, text: string) => Array.from({ length: n }, (_, i) => `- [${text} ${i}](https://x.y/${i})`).join('\n');
const layout = { bigFrame: false, scrolls: false };

describe('a page that could hardly be read', () => {
  it('a menu, or next to nothing', () => {
    expect(littleText({ markdown: `# Navigation\n\n${links(8, 'My chat')}`, layout })).toBe('empty');
    expect(littleText({ markdown: 'Loading…', layout })).toBe('empty');
    expect(littleText({ markdown: '![logo](https://x.y/a-very-long-address-that-is-not-text.png)' })).toBe('empty');
  });

  it('short is not empty', () => {
    // example.com, which people try first
    const short = 'This domain is for use in documentation examples without needing permission. Avoid use in operations.';
    expect(littleText({ markdown: short, layout })).toBeNull();
    expect(
      littleText({ markdown: '東京の天気は晴れ、最高気温は十二度です。夜は冷え込むでしょう。明日は雨の予報です。', layout }),
    ).toBeNull();
  });

  it('a list of links can be the page itself', () => {
    expect(littleText({ markdown: links(30, 'A headline about something that happened today'), layout })).toBeNull();
  });

  it('drawn as a picture: only the menus around it can be read', () => {
    const menus = 'File Edit View Insert Format Tools Extensions Help Share Comment only Zoom 100% Normal text Arial 11 '.repeat(3);
    expect(littleText({ markdown: menus, layout: { ...layout, drawn: true } })).toBe('drawn');
    expect(littleText({ markdown: menus, layout })).toBeNull();
    expect(littleText({ markdown: 'A real article with a chart in it. '.repeat(60), layout: { ...layout, drawn: true } })).toBeNull();
  });
});
