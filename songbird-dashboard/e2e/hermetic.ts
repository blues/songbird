import { test as base, expect } from '@playwright/test';
import { E2E_AUTH_STORAGE_KEY } from '../src/e2e/amplifyAuthStub';
import { API_ORIGIN, E2E_CONFIG, fixtureFor } from './fixtures';

const BENIGN_CONSOLE = [/ResizeObserver loop/];

type Harness = {
  unexpected: string[];
  consoleErrors: string[];
};

function isLocalHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

export const test = base.extend<{ harness: Harness }>({
  harness: async ({ page }, use) => {
    const unexpected: string[] = [];
    const consoleErrors: string[] = [];

    page.on('console', (message) => {
      if (message.type() !== 'error') {
        return;
      }
      const text = message.text();
      if (BENIGN_CONSOLE.some((pattern) => pattern.test(text))) {
        return;
      }
      consoleErrors.push(text);
    });
    page.on('pageerror', (error) => {
      consoleErrors.push(error.message);
    });

    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());

      if (isLocalHost(url.hostname)) {
        if (url.pathname === '/config.json') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(E2E_CONFIG),
          });
          return;
        }
        await route.continue();
        return;
      }

      if (url.origin === API_ORIGIN) {
        if (request.method() === 'OPTIONS') {
          await route.fulfill({
            status: 204,
            headers: {
              'access-control-allow-origin': '*',
              'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
              'access-control-allow-headers': 'authorization,content-type',
            },
          });
          return;
        }
        const body = fixtureFor(request.method(), url);
        if (body === undefined) {
          unexpected.push(`${request.method()} ${url.pathname}${url.search}`);
          await route.fulfill({
            status: 404,
            contentType: 'application/json',
            headers: { 'access-control-allow-origin': '*' },
            body: JSON.stringify({ error: 'unmocked e2e route' }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'access-control-allow-origin': '*' },
          body: JSON.stringify(body),
        });
        return;
      }

      if (url.hostname === 'api.mapbox.com') {
        await route.fulfill({
          status: 200,
          contentType: 'text/css',
          body: '/* mapbox stylesheet stub */',
        });
        return;
      }

      unexpected.push(`${request.method()} ${url.href}`);
      await route.abort('blockedbyclient');
    });

    await use({ unexpected, consoleErrors });
  },
});

export { expect };

export async function signInForE2E(page: import('@playwright/test').Page): Promise<void> {
  await page.addInitScript((key) => {
    localStorage.setItem(key, '1');
  }, E2E_AUTH_STORAGE_KEY);
}

export function assertHermetic(harness: Harness): void {
  expect(harness.unexpected, 'requests left the hermetic sandbox').toEqual([]);
  expect(harness.consoleErrors, 'console or page errors').toEqual([]);
}
