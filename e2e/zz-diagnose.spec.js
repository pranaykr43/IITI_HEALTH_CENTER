// Temporary: finds out why WebKit on Linux sometimes never finishes loading a page.
const { test } = require('@playwright/test');
const edits = {
  plain: null, 'less-motion': null, 'via-route': (html) => html,
  'no-transition-rule': (html) => html.replace(/<style>@supports[^<]*<\/style>/, ''),
  'no-preload': (html) => html.replace(/<link rel="preload"[^>]*>/, ''),
  'no-css-animation': (html) => html.replace('</head>', '<style>*,*::before,*::after{animation:none!important;transition:none!important}</style></head>'),
  'no-font': (html) => html.replace(/<link rel="preload"[^>]*>/, '').replace('</head>', '<style>*{font-family:sans-serif!important}</style></head>'),
};
const within = (promise, ms) => Promise.race([promise.catch((error) => `error: ${error.message.slice(0, 80)}`), new Promise((resolve) => { setTimeout(() => resolve('no answer'), ms); })]);
for (const [name, edit] of Object.entries(edits)) {
  test(name, async ({ page }) => {
    test.setTimeout(150_000);
    if (name === 'less-motion') await page.emulateMedia({ reducedMotion: 'reduce' });
    if (edit) {
      await page.route((url) => /^\/(login\/patient|register)?$/.test(url.pathname), async (route) => {
        const answer = await route.fetch();
        await route.fulfill({ response: answer, body: edit(await answer.text()) });
      });
    }
    await page.addInitScript(() => globalThis.addEventListener('pagereveal', (event) => { globalThis.sawTransition = Boolean(event.viewTransition); }));
    const open = new Map();
    page.on('request', (request) => open.set(request, new URL(request.url()).pathname));
    for (const end of ['requestfinished', 'requestfailed']) page.on(end, (request) => open.delete(request));
    const stuck = []; let transitions = 0; let visit = 0;
    for (; visit < 70 && stuck.length < 5; visit += 1) {
      let step = 'home';
      try {
        await page.goto('/', { timeout: 5_000 });
        step = 'click';
        await page.getByRole('navigation').getByRole('link', { name: 'Patient sign in' }).click({ timeout: 5_000 });
        await page.waitForURL('**/login/patient', { timeout: 5_000 });
        if (await page.evaluate(() => globalThis.sawTransition)) transitions += 1;
        step = 'register';
        await page.goto('/register', { timeout: 5_000 });
      } catch {
        stuck.push({ visit, step, url: page.url().slice(-20), waitingFor: [...open.values()], state: await within(page.evaluate(() => `${globalThis.document.readyState} ${globalThis.location.pathname} seen:${globalThis.performance.getEntriesByType('resource').map((entry) => entry.name.split('/').pop().split('?')[0] + (entry.responseEnd ? '' : '(open)')).join(',')}`), 2_000) });
      }
    }
    const supports = await within(page.evaluate(() => globalThis.CSS.supports('-webkit-hyphens', 'none')), 2_000);
    throw new Error(`REPORT ${name} stuck ${stuck.length} of ${visit}, animated ${transitions}, hyphens ${supports} ${JSON.stringify(stuck)}`);
  });
}
