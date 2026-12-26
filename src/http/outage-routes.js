// The page of the practice outage, its buttons, and the live stream of what happens.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { diffLines } = require('../services/lab-presenter');
const { loadInvestigations, shorten } = require('../services/investigations');

const COOKIE = 'health_outage';
const HEARTBEAT_MS = 15_000;
const STREAMS_EACH = 4; // for one address

function createOutageRouter({ outage, config, startLimit = 6 }) {
  const router = express.Router();
  const cookie = { httpOnly: true, sameSite: 'strict', secure: config.cookieSecure, path: '/lab/outage' };
  const streams = new Map();
  const { broken, repaired } = outage.releases;
  const investigation = loadInvestigations().items.find((item) => item.id === 'change-counts' && item.solved);
  const view = {
    changes: broken.changes.map(({ id, title, edits }) => ({ id, title, diff: diffLines(edits) })), repairDiff: diffLines(repaired.change), byTheAi: repaired.byTheAi,
    investigation: investigation && { steps: shorten(investigation), date: investigation.date, minutes: investigation.minutes },
  };

  const limiter = rateLimit({
    windowMs: 10 * 60_000, limit: startLimit, standardHeaders: 'draft-7', legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ message: 'You started many outages in a short time. Please wait ten minutes.' }),
  });
  // Another website must not be able to press these buttons for a visitor.
  const fromThisSite = (req, res, next) => (['cross-site', 'same-site'].includes(req.get('sec-fetch-site')) ? res.status(403).json({ message: 'Please use the buttons on this page.' }) : next());
  const answer = (work) => (req, res, next) => {
    try {
      work(req, res);
      return res.status(204).end();
    } catch (error) {
      return error.statusCode ? res.status(error.statusCode).json({ error: error.code, message: error.message }) : next(error);
    }
  };

  router.get('/lab/outage', (req, res) => res.set('Cache-Control', 'no-store').render('outage', {
    title: 'Practice outage', on: outage.isOn(), mine: outage.isMine(req.cookies[COOKIE]), ...view,
  }));

  router.post('/lab/outage/start', fromThisSite, limiter, answer((req, res) => res.cookie(COOKIE, outage.start(), cookie)));
  router.post('/lab/outage/:action(release|undo|repair|stop)', fromThisSite, answer((req) => outage.act(req.cookies[COOKIE], req.params.action)));

  // Server-sent events: one long answer that carries news while the outage goes on.
  router.get('/lab/outage/live', (req, res, next) => {
    if (!outage.isOn()) return res.status(204).end();
    const open = streams.get(req.ip) || 0;
    if (open >= STREAMS_EACH) return res.status(429).json({ message: 'You are already watching in other tabs.' });
    let leave;
    const send = (type, data) => {
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      if (type === 'phase' && data.phase === 'over') res.end();
    };
    try {
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      leave = outage.watch(req.cookies[COOKIE], send, () => res.end());
    } catch (error) {
      res.removeHeader('Content-Type');
      return next(error);
    }
    streams.set(req.ip, open + 1);
    const heartbeat = setInterval(() => res.write(': still here\n\n'), HEARTBEAT_MS);
    res.on('close', () => {
      clearInterval(heartbeat);
      leave();
      const left = streams.get(req.ip) - 1;
      if (left > 0) streams.set(req.ip, left); else streams.delete(req.ip);
    });
    return undefined;
  });

  return router;
}

module.exports = { createOutageRouter };
