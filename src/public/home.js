/* eslint-env browser */
// Small extras for the front page. Without this script the page shows the finished slip.
(() => {
  const calm = window.matchMedia('(prefers-reduced-motion:reduce)');

  // Tells the slip which part of the story is being read.
  function initJourney() {
    const journey = document.querySelector('[data-journey]');
    if (!journey || !('IntersectionObserver' in window)) return;
    const beats = [...journey.querySelectorAll('[data-beat]')];
    const show = (beat) => {
      journey.dataset.now = beat.dataset.beat;
      beats.forEach((other) => other.classList.toggle('is-now', other === beat));
    };
    show(beats[0]);
    const arrival = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      journey.classList.add('is-live');
      arrival.disconnect();
    }, { threshold: 0.6 });
    arrival.observe(journey.querySelector('.journey-slip'));
    // A thin line across the screen: the beat that touches it is the current one.
    const line = window.matchMedia('(max-width:800px)').matches ? '-62% 0px -37% 0px' : '-50% 0px -49% 0px';
    const observer = new IntersectionObserver((entries) => {
      entries.filter((entry) => entry.isIntersecting).forEach((entry) => show(entry.target));
    }, { rootMargin: line });
    beats.forEach((beat) => observer.observe(beat));
  }

  // The slip in the hero leans towards the mouse.
  function initTilt() {
    const stage = document.querySelector('[data-tilt]');
    if (!stage || calm.matches || !window.matchMedia('(hover:hover) and (pointer:fine)').matches) return;
    const hero = stage.closest('section');
    hero.addEventListener('pointermove', (event) => {
      const box = stage.getBoundingClientRect();
      const x = (event.clientX - box.left - box.width / 2) / window.innerWidth;
      const y = (event.clientY - box.top - box.height / 2) / window.innerHeight;
      stage.style.setProperty('--tilt-y', `${(x * 26).toFixed(2)}deg`);
      stage.style.setProperty('--tilt-x', `${(y * -22).toFixed(2)}deg`);
    });
    hero.addEventListener('pointerleave', () => { stage.style.removeProperty('--tilt-x'); stage.style.removeProperty('--tilt-y'); });
  }

  // The stub tears off while the demo opens.
  function initTickets() {
    const form = document.querySelector('.tickets');
    form?.addEventListener('submit', (event) => event.submitter?.classList.add('is-torn'));
    // Coming back with the browser's back button shows a whole ticket again.
    window.addEventListener('pageshow', () => form?.querySelectorAll('.is-torn').forEach((ticket) => ticket.classList.remove('is-torn')));
  }

  document.addEventListener('DOMContentLoaded', () => { initJourney(); initTilt(); initTickets(); });
})();
