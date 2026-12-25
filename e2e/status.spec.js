/* eslint-env browser */
const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

test('a visitor can see how the website is doing', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Live status', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Live status' })).toBeVisible();
  await expect(page.locator('[data-target]')).toHaveCount(4);
  // The visit to the home page is already counted.
  await expect(page.locator('[data-chart="speed"]')).toBeVisible();
  // Not getByRole: together with the accessibility check below, it crashes Playwright's Firefox 159.
  await expect(page.locator('[aria-label="Pages that used the most time"]')).toContainText('GET /');

  await page.locator('[data-chart="visits"] .plot').hover({ position: { x: 5, y: 60 } });
  await expect(page.locator('[data-tip]')).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-tip]')).toBeHidden();

  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(violations.map(({ id, nodes }) => ({ id, nodes: nodes.map((node) => node.target) }))).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('the numbers refresh and open details stay open', async ({ page }) => {
  await page.clock.install();
  await page.goto('/login');
  await page.goto('/status');
  await page.getByText('See the numbers').click();
  const refreshed = page.waitForResponse('**/status/live');
  await page.clock.runFor(10_500);
  await refreshed;
  await expect(page.locator('#numbers')).toHaveAttribute('open', '');
  await expect(page.locator('#numbers summary')).toBeFocused();

  await page.route('**/status/live', (route) => route.abort());
  await page.clock.runFor(10_500);
  await expect(page.locator('[data-offline]')).toBeVisible();
});
