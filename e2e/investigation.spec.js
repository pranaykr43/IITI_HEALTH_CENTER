const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

for (const scheme of ['light', 'dark']) {
  test(`investigations can be read on any screen, ${scheme}`, async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: scheme, viewport: { width: scheme === 'dark' ? 320 : 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await page.goto('/lab');
      const links = await page.locator('.investigation-list a').evaluateAll((all) => all.map((link) => link.getAttribute('href')));
      expect(links).toHaveLength(3);
      for (const link of links) {
        await page.goto(link);
        await expect(page.getByRole('heading', { name: 'Code tests the idea' })).toBeVisible();
        await expect(page.locator('.experiments svg').first()).toHaveAccessibleName(/visits after the release/);
        await page.getByText('Read the whole log').click();
        await expect(page.getByRole('list', { name: 'What each agent did' })).toBeVisible();
        expect(await page.evaluate(() => globalThis.document.documentElement.scrollWidth - globalThis.document.documentElement.clientWidth), link).toBeLessThanOrEqual(0);
        const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
        expect(violations.filter((item) => ['critical', 'serious'].includes(item.impact)), link).toEqual([]);
      }
    } finally { await context.close(); }
  });
}
