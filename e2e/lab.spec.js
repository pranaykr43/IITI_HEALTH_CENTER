/* eslint-env browser */
const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

const seriousProblems = async (page) => {
  // Text that is still fading in has too little contrast for a moment.
  await page.evaluate(() => Promise.allSettled(document.getAnimations().filter((item) => item.effect.getComputedTiming().endTime !== Infinity).map((item) => item.finished)));
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return violations.filter(({ impact }) => ['serious', 'critical'].includes(impact)).map(({ id, nodes }) => `${id}: ${nodes[0].html}`);
};

test('a visitor breaks the clinic, watches the repair and approves it', async ({ page }) => {
  await page.goto('/lab');
  await page.getByRole('link', { name: 'A stranger can cancel your visit' }).click();
  await expect(page.getByRole('status')).toHaveText('Healthy code: the rule is kept');
  await expect(page.getByRole('heading', { name: 'The complaint' })).toBeHidden();

  await page.getByRole('button', { name: 'Break it' }).click();
  await expect(page.getByRole('status')).toHaveText('Broken code: the rule is broken');
  await expect(page.getByText('Asha’s visit is gone')).toBeVisible();

  await page.getByRole('button', { name: 'Send in the AI team' }).click();
  await expect(page.getByText('The complaint arrives.')).toBeVisible();
  await page.getByRole('button', { name: 'Skip to the result' }).click();
  await expect(page.getByRole('heading', { name: 'The fix is waiting for you' })).toBeVisible();

  await page.getByRole('button', { name: 'Approve the fix' }).click();
  await expect(page.getByRole('status')).toHaveText('Repaired code: the rule is kept');
  await expect(page.getByRole('heading', { name: /Repaired/ })).toBeVisible();
  expect(await seriousProblems(page)).toEqual([]);

  await page.getByRole('button', { name: 'Play it again' }).click();
  await expect(page.getByRole('button', { name: 'Break it' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Healthy code: the rule is kept');
});

test('the lab fits a phone and has no serious accessibility problems', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    for (const url of ['/lab', '/lab/double-booking']) {
      await page.goto(url);
      if (url !== '/lab') await expect(page.getByRole('status')).toHaveText('Healthy code: the rule is kept');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      expect(await seriousProblems(page)).toEqual([]);
    }
  }
});

test('on a phone, the repaired clinic is in view after approving', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/lab/double-booking');
  for (const name of ['Break it', 'Send in the AI team', 'Skip to the result', 'Approve the fix']) {
    await page.getByRole('button', { name }).click();
  }
  await expect(page.getByText('Rule kept')).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
});

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });
  test('the whole story can still be read', async ({ page }) => {
    await page.goto('/lab/stranger-cancels');
    for (const name of ['The complaint', 'The team at work', 'The fix is waiting for you', 'What we broke']) {
      await expect(page.getByRole('heading', { name })).toBeVisible();
    }
  });
});
