import { defineConfig, devices } from '@playwright/test';
import { availableParallelism } from 'node:os';

const ci = !!process.env.CI;

export default defineConfig({
  testDir: './tests/e2e',
  forbidOnly: ci,
  fullyParallel: !ci,
  workers: ci ? 1 : Math.min(4, availableParallelism()),
  timeout: 30000,
  expect: { timeout: 10000 },
  retries: 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    serviceWorkers: 'block',
  },
  projects: [
    {
      name: 'desktop',
      testMatch: '*.desktop.spec.ts',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 1000 } },
    },
    {
      name: 'mobile',
      testMatch: '*.mobile.spec.ts',
      use: { ...devices['iPhone 13'], defaultBrowserType: 'chromium' },
    },
  ],
});
