// Lets anybody try the clinic without an account: one click starts a private copy, and the bar at
// the top switches between the three roles.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { DEMO_COOKIE } = require('./cookie');
const { createCopies, LIFETIME_MS } = require('./copies');
const { ROLES, describeDemo, landingPage } = require('./guide');
const { setFlashCookie } = require('../http/flash');

// Pages of the clinic itself. Everything else, such as the front page and the lab, stays the real site.
const IN_THE_COPY = /^\/(dashboard|appointments|notifications|assistant|admin|doctor|account|api(?!\/auth\/))(\/|$)/;
const TOKEN = /^[0-9a-f]{64}$/;

function createDemo({ config, logger, monitor, assistantProgram, now = Date.now, startLimit = 20 }) {
  const copies = createCopies({ config, logger, monitor, assistantProgram, now });
  const router = express.Router();
  const cookie = { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/' };

  const goHome = (res, text) => {
    if (text) setFlashCookie(res, 'error', text, config);
    return res.redirect(303, '/');
  };
  const limiter = rateLimit({
    windowMs: 10 * 60_000, limit: startLimit, standardHeaders: 'draft-7', legacyHeaders: false,
    handler: (req, res) => goHome(res, 'You started many demos in a short time. Please wait ten minutes.'),
  });
  // Another website must not be able to put a visitor into a demo.
  const fromThisSite = (req, res, next) => (['cross-site', 'same-site'].includes(req.get('sec-fetch-site')) ? goHome(res) : next());
  const openAs = (res, copy, role, chat = false) => {
    copy.role = role;
    return res.redirect(303, chat ? '/dashboard#chat' : landingPage(role, copy.visit()));
  };

  router.use((req, res, next) => {
    const token = TOKEN.test(req.cookies[DEMO_COOKIE]) ? req.cookies[DEMO_COOKIE] : null;
    req.demo = copies.find(token);
    if (req.demo) return next();
    if (req.cookies[DEMO_COOKIE]) {
      res.clearCookie(DEMO_COOKIE, cookie);
      if (IN_THE_COPY.test(req.path) && !req.cookies.health_session) return goHome(res, 'Your demo has ended and its copy was deleted. You can start a new one.');
    }
    return next();
  });

  router.get(['/demo', '/demo/*'], (req, res) => res.redirect('/#try'));
  router.post('/demo/start', fromThisSite, (req, res, next) => (req.demo ? next() : limiter(req, res, next)), (req, res, next) => {
    try {
      const role = Object.hasOwn(ROLES, String(req.body.role)) ? req.body.role : 'patient';
      const chat = role === 'patient' && Boolean(req.body.chat);
      if (req.demo) return openAs(res, req.demo, role, chat);
      const started = copies.start();
      if (!started) return goHome(res, 'Every demo copy is in use right now. Please try again in a few minutes.');
      res.cookie(DEMO_COOKIE, started.token, { ...cookie, maxAge: LIFETIME_MS });
      return openAs(res, started.copy, role, chat);
    } catch (error) { return next(error); }
  });
  router.post('/demo/role', fromThisSite, (req, res) => {
    if (!req.demo) return goHome(res);
    return openAs(res, req.demo, Object.hasOwn(ROLES, String(req.body.role)) ? req.body.role : 'patient');
  });
  router.post('/demo/leave', fromThisSite, (req, res) => {
    if (req.demo) copies.remove(req.cookies[DEMO_COOKIE]);
    res.clearCookie(DEMO_COOKIE, cookie);
    return res.redirect(303, '/');
  });

  router.use((req, res, next) => {
    res.locals.demoOffered = true;
    if (!req.demo) return next();
    res.locals.demo = describeDemo(req.demo, now());
    return IN_THE_COPY.test(req.path) ? req.demo.handle(req, res, next) : next();
  });

  return { router, copies, close: copies.close };
}

module.exports = { createDemo };
