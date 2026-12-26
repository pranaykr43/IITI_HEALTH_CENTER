const express = require('express');
const rateLimit = require('express-rate-limit');
const { createLabService } = require('../services/lab-service');
const { TEAM } = require('../services/lab-presenter');
const { loadInvestigations } = require('../services/investigations');
const { NotFoundError } = require('../errors');

const STATUS = {
  requested: { slip: 'requested', label: 'Requested' },
  confirmed: { slip: 'confirmed', label: 'Scheduled' },
  completed: { slip: 'completed', label: 'Visit recorded' },
  cancelled: { slip: 'cancelled', label: 'Cancelled' },
};

function presentSlip(slip) {
  const base = { ...slip, ...STATUS[slip.status] };
  if (!slip.time) return base;
  const [date, time] = slip.time.split(' ');
  const day = new Date(`${date}T00:00:00Z`);
  const part = (options) => day.toLocaleDateString('en-GB', { timeZone: 'UTC', ...options });
  return { ...base, stub: { weekday: part({ weekday: 'short' }), day: part({ day: 'numeric' }), month: part({ month: 'short' }), time } };
}

function createLabRouter({ lab = createLabService(), checksPerMinute = 30 } = {}) {
  const router = express.Router();
  const limiter = rateLimit({ windowMs: 60_000, limit: checksPerMinute, standardHeaders: 'draft-7', legacyHeaders: false });

  const investigations = loadInvestigations();

  router.get('/lab', (req, res) => res.render('lab', { title: 'Repair lab', cases: lab.cases, runs: lab.runs, team: TEAM, investigations: investigations.items }));

  router.get('/lab/investigation/:id', (req, res) => {
    const item = investigations.items.find(({ id }) => id === req.params.id);
    if (!item) throw new NotFoundError('There is no such investigation');
    res.render('investigation', { title: item.title, item, others: investigations.items.filter((other) => other !== item), runs: investigations.runs, all: investigations.items });
  });

  router.get('/lab/:id', (req, res) => {
    const item = lab.getCase(req.params.id);
    const next = lab.cases[(lab.cases.indexOf(item) + 1) % lab.cases.length];
    res.render('lab-case', { title: item.title, item, next, team: TEAM });
  });

  // Returns a piece of the page. It only reads, so a plain GET is enough.
  router.get('/lab/:id/check/:state', limiter, async (req, res, next) => {
    try {
      const result = await lab.check(req.params.id, req.params.state);
      res.set('Cache-Control', 'no-store');
      res.render('partials/lab-check', { result: { ...result, slips: result.slips.map(presentSlip) } });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { createLabRouter };
