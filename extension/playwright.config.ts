// End-to-end test: the real extension (the e2e build) in Chromium, against the real backend app running with fake
// models (backend/scripts/e2e_server.py) and a local test page. Run: pnpm e2e
import { defineConfig } from '@playwright/test';

const uv = process.env.UV ?? 'uv'; // the uv executable, if it isn't on PATH

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  workers: 1, // one browser with the extension at a time
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: { trace: 'retain-on-failure' },
  webServer: [
    {
      command: `"${uv}" run python scripts/e2e_server.py`,
      cwd: '../backend',
      url: 'http://127.0.0.1:8787/v1/health',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      // AskThePage Cloud: the same app in hosted mode (sign-in faked, 2 free questions a day)
      command: `"${uv}" run python scripts/e2e_server.py --hosted`,
      cwd: '../backend',
      url: 'http://127.0.0.1:8789/v1/health',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    { command: 'node e2e/serve.mjs', url: 'http://127.0.0.1:8788/pricing.html', reuseExistingServer: !process.env.CI },
  ],
});
