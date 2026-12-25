/* eslint-env browser */
// Plays one lab case step by step. The whole story is already in the page, so without JavaScript
// it simply reads from top to bottom.
(() => {
  const page = document.querySelector('[data-lab]');
  if (!page) return;

  const id = page.dataset.lab;
  const clinic = page.querySelector('[data-clinic]');
  const clinicState = page.querySelector('[data-clinic-state]');
  const events = [...page.querySelectorAll('.event')];
  const agents = [...page.querySelectorAll('[data-agent]')];
  const stage = (name) => page.querySelector(`[data-stage="${name}"]`);
  const button = (name) => page.querySelector(`button[data-action="${name}"]`);
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
  const oneColumn = window.matchMedia('(max-width: 900px)');
  let timer = null;

  const show = (element, visible = true) => { if (element) element.hidden = !visible; };

  // On a phone the clinic is above the story, so after a new check we scroll to the clinic first.
  function reveal(name, { clinicChanged = false } = {}) {
    show(stage(name));
    const title = stage(name)?.querySelector('h2');
    title?.focus({ preventScroll: true });
    const target = clinicChanged && oneColumn.matches ? page.querySelector('#clinic-title') : title;
    target?.scrollIntoView({ behavior: calm.matches ? 'auto' : 'smooth', block: 'start' });
  }

  // Runs a real check on the server and puts the result in the clinic.
  async function check(state, label) {
    clinicState.textContent = 'Checking now…';
    clinic.setAttribute('aria-busy', 'true');
    try {
      const response = await fetch(`/lab/${id}/check/${state}`, { headers: { Accept: 'text/html' } });
      if (!response.ok) throw new Error(String(response.status));
      clinic.innerHTML = await response.text();
      const ok = clinic.querySelector('.check').dataset.ok === 'true';
      page.dataset.clinic = ok ? 'ok' : 'broken';
      clinicState.textContent = `${label}: ${ok ? 'the rule is kept' : 'the rule is broken'}`;
      return true;
    } catch (error) {
      const busy = ['429', '503'].includes(error.message);
      clinicState.textContent = busy
        ? 'The lab is busy. Wait a few seconds and press the button again.'
        : 'The check did not run. Check your connection and press the button again.';
      return false;
    } finally {
      clinic.removeAttribute('aria-busy');
    }
  }

  function markAgent(who) {
    const now = agents.findIndex((agent) => agent.dataset.agent === who);
    if (now < 0) return; // plain code and the watcher are not on the team list
    agents.forEach((agent, index) => {
      agent.classList.toggle('is-done', index < now);
      if (index === now) agent.setAttribute('aria-current', 'step');
      else agent.removeAttribute('aria-current');
    });
  }

  function finish() {
    clearTimeout(timer);
    events.forEach((event) => show(event));
    markAgent('you');
    show(button('skip'), false);
    reveal('result');
    if (!button('approve')) show(stage('done'));
  }

  function play(index) {
    if (index === events.length) {
      timer = setTimeout(finish, 900);
      return;
    }
    const event = events[index];
    show(event);
    markAgent(event.dataset.who);
    const list = event.parentElement;
    list.scrollTo({ top: list.scrollHeight, behavior: calm.matches ? 'auto' : 'smooth' });
    // Longer sentences stay a little longer.
    timer = setTimeout(() => play(index + 1), Math.min(2600, 650 + event.textContent.trim().length * 7));
  }

  const actions = {
    async break() {
      if (!(await check('broken', 'Broken code'))) return;
      show(stage('start'), false);
      reveal('alert', { clinicChanged: true });
      show(button('repair'));
    },
    repair(pressed) {
      show(pressed, false);
      events.forEach((event) => show(event, false));
      show(button('skip'));
      reveal('work');
      play(0);
    },
    skip: finish,
    async approve(pressed) {
      if (!(await check('repaired', 'Repaired code'))) return;
      show(pressed, false);
      show(page.querySelector('[data-action="approve-note"]'), false);
      agents.at(-1)?.classList.add('is-done');
      agents.at(-1)?.removeAttribute('aria-current');
      page.querySelector('[data-done-title]').textContent = 'Repaired. Here is what we broke';
      reveal('done', { clinicChanged: true });
    },
    again() {
      start();
      reveal('start');
      window.scrollTo({ top: 0, behavior: calm.matches ? 'auto' : 'smooth' });
    },
  };

  function start() {
    clearTimeout(timer);
    ['alert', 'work', 'result', 'done'].forEach((name) => show(stage(name), false));
    show(stage('start'));
    show(button('break'));
    show(button('approve'));
    show(button('again'));
    show(page.querySelector('[data-action="approve-note"]'));
    check('healthy', 'Healthy code');
  }

  page.addEventListener('click', async (event) => {
    const pressed = event.target.closest('button[data-action]');
    if (!pressed || pressed.disabled) return;
    pressed.disabled = true;
    pressed.setAttribute('aria-busy', 'true');
    try {
      await actions[pressed.dataset.action](pressed);
    } finally {
      pressed.disabled = false;
      pressed.removeAttribute('aria-busy');
    }
  });

  start();
})();
