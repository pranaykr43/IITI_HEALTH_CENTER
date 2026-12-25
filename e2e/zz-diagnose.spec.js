// Temporary: finds out why WebKit on Linux sometimes never finishes loading a page.
const { test } = require('@playwright/test');

const VARIANTS = ['plain', 'less-motion', 'no-preload', 'no-version', 'no-preload-no-version', 'no-css-animation', 'no-smooth-scroll', 'no-rule'];
test('compare', async ({ browser, baseURL }) => {
  test.setTimeout(400_000);
  const report = Object.fromEntries(VARIANTS.map((name) => [name, { visits: 0, stuck: [] }]));
  for (let round = 0; round < 8; round += 1) {
    for (const name of VARIANTS) {
      const context = await browser.newContext({ baseURL, reducedMotion: name === 'less-motion' ? 'reduce' : 'no-preference' });
      const page = await context.newPage();
      await context.request.post(`/__e2e/variant?name=${name}`);
      for (let visit = 0; visit < 12; visit += 1) {
        let step = 'home';
        report[name].visits += 1;
        try {
          await page.goto('/', { timeout: 4_000 });
          step = 'click';
          await page.getByRole('navigation').getByRole('link', { name: 'Patient sign in' }).click({ timeout: 4_000 });
          await page.waitForURL('**/login/patient', { timeout: 4_000 });
          step = 'register';
          await page.goto('/register', { timeout: 4_000 });
        } catch {
          report[name].stuck.push(step);
        }
      }
      await context.close();
    }
  }
  throw new Error(`REPORT ${Object.entries(report).map(([name, { visits, stuck }]) => `${name}: ${stuck.length}/${visits} ${stuck.join(',')}`).join(' | ')}`);
});
