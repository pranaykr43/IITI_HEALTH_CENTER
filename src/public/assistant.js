/* eslint-env browser */
// The receptionist chat. The server decides what is possible; this file only draws its cards.
(() => {
  const root = document.querySelector('[data-assistant]');
  if (!root) return;
  const log = root.querySelector('[data-log]');
  const form = root.querySelector('[data-chat-form]');
  const input = form.elements.text;
  let busy = false;

  // make('button', { class: 'x', onclick: f }, 'text', child)
  function make(tag, attributes = {}, ...children) {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) {
      if (value === undefined || value === false) continue;
      if (name.startsWith('on')) element.addEventListener(name.slice(2), value);
      else element.setAttribute(name, value === true ? '' : value);
    }
    element.append(...children.filter((child) => child !== null && child !== undefined));
    return element;
  }
  const button = (text, onclick, kind = 'secondary') => make('button', { type: 'button', class: `button ${kind}`, onclick }, text);
  const actions = (...buttons) => make('div', { class: 'card-actions' }, ...buttons);
  const facts = (...rows) => make('dl', { class: 'card-facts' }, ...rows.map(([name, value]) => make('div', {}, make('dt', {}, name), make('dd', {}, value))));

  function addTurn(from, text, ...extra) {
    const turn = make('div', { class: `chat-turn from-${from}`, tabindex: '-1' }, text ? make('p', { class: 'chat-text' }, text) : null, ...extra);
    log.append(turn);
    log.scrollTop = turn.offsetTop - log.offsetTop - 12;
    return turn;
  }

  // The conversation follows the patient from page to page in this tab. Booking cards are left out,
  // because they hold a phone number. The key tells one signed-in patient from the next.
  const KEY = 'chat-turns';
  const owner = root.dataset.csrf.slice(0, 16);
  let turns = [];
  function remember(turn) {
    turns = [...turns, turn].slice(-30);
    try { sessionStorage.setItem(KEY, JSON.stringify({ owner, turns })); } catch { /* Then it is only on this page. */ }
  }
  function restore() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(KEY));
      if (saved?.owner === owner) turns = saved.turns;
      else sessionStorage.removeItem(KEY);
      turns.forEach((turn, index) => showAnswer(turn, index === turns.length - 1));
    } catch { turns = []; }
  }
  function showAnswer({ from, text, cards: shown = [], urgent }, withCards = true) {
    const turn = addTurn(from, text, ...(withCards ? shown : []).flatMap((card) => cards[card.type](card)));
    if (urgent) turn.classList.add('is-urgent');
    return turn;
  }

  // Only the newest cards can be used, so an old button never does something unexpected.
  function retireCards() {
    log.querySelectorAll('.card:not([inert])').forEach((card) => { card.inert = true; });
  }

  const cards = {
    visits: ({ visits }) => (visits.length
      ? visits.map((visit) => make('article', { class: `card visit-card is-${visit.status}`, 'aria-label': `Visit ${visit.ref}` },
        make('h2', {}, visit.title), make('p', { class: 'card-when' }, visit.when), make('p', { class: 'card-note' }, visit.note),
        actions(
          visit.canMove ? button('Move', () => show({ show: 'times', visit: visit.id }, `Move my visit with ${visit.title}`)) : null,
          button('Cancel visit', () => show({ show: 'cancel', visit: visit.id }, `Cancel my visit with ${visit.title}`), 'quiet danger-text'),
        )))
      : [make('div', { class: 'card' }, actions(button('Book a visit', () => show({ show: 'times' }, 'Book a visit'), 'primary')))]),

    times(card) {
      const days = make('div', { class: 'slot-days', role: 'group', 'aria-label': 'Days' });
      const grid = make('div', { class: 'slot-grid', role: 'group', 'aria-label': 'Times' });
      const press = (holder, pressed) => [...holder.children].forEach((child) => child.setAttribute('aria-pressed', String(child === pressed)));
      const choose = (day, time) => show(
        card.visit ? { show: 'move', visit: card.visit.id, time: `${day.date}T${time}` } : { show: 'book', doctorId: card.doctorId, time: `${day.date}T${time}`, reason: card.reason, days: card.sickDays ?? undefined },
        `${day.label}, ${time}`,
      );
      const open = (day, chip) => {
        press(days, chip);
        grid.replaceChildren(...day.times.map((time) => make('button', { type: 'button', class: 'slot', 'aria-label': `${day.label}, ${time}`, onclick: () => choose(day, time) }, time)));
      };
      const chips = card.days.map((day) => {
        const chip = make('button', { type: 'button', class: 'slot-day' }, make('span', {}, day.label), make('small', {}, `${day.times.length} open`));
        chip.addEventListener('click', () => open(day, chip));
        return chip;
      });
      days.append(...chips);
      const start = Math.max(0, card.days.findIndex((day) => day.date === card.date));
      open(card.days[start], chips[start]);
      const select = make('select', { id: `doctor-${Date.now()}`, onchange: (event) => show({ show: 'times', doctorId: event.target.value, part: card.part ?? undefined, reason: card.reason, days: card.sickDays ?? undefined }, event.target.selectedOptions[0].textContent) },
        ...card.doctors.map((doctor) => make('option', { value: doctor.id, selected: doctor.id === card.doctorId }, doctor.specialization ? `${doctor.name}, ${doctor.specialization}` : doctor.name)));
      const everything = card.part ? button('Show the whole day', () => show({ show: 'times', doctorId: card.doctorId, date: card.date, visit: card.visit?.id, reason: card.reason, days: card.sickDays ?? undefined }, 'Show the whole day'), 'quiet') : null;
      return [make('article', { class: 'card', 'aria-label': `Free times with ${card.doctorName}` },
        card.doctors.length ? make('div', { class: 'field' }, make('label', { for: select.id }, 'Doctor'), select) : make('h2', {}, card.doctorName),
        days, grid, everything && actions(everything))];
    },

    book(card) {
      const id = `book-${Date.now()}`;
      const field = (name, label, attributes, wide) => make('div', { class: wide ? 'field field-full' : 'field' }, make('label', { for: `${id}-${name}` }, label),
        make('input', { id: `${id}-${name}`, name, required: true, value: String(card[name] ?? ''), ...attributes }));
      const details = make('form', { class: 'form-stack', onsubmit: (event) => {
        event.preventDefault();
        confirm({ action: 'book', doctorId: card.doctorId, time: card.time, key: card.key, ...Object.fromEntries(new FormData(details)) }, event.submitter);
      } },
      make('div', { class: 'form-grid' },
        field('symptoms', 'Why do you come?', { maxlength: 2000, minlength: 3 }, true),
        field('daysWithSymptoms', 'For how many days?', { type: 'number', min: 0, max: 3650 }),
        field('age', 'Age', { type: 'number', min: 0, max: 130 }),
        field('phone', 'Phone number', { type: 'tel', maxlength: 24, autocomplete: 'tel' }, true)),
      actions(make('button', { type: 'submit', class: 'button primary' }, 'Confirm'),
        button('Another time', () => show({ show: 'times', doctorId: card.doctorId, date: card.time.slice(0, 10), reason: details.elements.symptoms.value, days: details.elements.daysWithSymptoms.value || undefined }, 'Another time'))));
      return [make('article', { class: 'card', 'aria-label': 'New visit' }, facts(['Doctor', card.doctorName], ['Time', card.when]), details)];
    },

    move: (card) => [make('article', { class: 'card', 'aria-label': 'Move a visit' },
      facts(['Doctor', card.visit.title], ['Now', card.visit.when], ['New time', card.when]),
      actions(button('Confirm', (event) => confirm({ action: 'move', visit: card.visit.id, time: card.time }, event.target), 'primary'),
        button('Another time', () => show({ show: 'times', visit: card.visit.id, date: card.time.slice(0, 10) }, 'Another time'))))],

    cancel: (card) => [make('article', { class: 'card', 'aria-label': 'Cancel a visit' },
      facts(['Doctor', card.visit.title], ['Time', card.visit.when]),
      actions(button('Yes, cancel it', (event) => confirm({ action: 'cancel', visit: card.visit.id }, event.target), 'danger'),
        button('Keep it', () => show({ show: 'visits' }, 'Keep it'))))],
  };

  async function post(path, body) {
    const response = await fetch(`/api/assistant/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': root.dataset.csrf }, body: JSON.stringify(body),
    });
    const answer = response.status === 204 ? {} : await response.json().catch(() => ({}));
    if (response.status === 401 || response.status === 403) throw new Error('You are signed out. Please open the page again.');
    if (response.status === 404 && answer.error === 'not_found' && !answer.message) throw new Error('Please open the page again.');
    if (!response.ok) throw new Error(response.status < 500 && answer.message ? `${answer.message}.` : 'Something went wrong. Please try again.');
    return answer;
  }

  // After a change, the page behind the chat shows it too: the list of visits, and in a demo the
  // bar that says whose turn it is.
  async function refreshPage() {
    const parts = [document.querySelector('.demo-bar') && '.demo-bar', window.location.pathname === '/dashboard' && '#main'].filter(Boolean);
    if (!parts.length) return;
    const response = await fetch(window.location.pathname, { headers: { accept: 'text/html' } });
    if (!response.ok || response.redirected) return;
    const fresh = new DOMParser().parseFromString(await response.text(), 'text/html');
    parts.forEach((part) => { const next = fresh.querySelector(part); if (next) document.querySelector(part).replaceWith(next); });
  }

  // Runs one question at a time. A failed question leaves the cards usable.
  async function run(path, body, { said, keep } = {}) {
    if (busy) return;
    busy = true;
    root.setAttribute('aria-busy', 'true');
    if (said) { addTurn('patient', said); remember({ from: 'patient', text: said }); }
    const wait = addTurn('desk', '', make('span', { class: 'chat-wait' }, make('span', { class: 'sr-only' }, 'One moment'), make('i'), make('i'), make('i')));
    const patience = setTimeout(() => wait.append(make('p', { class: 'chat-note' }, 'The AI is waking up. This can take half a minute.')), 6000);
    try {
      const answer = await post(path, body);
      retireCards();
      wait.remove();
      const turn = showAnswer({ from: 'desk', ...answer });
      remember({ from: 'desk', text: answer.text, urgent: answer.urgent, cards: answer.cards.filter((card) => ['visits', 'times'].includes(card.type)) });
      if (path === 'confirm') refreshPage().catch(() => {}); // the visit is saved either way
      if (document.activeElement !== input) turn.focus({ preventScroll: true });
    } catch (error) {
      wait.remove();
      addTurn('desk', error.message).classList.add('is-problem');
      if (keep) keep.disabled = false;
    } finally {
      clearTimeout(patience);
      busy = false;
      root.removeAttribute('aria-busy');
    }
  }
  const show = (body, said) => run('show', body, { said });
  function confirm(body, pressed) {
    if (busy) return;
    if (pressed) pressed.disabled = true;
    run('confirm', body, { keep: pressed });
  }

  root.querySelectorAll('[data-show]').forEach((chip) => chip.addEventListener('click', () => show({ show: chip.dataset.show }, chip.textContent)));
  root.querySelectorAll('[data-say]').forEach((chip) => chip.addEventListener('click', () => run('messages', { text: chip.dataset.say }, { said: chip.dataset.say })));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || busy) return;
    input.value = '';
    run('messages', { text }, { said: text });
  });

  // Whoever uses this tab next does not see the conversation.
  document.addEventListener('submit', (event) => {
    if (/\/(auth\/logout|demo\/leave)$/.test(event.target.action)) sessionStorage.removeItem(KEY);
  });

  if (!root.hasAttribute('data-chat-window')) restore();
  else root.addEventListener('chat:open', () => { restore(); post('open', {}).catch(() => {}); }, { once: true });
})();
