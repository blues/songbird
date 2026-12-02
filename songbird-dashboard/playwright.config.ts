import { defineConfig, devices } from '@playwright/test';

const port = 3000;
const devServer = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  testIgnore: '**/*.test.ts',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 30_000 },
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
  ],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'hermetic',
      testMatch: /routes\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        baseURL: devServer,
      },
    },
    {
      name: 'production',
      testMatch: /production-smoke\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        baseURL: process.env.E2E_BASE_URL || devServer,
      },
    },
  ],
  webServer: {
    command: 'npm run dev',
    url: devServer,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...process.env,
      VITE_E2E_AUTH: '1',
      // Vite will not let .env files replace variables that are already set.
      // A developer PostHog or Mapbox key would otherwise call out of the sandbox.
      VITE_POSTHOG_KEY: '',
      VITE_POSTHOG_HOST: '',
      VITE_MAPBOX_TOKEN: '',
    },
  },
});
