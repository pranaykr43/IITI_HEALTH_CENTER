/* eslint-env browser */
// Follows a practice outage live: draws one dot for each visit and shows the step that fits.
(() => {
  const page = document.querySelector('[data-outage]');
  if (!page) return;
  const find = (selector) => page.querySelector(selector);
  const canvas = find('[data-canvas]');
  const plot = find('[data-plot]');
  const tip = find('[data-tip]');
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
  const ROLES = { patient: 'Patient', doctor: 'Doctor', admin: 'Desk' };
  const SHOWN_MS = 60_000;
  const LIMIT_MS = 500;
  const REASONS = {
    site_busy: 'This website needed the server for its real visitors, so the practice clinic was closed.',
    left: 'The person on call closed the page.', stopped: 'You can open it again whenever you like.', finished: 'The outage was solved and the clinic closed by itself.',
    timeout: 'Nothing happened for a while, so the clinic closed by itself.', restart: 'This website was just updated. Please open the clinic again.',
    crashed: 'The clinic stopped by itself, which was not part of the plan. Please try again.',
  };

  let live = null;
  let run = null;
  let mine = page.dataset.mine === 'true';
  let top = 1000;
  let frame = null;

  const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
  const long = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : seconds(ms));
  const isSlow = (visit) => visit.ms > LIMIT_MS || !visit.ok;
  // The clinic's clock, moved on by the time since it last spoke.
  const clock = () => run.clock + (run.phase === 'over' ? 0 : Math.min(1500, performance.now() - run.heardAt));

  function setClock(value) {
    run.clock = value;
    run.heardAt = performance.now();
  }

  /* The chart */
  function draw() {
    if (!run) return;
    const { clientWidth: width, clientHeight: height } = canvas;
    const scale = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
    }
    const style = getComputedStyle(page);
    const colour = (name) => style.getPropertyValue(name).trim();
    const pen = canvas.getContext('2d');
    pen.setTransform(scale, 0, 0, scale, 0, 0);
    pen.clearRect(0, 0, width, height);
    const end = Math.max(clock(), SHOWN_MS);
    const x = (at) => width - 10 - ((end - at) / SHOWN_MS) * (width - 20);
    const floor = height - 8;
    const y = (ms) => floor - (Math.min(ms, top) / top) * (floor - 40);
    const shown = run.visits.filter((visit) => visit.from + visit.ms > end - SHOWN_MS);
    const wanted = Math.max(1000, ...shown.map((visit) => visit.ms)) * 1.1;
    top = calm.matches ? wanted : top + (wanted - top) * 0.12;

    pen.font = `12.5px ${style.fontFamily}`;
    pen.lineWidth = 1;
    pen.strokeStyle = colour('--line');
    pen.beginPath(); pen.moveTo(0, floor + 0.5); pen.lineTo(width, floor + 0.5); pen.stroke();
    pen.strokeStyle = colour('--line-strong');
    pen.setLineDash([5, 4]);
    pen.beginPath(); pen.moveTo(0, y(LIMIT_MS)); pen.lineTo(width, y(LIMIT_MS)); pen.stroke();
    pen.setLineDash([]);

    const labelEnds = [-Infinity, -Infinity]; // two rows, for marks that are close together
    for (const mark of run.marks) {
      const at = x(mark.at);
      if (at < 0) continue;
      pen.strokeStyle = colour(mark.alarm ? '--rejected' : '--ink-faint');
      pen.beginPath(); pen.moveTo(at, 32); pen.lineTo(at, floor); pen.stroke();
      const size = pen.measureText(mark.text).width;
      const left = Math.min(at, width - size);
      const row = labelEnds.findIndex((labelEnd) => left >= labelEnd + 8);
      if (row === -1) continue;
      pen.fillStyle = colour(mark.alarm ? '--rejected' : '--ink');
      pen.fillText(mark.text, left, row ? 27 : 12);
      labelEnds[row] = left + size;
    }
    const label = 'Half a second';
    pen.fillStyle = colour('--surface');
    pen.fillRect(0, y(LIMIT_MS) - 19, pen.measureText(label).width + 6, 17);
    pen.fillStyle = colour('--ink-soft');
    pen.fillText(label, 0, y(LIMIT_MS) - 6);
    run.dots = shown.map((visit) => ({ visit, x: x(visit.from + visit.ms), y: y(visit.ms) }));
    for (const dot of run.dots) {
      if (isSlow(dot.visit)) {
        pen.fillStyle = colour('--rejected');
        pen.fillRect(dot.x - 4.5, dot.y - 4.5, 9, 9);
      } else {
        pen.fillStyle = colour('--pen');
        pen.beginPath(); pen.arc(dot.x, dot.y, 4, 0, Math.PI * 2); pen.fill();
      }
    }
  }

  function animate() {
    draw();
    frame = live && !calm.matches ? requestAnimationFrame(animate) : null;
  }

  function showVisit(event) {
    const box = canvas.getBoundingClientRect();
    const [px, py] = [event.clientX - box.left, event.clientY - box.top];
    const distance = (dot) => Math.hypot(dot.x - px, dot.y - py);
    const near = run?.dots?.reduce((best, dot) => (!best || distance(dot) < distance(best) ? dot : best), null);
    tip.hidden = !near || distance(near) > 24;
    if (tip.hidden) return;
    tip.textContent = `${ROLES[near.visit.role]}: ${near.visit.ok ? long(near.visit.ms) : 'the page failed'}`;
    tip.style.left = `${Math.min(box.width - tip.offsetWidth, Math.max(0, near.x - tip.offsetWidth / 2))}px`;
    tip.style.top = `${Math.max(0, near.y - tip.offsetHeight - 12)}px`;
  }

  /* The words */
  function showQueue() {
    const people = run.inside.map((visitor) => ({ ...visitor, ms: Math.max(0, clock() - visitor.from) })).filter((visitor) => visitor.ms > 100);
    find('[data-queue]').replaceChildren(...people.map((visitor) => {
      const item = document.createElement('li');
      item.textContent = `${ROLES[visitor.role]} ${seconds(visitor.ms)}`;
      item.className = visitor.ms > LIMIT_MS ? 'is-long' : '';
      return item;
    }));
    find('[data-nobody]').hidden = people.length > 0;
  }

  function describeChart() {
    const slow = run.visits.filter(isSlow).length;
    canvas.setAttribute('aria-label', run.visits.length ? `${run.visits.length} visits so far, ${slow} of them too slow` : 'No visitors yet');
    find('[data-empty]').hidden = run.visits.length > 0;
  }

  function showCheck() {
    const check = find('[data-check]');
    page.dataset.alarm = String(Boolean(run.check?.alarm) && run.phase !== 'over');
    let text = 'Closed';
    if (run.phase === 'opening') text = 'Opening';
    else if (run.phase !== 'over' && run.phase !== 'closed') {
      if (run.check?.alarm) text = 'Alarm: pages are slow';
      else if (!run.check || run.check.state === 'unknown') text = 'Counting the first visitors';
      else text = run.check.state === 'bad' ? 'Checking a possible problem' : 'No problems';
    }
    // Screen readers say every change, so only change it when it is new.
    if (check.textContent !== text) check.textContent = text;
  }

  function addNote(note) {
    if (note.kind === 'release' || note.kind === 'alarm') {
      const version = /Version (\d\.\d) is live/.exec(note.text)?.[1];
      if (version || /^ALARM/.test(note.text)) run.marks.push({ at: note.at, text: version ? `Version ${version}` : 'Alarm', alarm: note.kind === 'alarm' });
    }
    const item = document.createElement('li');
    const time = document.createElement('time');
    const text = document.createElement('span');
    time.textContent = seconds(note.at);
    text.textContent = note.text;
    item.className = `is-${note.kind}`;
    item.append(time, text);
    find('[data-log]').prepend(item);
    find('[data-log-box]').hidden = false;
  }

  function showEvidence({ text, page: slowest, query }) {
    const put = (name, value) => { find(`[data-evidence="${name}"]`).textContent = value; };
    put('text', text);
    put('page', slowest ? `${slowest.route}. It spends ${Math.round(slowest.queryShare * 100)}% of its time in the database.` : 'Not known');
    put('sql', query?.sql ?? 'Not known');
    put('count', query ? `Ran ${query.count} times and took ${seconds(query.totalMs)} in total.` : '');
    put('plan', query?.plan ?? 'Not known');
    put('meaning', /^SCAN/.test(query?.plan ?? '') ? 'SCAN means it reads the whole table from start to end, every time.' : '');
  }

  function showResult(result) {
    const put = (name, value) => { find(`[data-result="${name}"]`).textContent = value; };
    put('alarmAfter', result.alarmAfterMs === null ? 'No alarm' : seconds(result.alarmAfterMs));
    put('actedAfter', seconds(result.actedAfterMs));
    put('slow', `${result.slow} of ${result.visits}`);
    put('longest', long(result.longestMs));
    put('lesson', result.repairedBy === 'repair'
      ? 'The cause is repaired and the desk keeps its new feature. One slow query had made everybody wait, because this database answers one question at a time.'
      : 'Undoing the release is the right first move when people are waiting. The missing index still has to be repaired before 2.1 can come back.');
  }

  function showPhase({ focus = false } = {}) {
    const phase = run.phase;
    page.dataset.phase = phase;
    // While a release is on its way, the last step stays and its buttons rest.
    page.querySelectorAll('[data-action]').forEach((button) => { button.disabled = phase === 'changing'; });
    page.querySelectorAll('[data-mine]').forEach((element) => { if (element !== page) element.hidden = !mine || phase === 'over'; });
    find('[data-again]').hidden = true;
    find('[data-spectator]').hidden = mine || ['closed', 'over'].includes(phase);
    const version = find('[data-version]');
    version.hidden = !run.version;
    version.textContent = `Version ${run.version}`;
    if (phase === 'changing') return;
    if (run.evidence) showEvidence(run.evidence);
    if (run.result) showResult(run.result);
    find('[data-done]').textContent = run.version === '2.2' ? 'The repair is in, and the desk keeps its new feature.' : 'Version 2.0 is back.';
    // The result stays on the page after the clinic has closed.
    const step = phase === 'over' && run.result ? 'recovered' : phase;
    if (step === 'recovered') find('[data-again]').hidden = phase !== 'over';
    find('[data-reason]').textContent = REASONS[run.reason] ?? '';
    let opened = null;
    page.querySelectorAll('[data-stage]').forEach((stage) => {
      const show = stage.dataset.stage === step;
      if (show && stage.hidden) opened = stage;
      stage.hidden = !show;
    });
    if (opened && focus) opened.querySelector('h2').focus({ preventScroll: true });
  }

  function problem(text) {
    find('[data-problem]').textContent = text || '';
    find('[data-problem]').hidden = !text;
  }

  /* The news */
  const NEWS = {
    state(state) {
      run = { ...state, marks: [] };
      setClock(state.clock ?? 0);
      find('[data-log]').replaceChildren();
      find('[data-log-box]').hidden = true;
      state.events.forEach(addNote);
      showPhase();
    },
    visits({ finished, inside, clock: at }) {
      setClock(at);
      run.visits.push(...finished);
      run.inside = inside;
      if (calm.matches) draw();
    },
    phase(change) {
      setClock(change.clock);
      Object.assign(run, change);
      if (change.phase === 'over') { run.inside = []; hangUp(); }
      showPhase({ focus: true });
    },
    note: addNote,
    check(check) { run.check = check; },
  };

  function hangUp() {
    live?.close();
    live = null;
  }

  function listen() {
    hangUp();
    live = new EventSource('/lab/outage/live');
    for (const [type, handle] of Object.entries(NEWS)) {
      live.addEventListener(type, (event) => {
        handle(JSON.parse(event.data));
        showCheck();
        showQueue();
        describeChart();
        if (!live) draw();
      });
    }
    live.addEventListener('open', () => problem(''));
    live.addEventListener('error', () => {
      if (live?.readyState === EventSource.CLOSED) { hangUp(); problem('The connection was lost. Reload the page to go on.'); }
      else problem('The connection was lost. Trying again.');
    });
    if (!frame) animate();
  }

  async function press(button) {
    const { action } = button.dataset;
    problem('');
    button.disabled = true;
    try {
      const response = await fetch(`/lab/outage/${action}`, { method: 'POST' });
      if (response.ok) {
        if (action === 'start') { mine = true; listen(); }
        return;
      }
      const { error, message } = await response.json().catch(() => ({}));
      problem(message ?? (response.status === 429 ? 'That was a lot of clicks in a short time. Please wait a minute.' : 'The server could not do that. Please try again.'));
      if (error === 'taken') { mine = false; listen(); }
    } catch {
      problem('That did not reach the server. Check your connection and try again.');
    } finally {
      button.disabled = run?.phase === 'changing';
    }
  }

  // The recorded answer of the AI team appears step by step, at a pace one can read.
  const STEP_MS = 1800;
  find('[data-ask]')?.addEventListener('click', ({ currentTarget: button }) => {
    const steps = [...page.querySelectorAll('[data-steps] li')];
    button.hidden = true;
    find('[data-answer]').hidden = false;
    find('[data-answer]').focus({ preventScroll: true });
    if (calm.matches) return;
    steps.forEach((step, index) => {
      step.hidden = index > 0;
      setTimeout(() => { step.hidden = false; }, index * STEP_MS);
    });
  });

  page.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (button) press(button);
  });
  plot.addEventListener('pointermove', showVisit);
  plot.addEventListener('pointerdown', showVisit);
  plot.addEventListener('pointerleave', () => { tip.hidden = true; });
  window.addEventListener('resize', draw);
  if (page.dataset.on === 'true') listen();
})();
