import { describe, expect, it } from 'vitest';
import { isAllowedLink } from '@/lib/safe-links';

describe('isAllowedLink', () => {
  const allowed = ['nimbus.example', 'github.com'];
  it.each([
    ['https://nimbus.example/pricing', true],
    ['https://www.nimbus.example/x', true],
    ['https://docs.nimbus.example/a', true],
    ['https://github.com/pgvector/pgvector', true],
    ['https://nimbus-billing.evil.example/renew', false],
    ['https://nimbus.example.evil.com/x', false], // look-alike
    ['javascript:alert(1)', false],
    ['data:text/html,<b>x</b>', false],
    ['/relative/path', false],
    ['', false],
  ])('%s → %s', (href, ok) => expect(isAllowedLink(href, allowed)).toBe(ok));
});
