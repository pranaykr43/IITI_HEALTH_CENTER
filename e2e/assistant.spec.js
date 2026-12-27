const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
// Chromium and WebKit do this scan. Playwright's Firefox crashes when a test goes on in a page after it.
async function serious(page) {
  if (page.context().browser().browserType().name() === 'firefox') return [];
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
  await times.getByLabel('Doctor').selectOption({ label: 'Dr. Arjun Iyer, Dermatology' });
  await expect(card(page, 'Free times with Dr. Arjun Iyer')).toBeVisible();
  expect(await serious(page)).toEqual([]);
  await card(page, 'Free times with Dr. Arjun Iyer').locator('.slot').first().click();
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
  const visit = page.locator('.visit-card:not([inert])').filter({ hasText: 'Dr. Arjun Iyer' });
  await visit.getByRole('button', { name: 'Move' }).click();
  await card(page, 'Free times with Dr. Arjun Iyer').locator('.slot').last().click();
  await card(page, 'Move a visit').getByRole('button', { name: 'Confirm' }).click();
  await expect(visit).toContainText('An administrator still has to accept that.');
  await visit.getByRole('button', { name: 'Cancel visit' }).click();
  await card(page, 'Cancel a visit').getByRole('button', { name: 'Yes, cancel it' }).click();
  await expect(page.getByText('Your visit is cancelled.')).toBeVisible();
  await expect(visit).toHaveCount(0);
});

test('the popup starts a demo from the front page and follows the patient', async ({ page }) => {
  await page.goto('/');
  const launcher = page.getByRole('button', { name: 'Chat with the receptionist' });
  const popup = page.getByRole('dialog', { name: 'Receptionist' });
  await launcher.click();
  await expect(popup).toBeVisible();
  expect(await serious(page)).toEqual([]);
  await popup.getByRole('button', { name: 'Start chatting' }).click();
  await expect(page.getByRole('heading', { name: 'Your appointments' })).toBeVisible();
  await expect(popup).toBeVisible();

  // A visit booked in the popup appears on the page behind it.
  await popup.getByRole('button', { name: 'Book a visit' }).click();
  await card(page, /^Free times with/).locator('.slot').first().click();
  await card(page, 'New visit').getByLabel('Why do you come?').fill('Booked in the popup');
  await card(page, 'New visit').getByLabel('For how many days?').fill('1');
  await card(page, 'New visit').getByRole('button', { name: 'Confirm' }).click();
  await expect(page.locator('#main')).toContainText('Booked in the popup');
  await expect(page.getByRole('button', { name: 'Continue as administrator' })).toBeInViewport();
  await page.getByRole('button', { name: 'Continue as administrator' }).click({ trial: true });

  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Request an appointment' }).click();
  await expect(page.getByRole('heading', { name: 'Request an appointment' })).toBeVisible();
  await expect(popup).toContainText('Done. An administrator now has to accept the time.');
  await expect(popup.locator('.visit-card:not([inert])').first()).toBeVisible();
  expect(await serious(page)).toEqual([]);
  await popup.getByRole('button', { name: 'My visits' }).focus();
  await page.keyboard.press('Escape');
  await expect(popup).toBeHidden();
  await expect(launcher).toBeFocused();
});

test('on a phone the popup fills the screen and closes again', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Try as Patient' }).click();
  await expect(page.getByRole('heading', { name: 'Your appointments' })).toBeVisible();
  await page.getByRole('button', { name: 'Chat with the receptionist' }).click();
  const popup = page.getByRole('dialog', { name: 'Receptionist' });
  await popup.getByRole('button', { name: 'Book a visit' }).click();
  await expect(card(page, /^Free times with/)).toBeVisible();
  // Repeated, because the window moves a little while it opens.
  await expect.poll(async () => { const box = await popup.boundingBox(); return [box.x, box.y, box.width, box.height].map(Math.round); }).toEqual([0, 0, 360, 640]);
  expect(await serious(page)).toEqual([]);
  await popup.getByRole('button', { name: 'Close the chat' }).click();
  await expect(popup).toBeHidden();
  expect(await page.evaluate(() => globalThis.document.documentElement.scrollWidth - globalThis.innerWidth)).toBeLessThanOrEqual(0);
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
