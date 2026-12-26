const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
// Scans the same step in a tab of its own. Playwright's Firefox crashes when a test goes on waiting
// in a page that axe has scanned, on every page of this site.
async function serious(page) {
  const phase = await page.locator('[data-outage]').getAttribute('data-phase');
  const copy = await page.context().newPage();
  try {
    await copy.setViewportSize(page.viewportSize());
    await copy.goto(page.url());
    await expect(copy.locator('[data-outage]')).toHaveAttribute('data-phase', phase);
    await copy.evaluate(async () => {
      await Promise.all(globalThis.document.getAnimations()
        .filter((animation) => animation.effect.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {})));
    });
    const { violations } = await new AxeBuilder({ page: copy }).withTags(TAGS).analyze();
    return violations.filter((item) => ['critical', 'serious'].includes(item.impact));
  } finally {
    await copy.close();
  }
}
const tooWide = (page) => page.evaluate(() => globalThis.document.documentElement.scrollWidth - globalThis.document.documentElement.clientWidth);

test('a visitor releases a slow version, hears the alarm and repairs it while somebody else watches', async ({ page, browser }) => {
  test.setTimeout(150_000);
  const problems = [];
  page.on('pageerror', (error) => problems.push(error.message));
  // One outage at a time: a repeated test has to wait until the one before has closed.
  await expect.poll(async () => (await page.request.get('/lab/outage')).text(), { timeout: 40_000 }).toContain('data-on="false"');
  await page.goto('/lab');
  await page.getByRole('link', { name: 'Start the practice outage' }).click();
  await expect(page.getByRole('heading', { name: 'You are on call' })).toBeVisible();
  expect(await serious(page)).toEqual([]);

  await page.getByRole('button', { name: 'Open it', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Everything works' })).toBeVisible({ timeout: 45_000 });

  const phone = await browser.newContext({ viewport: { width: 320, height: 700 }, colorScheme: 'dark' });
  try {
    const watcher = await phone.newPage();
    await watcher.goto(page.url());
    await expect(watcher.getByText('You are watching their outage live.')).toBeVisible();
    await expect(watcher.getByRole('button', { name: 'Release version 2.1' })).toBeHidden();

    await page.getByRole('button', { name: 'Release version 2.1' }).click();
    await expect(page.getByRole('heading', { name: 'The alarm is ringing' })).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-evidence="plan"]')).toContainText('SCAN audit_log');
    await expect(watcher.getByRole('heading', { name: 'The alarm is ringing' })).toBeVisible();
    await expect(watcher.getByRole('button', { name: 'Undo the release' })).toBeHidden();
    expect(await serious(page)).toEqual([]);
    expect(await serious(watcher)).toEqual([]);
    expect(await tooWide(watcher)).toBeLessThanOrEqual(0);

    await watcher.getByRole('button', { name: 'Ask the AI team' }).click();
    await expect(watcher.getByText(/^Suspects C2: /)).toBeVisible({ timeout: 15_000 });
    await expect(watcher.getByText(/Every page shows the same as before/)).toBeVisible({ timeout: 15_000 });
    expect(await tooWide(watcher)).toBeLessThanOrEqual(0);
  } finally {
    await phone.close();
  }

  await page.getByRole('button', { name: 'Release the repair' }).click();
  await expect(page.getByRole('heading', { name: 'The outage is over' })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-check]')).toHaveText('No problems');
  expect(await serious(page)).toEqual([]);
  await page.getByRole('button', { name: 'Close the clinic' }).click();
  await expect(page.getByRole('button', { name: 'Run it again' })).toBeVisible();
  expect(problems).toEqual([]);
});
