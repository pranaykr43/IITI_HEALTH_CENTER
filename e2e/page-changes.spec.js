const { test, expect } = require('@playwright/test');

// Browsers animate a page change after a click on this site, except for people who asked for less
// movement. Somebody who goes on to the next page during the animation must get that page too.
// WebKit on Linux did not always finish loading it, see the notes in src/views/partials/head.ejs.
for (const reducedMotion of ['no-preference', 'reduce']) {
  test(`the next page loads while a page change is still animated (reduced motion: ${reducedMotion})`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ reducedMotion });
    const stuck = [];
    for (let visit = 0; visit < 40 && stuck.length < 5; visit += 1) {
      try {
        await page.goto('/', { timeout: 8_000 });
        await page.getByRole('navigation').getByRole('link', { name: 'Patient sign in' }).click({ timeout: 8_000 });
        await page.waitForURL('**/login/patient', { timeout: 8_000 });
        await page.goto('/register', { timeout: 8_000 });
      } catch (error) {
        stuck.push(`visit ${visit}: ${error.message.split('\n')[0]}`);
      }
    }
    expect(stuck).toEqual([]);
  });
}
