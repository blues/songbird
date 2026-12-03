import { expect, test } from '@playwright/test';

/**
 * Read-only check against a deployed dashboard. Skipped unless E2E_BASE_URL
 * is set (for example https://songbird.live). It never submits credentials
 * and only opens pages that render without a session.
 */
const productionBaseUrl = process.env.E2E_BASE_URL;

test.describe('production smoke', () => {
  test.skip(!productionBaseUrl, 'Set E2E_BASE_URL to run the read-only production smoke');

  test('sign-in screen renders', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Songbird' })).toBeVisible();
    await expect(page.getByText('Fleet Management Dashboard')).toBeVisible();
    await expect(page.getByLabel('Username (email)')).toBeVisible();
  });

  test('unknown public device route renders an error state', async ({ page }) => {
    await page.goto('/public/device/songbird-e2e-missing');
    await expect(page.getByRole('heading', { name: 'Device Not Found' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Sign In to Dashboard' })).toBeVisible();
  });
});
