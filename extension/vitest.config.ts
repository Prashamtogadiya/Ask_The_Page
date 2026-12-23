import { defineConfig } from 'vitest/config';
import { WxtVitest } from 'wxt/testing/vitest-plugin';

// WxtVitest: same aliases/auto-imports as the extension build, plus an in-memory fake `browser`.
export default defineConfig({
  plugins: [WxtVitest()],
  test: { environment: 'jsdom', include: ['tests/**/*.test.{ts,tsx}'] },
});
