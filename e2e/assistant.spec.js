const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
async function serious(page) {
  await page.evaluate(async () => {
    await Promise.allSettled(globalThis.document.getAnimations()
      .filter((animation) => animation.timeline === globalThis.document.timeline).map((animation) => animation.finished));
  });
  return (await new AxeBuilder({ page }).withTags(TAGS).analyze()).violations.filter((item) => ['critical', 'serious'].includes(item.impact));
}
const card = (page, name) => page.locator('.card:not([inert])').and(page.getByRole('article', { name }));

// The test server has no key for the AI, so this is also the chat on a day when the AI is away.
test('a visit is booked, accepted, moved and cancelled in the chat', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Try as Patient' }).click();
  await page.getByRole('link', { name: 'Ask the receptionist' }).click();
  await expect(page.getByText('Typed messages are off right now')).toBeVisible();

  await page.getByRole('button', { name: 'Book a visit' }).click();
  const times = card(page, /^Free times with/);
  await times.getByLabel('Doctor').selectOption({ label: 'Dr. Meera Rao, General medicine' });
  await expect(card(page, 'Free times with Dr. Meera Rao')).toBeVisible();
  expect(await serious(page)).toEqual([]);
  await card(page, 'Free times with Dr. Meera Rao').locator('.slot').first().click();
  const booking = card(page, 'New visit');
  await booking.getByLabel('Why do you come?').fill('Sore throat');
  await booking.getByLabel('For how many days?').fill('2');
  expect(await serious(page)).toEqual([]);
  await booking.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByText('Done. An administrator now has to accept the time.')).toBeVisible();

  await page.getByRole('button', { name: 'Continue as administrator' }).click();
  await expect(page.locator('.slip.is-followed')).toContainText('Would like');
  expect(await serious(page)).toEqual([]);
  await page.locator('.slip.is-followed').getByRole('button', { name: 'Accept this time' }).click();
  await expect(page.getByRole('status')).toBeVisible();

  await page.getByRole('button', { name: 'Patient', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your appointments' })).toBeVisible();
  await page.goto('/assistant');
  await page.getByRole('button', { name: 'My visits' }).click();
  const visit = page.locator('.visit-card:not([inert])').filter({ hasText: 'Dr. Meera Rao' });
  await visit.getByRole('button', { name: 'Move' }).click();
  await card(page, 'Free times with Dr. Meera Rao').locator('.slot').last().click();
  await card(page, 'Move a visit').getByRole('button', { name: 'Confirm' }).click();
  await expect(visit).toContainText('An administrator still has to accept that.');
  await visit.getByRole('button', { name: 'Cancel visit' }).click();
  await card(page, 'Cancel a visit').getByRole('button', { name: 'Yes, cancel it' }).click();
  await expect(page.getByText('Your visit is cancelled.')).toBeVisible();
  await expect(visit).toHaveCount(0);
});

test('the chat fits small screens and dark mode', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Try as Patient' }).click();
  await expect(page.getByRole('heading', { name: 'Your appointments' })).toBeVisible();
  await page.goto('/assistant');
  for (const viewport of [{ width: 320, height: 640 }, { width: 768, height: 1024 }]) {
    await page.setViewportSize(viewport);
    await page.getByRole('button', { name: 'Book a visit' }).click();
    await expect(card(page, /^Free times with/)).toBeVisible();
    expect(await page.evaluate(() => globalThis.document.documentElement.scrollWidth - globalThis.innerWidth)).toBeLessThanOrEqual(0);
    expect(await serious(page)).toEqual([]);
  }
});
