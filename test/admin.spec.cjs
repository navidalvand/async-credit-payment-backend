/**
 * Real Chromium workflow against the administrative UI; no mocked API responses.
 */

const { test, expect } = require('@playwright/test');
const { randomUUID } = require('node:crypto');

test('administrator can provision, credit, inspect, report and clear a browser session', async ({ page }) => {
  const url = process.env.BROWSER_API_URL || 'http://127.0.0.1:3000';
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(url + '/admin');
  await expect(page.locator('h1')).toContainText('Credit Payments');
  // Authentication must fail before any administrator data is exposed.
  await page.locator('#token').fill('x'.repeat(64));
  await page.locator('#connect').click();
  await expect(page.locator('#status')).toContainText('401');
  await page.locator('#token').fill(process.env.ADMIN_TOKEN);
  await page.locator('#connect').click();
  await expect(page.locator('#status')).toHaveText('Ready');
  const name = 'browser-' + randomUUID();
  await page.locator('#name').fill(name);
  await page.locator('#create').click();
  await expect(page.locator('#created')).toContainText(name);
  await expect(page.locator('#status')).toHaveText('Ready');
  const user = JSON.parse(await page.locator('#created').textContent());
  await expect(page.locator('#users')).toContainText(name);
  await page.locator('#user').fill(user.id);
  await page.locator('#details').click();
  await expect(page.locator('#detailOutput')).toContainText('"balance": "0"');
  await expect(page.locator('#status')).toHaveText('Ready');
  await page.locator('#amount').fill('125');
  await page.locator('#reference').fill('browser-credit');
  // The UI replaces its idempotency key only after a successful credit.
  const key = await page.locator('#key').inputValue();
  await page.locator('#credit').click();
  await expect(page.locator('#creditOutput')).toContainText('"amount": "125"');
  await expect(page.locator('#detailOutput')).toContainText('"balance": "125"');
  await expect(page.locator('#transactions')).toContainText('browser-credit');
  await expect(page.locator('#status')).toHaveText('Ready');
  await expect(page.locator('#key')).not.toHaveValue(key);
  for (const period of ['day', 'month', 'year']) {
    await page.locator('#period').selectOption(period);
    await page.locator('#report').click();
    await expect(page.locator('#status')).toHaveText('Ready');
    await expect(page.locator('#reportOutput table')).toBeVisible();
  }
  // Credentials are ephemeral, not persisted in browser storage.
  await page.locator('#logout').click();
  await expect(page.locator('#token')).toHaveValue('');
  await expect(page.locator('#created')).toHaveText('');
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(errors).toEqual([]);
});
