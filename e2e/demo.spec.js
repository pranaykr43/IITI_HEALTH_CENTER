const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
async function serious(page) {
  // Judge the colours people read, not a message that is still fading in.
  await page.evaluate(async () => {
    await Promise.allSettled(globalThis.document.getAnimations()
      .filter((animation) => animation.timeline === globalThis.document.timeline).map((animation) => animation.finished));
  });
  return (await new AxeBuilder({ page }).withTags(TAGS).analyze()).violations.filter((item) => ['critical', 'serious'].includes(item.impact));
}

test('one click opens a private copy, and a visit can be followed through every role', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Try as Patient' }).click();
  await expect(page.getByRole('heading', { name: 'Your appointments' })).toBeVisible();
  await page.getByRole('link', { name: 'Open the form' }).click();
  await page.getByRole('button', { name: 'Submit appointment request' }).click();
  await expect(page.getByRole('status')).toContainText('Appointment requested successfully.');

  await page.getByRole('button', { name: 'Continue as administrator' }).click();
  await expect(page.getByRole('heading', { name: 'Scheduling desk' })).toBeVisible();
  const request = page.locator('.slip.is-followed');
  await expect(request).toBeInViewport();
  await request.getByLabel('Doctor').selectOption({ index: 2 });
  await request.locator('.slot:not([disabled])').first().click();
  await request.getByRole('button', { name: 'Schedule' }).click();
  await expect(page.getByRole('status')).toContainText('Appointment scheduled.');
  expect(await serious(page)).toEqual([]);

  await page.getByRole('button', { name: 'Continue as doctor' }).click();
  await expect(page.getByRole('heading', { name: 'Your schedule' })).toBeVisible();
  await page.locator('.slip.is-followed').getByRole('button', { name: 'Complete visit' }).click();
  await expect(page.getByRole('status')).toContainText('Appointment completed.');
  await page.getByRole('button', { name: 'Continue as patient' }).click();
  await expect(page.getByRole('heading', { name: 'Your appointments' })).toBeVisible();
  await expect(page.locator('.slip.is-followed')).toContainText('Paracetamol 500 mg as needed');
  expect(await serious(page)).toEqual([]);

  // Every step also put a message behind the patient's bell.
  await expect(page.locator('[data-bell-count]')).toBeVisible();
  await page.getByRole('link', { name: /^Your notifications, \d+ new$/ }).click();
  await expect(page.getByRole('heading', { name: 'Your visit is recorded' }).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Your appointment is booked' }).first()).toBeVisible();
  expect(await serious(page)).toEqual([]);
  await page.getByRole('button', { name: 'Mark all as read' }).click();
  await expect(page.getByText('Nothing new.')).toBeVisible();
  await expect(page.locator('[data-bell-count]')).toBeHidden();

  await page.getByRole('button', { name: 'Leave demo' }).click();
  await expect(page.getByRole('heading', { name: 'Try it now. No account needed.' })).toBeVisible();
});

test('the front page tells the story while scrolling and fits every screen', async ({ page }) => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 768, height: 1024 }, { width: 390, height: 844 }, { width: 320, height: 700 }]) {
    await page.setViewportSize(viewport);
    await page.goto('/');
    for (const beat of ['2', '4']) {
      await page.locator(`[data-beat="${beat}"]`).evaluate((element) => {
        const box = element.getBoundingClientRect();
        const line = globalThis.innerWidth <= 800 ? 0.625 : 0.505;
        globalThis.scrollTo({ top: globalThis.scrollY + box.top + box.height / 2 - globalThis.innerHeight * line, behavior: 'instant' });
      });
      await expect(page.locator('[data-journey]')).toHaveAttribute('data-now', beat);
    }
    const extra = await page.evaluate(() => globalThis.document.documentElement.scrollWidth - globalThis.document.documentElement.clientWidth);
    expect(extra, `${viewport.width} px wide`).toBeLessThanOrEqual(0);
  }
});

test('visitors who asked for less movement get a still page', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  expect(await page.evaluate(() => globalThis.document.getAnimations().length)).toBe(0);
  await expect(page.locator('.hero-slip .stamp')).toBeVisible();
});

test('page changes are animated on a slow connection too', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'The other browsers cannot report this.');
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route(/\.(css|woff2)/, async (route) => { await new Promise((resolve) => { setTimeout(resolve, 300); }); await route.continue(); });
  await page.addInitScript(() => globalThis.addEventListener('pagereveal', (event) => { globalThis.animated = Boolean(event.viewTransition); }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Try as Patient' }).click();
  await expect(page.getByRole('heading', { name: 'Your appointments' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => globalThis.animated), 'the page was drawn with an animation').toBe(true);
  await page.getByRole('button', { name: 'Leave demo' }).click();
  await expect(page.getByRole('heading', { name: 'Try it now. No account needed.' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => globalThis.animated), 'the page was drawn with an animation').toBe(true);
  expect(errors).toEqual([]);
});
