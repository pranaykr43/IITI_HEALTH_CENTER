/* eslint-env browser */
// Opens and closes the small chat window. What happens inside it is in assistant.js.
(() => {
  const popup = document.querySelector('[data-chat-popup]');
  if (!popup) return;
  const panel = popup.querySelector('[data-chat-window]');
  const launcher = popup.querySelector('[data-chat-launcher]');
  const wide = window.matchMedia('(min-width: 641px)');
  const store = {
    get: () => { try { return sessionStorage.getItem('chat-open'); } catch { return null; } },
    set: (value) => { try { sessionStorage.setItem('chat-open', value); } catch { /* It just stays closed on the next page. */ } },
  };

  function open({ focus = true } = {}) {
    panel.hidden = false;
    popup.classList.add('is-open');
    launcher.setAttribute('aria-expanded', 'true');
    store.set('yes');
    panel.dispatchEvent(new CustomEvent('chat:open'));
    if (!focus) return;
    const input = panel.querySelector('[name="text"]:not(:disabled)');
    (wide.matches && input ? input : panel).focus(); // on a phone the keyboard would cover the chat
  }
  function close() {
    panel.hidden = true;
    popup.classList.remove('is-open');
    launcher.setAttribute('aria-expanded', 'false');
    store.set('no');
    launcher.focus();
  }

  launcher.hidden = false;
  launcher.addEventListener('click', () => (panel.hidden ? open() : close()));
  popup.querySelector('[data-chat-close]').addEventListener('click', close);
  panel.addEventListener('keydown', (event) => { if (event.key === 'Escape') close(); });
  document.addEventListener('click', (event) => {
    if (!panel.hasAttribute('data-assistant') || !event.target.closest('[data-chat-open]') || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    open();
  });

  if (window.location.hash === '#chat') {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    open();
  } else if (store.get() === 'yes' && wide.matches && panel.hasAttribute('data-assistant')) open({ focus: false });
})();
