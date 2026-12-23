import { test, expect } from '@playwright/test';
import { waitForConsoleReady, screenshot, navigateToTab } from './helpers';

test.describe('OCI-003: Connectors Page', () => {
  test('connectors tab renders', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Connectors');

    await screenshot(page, 'connectors-page');

    // Runtime-backed Connectors should render the integrations selector surface.
    await expect(page.getByText('Select a connection')).toBeVisible();
  });

  test('connectors shows platform picker or connected list', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Connectors');

    // Connectors should show either discovered adapters or the runtime-backed empty state.
    const adapterGrid = page.locator('.connect-adapter-grid, .connect-adapter-card');
    const emptyState = page.getByText('No adapters registered in this runtime.');

    const hasContent = await adapterGrid.count() > 0 || await emptyState.count() > 0;
    expect(hasContent).toBeTruthy();

    await screenshot(page, 'connectors-content');
  });
});
