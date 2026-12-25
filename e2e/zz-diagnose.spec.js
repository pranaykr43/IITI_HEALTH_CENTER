// Temporary: finds out why WebKit on Linux sometimes never finishes loading a page.
const { test } = require('@playwright/test');

test('compare', async ({ browser, baseURL }) => {
  test.setTimeout(420_000);
  const name = process.env.VARIANT;
  const stuck = [];
  let visits = 0;
  const end = Date.now() + 330_000;
  while (visits < 600 && Date.now() < end) {
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    await context.request.post(`/__e2e/variant?name=${name}`);
    for (let visit = 0; visit < 20; visit += 1) {
      let step = 'home';
      visits += 1;
      try {
        await page.goto('/', { timeout: 4_000 });
        step = 'click';
        await page.getByRole('navigation').getByRole('link', { name: 'Patient sign in' }).click({ timeout: 4_000 });
        await page.waitForURL('**/login/patient', { timeout: 4_000 });
        step = 'register';
        await page.goto('/register', { timeout: 4_000 });
      } catch {
        stuck.push(step);
      }
    }
    await context.close();
  }
  throw new Error(`REPORT ${name}: ${stuck.length}/${visits} ${stuck.join(',')}`);
});
