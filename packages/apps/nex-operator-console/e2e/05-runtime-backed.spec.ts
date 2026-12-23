import { test, expect } from '@playwright/test';
import { waitForConsoleReady, navigateToTab, clickSubTab, screenshot } from './helpers';

const runtimeBacked = process.env.E2E_REQUIRE_RUNTIME === '1';

test.describe('Runtime-backed operator console proof', () => {
  test.skip(!runtimeBacked, 'runtime-backed assertions only run when E2E_REQUIRE_RUNTIME=1');

  test('connects to the seeded runtime', async ({ page }) => {
    await waitForConsoleReady(page);

    const connected = await page.evaluate(() => {
      const app = document.querySelector('nexus-app') as
        | { connected?: boolean; lastError?: string | null }
        | null;
      return {
        connected: app?.connected === true,
        lastError: app?.lastError ?? null,
      };
    });
    expect(connected).toEqual({ connected: true, lastError: null });
  });

  test('shows runtime-backed schedules', async ({ page }) => {
    await waitForConsoleReady(page);

    await navigateToTab(page, 'Jobs');
    await clickSubTab(page, 'Schedules');
    await expect(page.getByText('cleanroom-browser-schedule')).toBeVisible();
    await screenshot(page, 'runtime-backed-schedules');
  });
});
