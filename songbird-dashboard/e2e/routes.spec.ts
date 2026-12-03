import { device, E2E_CONFIG } from './fixtures';
import { assertHermetic, expect, signInForE2E, test } from './hermetic';

test.describe('authenticated routes', () => {
  test.beforeEach(async ({ page }) => {
    await signInForE2E(page);
  });

  test('header fleet selection filters the dashboard device list', async ({ page, harness }) => {
    const deviceListUrls: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && url.pathname === '/v1/devices') {
        deviceListUrls.push(`${url.pathname}${url.search}`);
      }
    });

    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Fleet Dashboard' })).toBeVisible();
    await expect(visibleText(page, 'Field Kit Alpha')).toBeVisible();
    await expect(visibleText(page, 'Field Kit Beta')).toBeVisible();

    const fleetSelect = page.locator('header').getByRole('combobox');
    await fleetSelect.click();
    await page.getByRole('option', { name: 'Demo Fleet' }).click();

    await expect(visibleText(page, 'Field Kit Alpha')).toBeVisible();
    await expect(page.getByText('Field Kit Beta')).toHaveCount(0);
    expect(deviceListUrls.some((url) => url.includes('fleet=fleet-demo'))).toBe(true);
    expect(deviceListUrls.some((url) => url.includes('fleet_uid='))).toBe(false);

    await fleetSelect.click();
    await page.getByRole('option', { name: 'All Fleets' }).click();
    await expect(visibleText(page, 'Field Kit Alpha')).toBeVisible();
    await expect(visibleText(page, 'Field Kit Beta')).toBeVisible();

    assertHermetic(harness);
  });

  test('dashboard shows the fleet summary', async ({ page, harness }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Fleet Dashboard' })).toBeVisible();
    await expect(page.getByText('Total Devices')).toBeVisible();
    await expect(page.getByText('Recent Activity')).toBeVisible();
    await expect(page.getByText('Temperature 42.0°C exceeds 35.0°C threshold').first()).toBeVisible();
    await expect(visibleText(page, 'Field Kit Alpha')).toBeVisible();
    await expect(visibleText(page, 'e2e-admin@songbird.test')).toBeVisible();
    await expect(page.getByRole('link', { name: 'My Device' })).toBeVisible();
    await expect(page.getByTestId('mapbox-stub').first()).toBeVisible();
    assertHermetic(harness);
  });

  test('fleet map lists the device', async ({ page, harness }) => {
    await page.goto('/map');
    await expect(page.getByPlaceholder('Search devices...')).toBeVisible();
    await expect(visibleText(page, 'Field Kit Alpha')).toBeVisible();
    await expect(visibleText(page, 'Boston, MA')).toBeVisible();
    await expect(page.getByTestId('mapbox-stub')).toBeVisible();
    assertHermetic(harness);
  });

  test('devices list shows the device', async ({ page, harness }) => {
    await page.goto('/devices');
    await expect(page.getByRole('heading', { name: 'Devices' })).toBeVisible();
    await expect(visibleText(page, 'Field Kit Alpha')).toBeVisible();
    await expect(visibleText(page, device.serial_number)).toBeVisible();
    assertHermetic(harness);
  });

  test('device detail shows the selected device', async ({ page, harness }) => {
    await page.goto(`/devices/${device.serial_number}`);
    await expect(page.getByRole('heading', { name: 'Field Kit Alpha' })).toBeVisible();
    await expect(page.getByText('Fleet: Demo Fleet')).toBeVisible();
    await expect(visibleText(page, 'High Temperature')).toBeVisible();
    await expect(page.getByText('Temperature 42.0°C exceeds 35.0°C threshold')).toBeVisible();
    await expect(page.getByTestId('mapbox-stub').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'View in Notehub' })).toHaveAttribute(
      'href',
      `https://notehub.io/project/${E2E_CONFIG.notehubProjectUID}/devices/${device.device_uid}`,
    );
    assertHermetic(harness);
  });

  test('alerts shows the active temperature alert', async ({ page, harness }) => {
    await page.goto('/alerts');
    await expect(page.getByRole('heading', { name: 'Alerts' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'High Temperature' })).toBeVisible();
    await expect(page.getByText('Temperature 42.0°C exceeds 35.0°C threshold')).toBeVisible();
    await expect(page.getByRole('link', { name: /High Temperature/ })).toHaveAttribute(
      'href',
      `/devices/${device.serial_number}`,
    );
    await expect(page.getByText('Field Kit Alpha').first()).toBeVisible();
    assertHermetic(harness);
  });

  test('commands shows ping history', async ({ page, harness }) => {
    await page.goto('/commands');
    await expect(page.getByRole('heading', { name: 'Commands' })).toBeVisible();
    await expect(page.getByText('Send commands and view command history across all devices')).toBeVisible();
    await expect(visibleText(page, 'Ping')).toBeVisible();
    await expect(visibleText(page, 'Field Kit Alpha')).toBeVisible();
    assertHermetic(harness);
  });

  test('analytics shows the chat shell', async ({ page, harness }) => {
    await page.goto('/analytics');
    await expect(page.getByRole('heading', { name: 'Analytics' })).toBeVisible();
    await expect(page.getByText('Ask questions about your Songbird devices in natural language')).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Analytics Chat' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Context Manager' })).toBeVisible();
    await expect(page.getByText('No conversations yet')).toBeVisible();
    assertHermetic(harness);
  });

  test('settings shows preferences and admin tabs', async ({ page, harness }) => {
    await page.goto('/settings');
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await expect(page.getByText('Manage your preferences and system settings')).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Display Preferences' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'User Management' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Display Preferences' })).toBeVisible();
    assertHermetic(harness);
  });
});

test('public device view renders without signing in', async ({ page, harness }) => {
  await page.goto(`/public/device/${device.serial_number}`);
  await expect(page.getByText('Public Device View')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Field Kit Alpha' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign In' })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/public/device/${device.serial_number}$`));
  await expect(page.getByTestId('mapbox-stub')).toBeVisible();
  assertHermetic(harness);
});

function visibleText(page: import('@playwright/test').Page, text: string) {
  return page.getByText(text).filter({ visible: true }).first();
}
