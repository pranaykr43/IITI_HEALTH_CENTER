const { test, expect } = require('@playwright/test');

// Browsers animate each page change on this site, except for people who asked for less movement.
// Neither way may ever leave a visitor with a page that doesn't finish loading.
for (const reducedMotion of ['no-preference', 'reduce']) {
  test(`every page finishes loading, one after the other (reduced motion: ${reducedMotion})`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ reducedMotion });
    const stuck = [];
    for (let visit = 0; visit < 60 && stuck.length < 5; visit += 1) {
      const address = ['/', '/login', '/lab', '/status', '/dashboard'][visit % 5];
      await page.goto(address, { timeout: 8_000 }).catch((error) => stuck.push(`${visit} ${address}: ${error.message.split('\n')[0]}`));
    }
    expect(stuck).toEqual([]);
  });
}
