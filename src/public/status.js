/* eslint-env browser */
// Refreshes the numbers every ten seconds and shows the values under the pointer. Without
// JavaScript the page still shows everything as it was when it loaded.
(() => {
  const page = document.querySelector('[data-status]');
  if (!page) return;
  const live = page.querySelector('[data-live]');
  const headline = page.querySelector('[data-headline]');
  const offline = page.querySelector('[data-offline]');
  const EVERY_MS = 10_000;

  // Keeps the keyboard focus and the scrolled tables where they were.
  function rememberPlace() {
    const regions = [...live.querySelectorAll('.table-scroll')].map((region) => [region.getAttribute('aria-label'), region.scrollLeft, region.scrollTop]);
    const active = live.contains(document.activeElement) ? document.activeElement : null;
    const summaryOf = active?.closest('summary')?.parentElement.id;
    const label = active?.getAttribute('aria-label');
    const region = (name) => live.querySelector(`.table-scroll[aria-label="${name}"]`);
    return () => {
      regions.forEach(([name, left, top]) => region(name)?.scrollTo({ left, top, behavior: 'instant' }));
      const target = summaryOf ? document.getElementById(summaryOf)?.querySelector('summary') : label && region(label);
      target?.focus({ preventScroll: true });
    };
  }

  async function refresh() {
    // Do not pull a value away while somebody is reading it.
    if (document.hidden || live.querySelector('[data-tip]:not([hidden])')) return;
    try {
      const response = await fetch('/status/live', { headers: { accept: 'text/html' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const open = [...live.querySelectorAll('details[open]')].map((details) => details.id);
      const content = await response.text();
      const restore = rememberPlace();
      live.innerHTML = content;
      open.forEach((id) => { const details = document.getElementById(id); if (details) details.open = true; });
      restore();
      const next = live.querySelector('[data-headline-text]').dataset;
      // Changing the text makes a screen reader say it, so only do that when it is new.
      if (headline.textContent !== next.headlineText) headline.textContent = next.headlineText;
      headline.className = `status-headline tone-${next.headlineTone}`;
      offline.hidden = true;
    } catch {
      offline.hidden = false;
    }
  }

  function hideValues() {
    live.querySelectorAll('[data-cursor],[data-tip]').forEach((element) => { element.hidden = true; });
  }

  function showValues(event) {
    const plot = event.target.closest?.('.plot');
    if (!plot) return hideValues();
    const charts = plot.closest('.charts');
    const minutes = JSON.parse(charts.dataset.minutes);
    const box = plot.getBoundingClientRect();
    const index = Math.min(minutes.length - 1, Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * minutes.length)));
    const minute = minutes[index];
    // Both charts share the same hour, so both get the line.
    charts.querySelectorAll('[data-cursor]').forEach((cursor) => {
      cursor.style.left = `${((index + 0.5) / minutes.length) * 100}%`;
      cursor.hidden = false;
    });
    const tip = charts.querySelector('[data-tip]');
    tip.textContent = minute.visits
      ? `${minute.time}: ${minute.visits} ${minute.visits === 1 ? 'visit' : 'visits'}, ${minute.failed} failed, 95 of 100 within ${minute.speed}`
      : `${minute.time}: no visits`;
    tip.hidden = false;
    const area = charts.getBoundingClientRect();
    const left = event.clientX - area.left - tip.offsetWidth / 2;
    tip.style.left = `${Math.min(area.width - tip.offsetWidth, Math.max(0, left))}px`;
    tip.style.top = `${box.top - area.top - tip.offsetHeight - 6}px`;
    return undefined;
  }

  live.addEventListener('pointermove', showValues);
  live.addEventListener('pointerdown', showValues);
  live.addEventListener('pointerleave', hideValues);
  setInterval(refresh, EVERY_MS);
  document.addEventListener('visibilitychange', refresh);
})();
