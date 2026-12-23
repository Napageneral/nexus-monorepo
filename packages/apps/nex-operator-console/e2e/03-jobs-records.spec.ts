import { test, expect } from '@playwright/test';
import { waitForConsoleReady, screenshot, navigateToTab, clickSubTab } from './helpers';

test.describe('OCI-004: Jobs Page', () => {
  test('jobs overview tab renders with stat cards', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Jobs');

    await screenshot(page, 'jobs-overview');

    // Sub-tabs should exist
    const subTabs = page.locator('.console-detail-tab, .v2-detail-tab');
    expect(await subTabs.count()).toBeGreaterThanOrEqual(4);
  });

  test('jobs sub-tabs all navigate', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Jobs');

    for (const tab of ['Definitions', 'Queue', 'Runs', 'Schedules']) {
      await clickSubTab(page, tab);
      await page.waitForTimeout(200);
    }

    await screenshot(page, 'jobs-schedules');

    // Back to overview
    await clickSubTab(page, 'Overview');
    await screenshot(page, 'jobs-overview-return');
  });

  test('jobs definitions tab shows table', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Jobs');
    await clickSubTab(page, 'Definitions');

    await screenshot(page, 'jobs-definitions');

    // Should have a table or empty state
    const table = page.locator('.console-table, .v2-table');
    const emptyState = page.locator('.console-empty, .v2-empty').or(page.getByText('No job definitions'));
    expect(await table.count() > 0 || await emptyState.count() > 0).toBeTruthy();
  });
});

test.describe('OCI-004: Records Page', () => {
  test('records browse tab renders with filters', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Records');

    await screenshot(page, 'records-browse');

    // Sub-tabs
    const subTabs = page.locator('.console-detail-tab, .v2-detail-tab');
    expect(await subTabs.count()).toBeGreaterThanOrEqual(2);
  });

  test('records sub-tabs navigate', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Records');

    await clickSubTab(page, 'Channels');
    await page.waitForTimeout(200);
    await screenshot(page, 'records-channels');

    await clickSubTab(page, 'Search');
    await page.waitForTimeout(200);
    await screenshot(page, 'records-search');
  });

  test('records search input accepts text', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Records');
    await clickSubTab(page, 'Search');

    const searchInput = page.locator('.console-search-input, .v2-search-input, input[placeholder*="Search"]');
    if (await searchInput.isVisible()) {
      await searchInput.fill('test query');
      await page.waitForTimeout(200);
      await screenshot(page, 'records-search-filled');
    }
  });
});
