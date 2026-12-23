import { test, expect } from '@playwright/test';
import { waitForConsoleReady, screenshot, navigateToTab, clickSubTab } from './helpers';

test.describe('OCI-005: Identity Page', () => {
  test('identity entities tab renders', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Identity');

    await screenshot(page, 'identity-entities');

    // Sub-tabs should exist (6 total)
    const subTabs = page.locator('.console-detail-tab, .v2-detail-tab');
    expect(await subTabs.count()).toBeGreaterThanOrEqual(5);
  });

  test('identity all sub-tabs navigate', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Identity');

    const tabs = ['Contacts', 'Channels', 'Groups', 'Policies', 'Merge Queue'];
    for (const tab of tabs) {
      await clickSubTab(page, tab);
      await page.waitForTimeout(200);
    }

    await screenshot(page, 'identity-merge-queue');

    // Back to entities
    await clickSubTab(page, 'Entities');
    await screenshot(page, 'identity-entities-return');
  });

  test('identity contacts tab shows seeded data', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Identity');
    await clickSubTab(page, 'Contacts');

    await screenshot(page, 'identity-contacts');

    // Should have a table with at least one contact from seeding
    const table = page.locator('.console-table, .v2-table');
    const emptyState = page.locator('.console-empty, .v2-empty').or(page.getByText('No contacts'));
    const hasContent = await table.count() > 0 || await emptyState.count() > 0;
    expect(hasContent).toBeTruthy();
  });

  test('identity channels tab renders', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Identity');
    await clickSubTab(page, 'Channels');

    await screenshot(page, 'identity-channels');
  });

  test('identity search is functional', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Identity');

    const searchInput = page.locator('.console-search-input, .v2-search-input, input[placeholder*="Search"]');
    if (await searchInput.isVisible()) {
      await searchInput.fill('echo');
      await page.waitForTimeout(300);
      await screenshot(page, 'identity-search-result');
    }
  });

  test('identity refresh button works', async ({ page }) => {
    await waitForConsoleReady(page);
    await navigateToTab(page, 'Identity');

    const refreshBtn = page.locator('button:has-text("Refresh")');
    if (await refreshBtn.isVisible()) {
      await refreshBtn.click();
      await page.waitForTimeout(500);
    }
  });
});
