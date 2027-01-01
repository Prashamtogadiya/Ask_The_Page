import { describe, expect, it } from 'vitest';
import { isAllowedLink } from '@/lib/safe-links';

describe('isAllowedLink', () => {
  const links = ['https://nimbus.example/pricing', 'https://nimbus.example/über', 'nimbus.example/plans', 'https://nimbus.example'];
  it.each([
    ['https://nimbus.example/pricing', true],
    ['https://nimbus.example/%C3%BCber', true], // as the Markdown renderer writes it
    ['http://nimbus.example/plans', true], // written without https:// in the answer
    ['https://nimbus.example/', true],
    ['https://nimbus.example/pricing?q=my-budget', false], // the page's own site, but an address it never had
    ['https://my-budget.nimbus.example/', false],
    ['https://nimbus.example.evil.com/pricing', false],
    ['javascript:alert(1)', false],
    ['data:text/html,<b>x</b>', false],
    ['/pricing', false],
    ['', false],
  ])('%s → %s', (href, ok) => expect(isAllowedLink(href, links)).toBe(ok));

  it('opens nothing before the answer is finished', () => {
    expect(isAllowedLink('https://nimbus.example/pricing', undefined)).toBe(false);
  });
});
