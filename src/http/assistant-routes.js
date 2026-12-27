// The chat with the receptionist. Buttons work without the AI; only typed messages need it.
const { z } = require('zod');
const { AppError, ValidationError } = require('../errors');
const { sessionDigest } = require('../services/auth-service');

const messageSchema = z.object({ text: z.string().trim().min(1).max(500) });

function addAssistantRoutes(router, { receptionist, requireRole, requireCsrf }) {
  const patient = requireRole('patient');

  router.get('/assistant', patient, (req, res) => {
    if (receptionist.typingWorks()) receptionist.warmUp();
    res.render('assistant', { title: 'Receptionist', useAssistant: true });
  });
  // The popup is part of every page, so the AI is loaded only when somebody opens it.
  router.post('/api/assistant/open', patient, requireCsrf, (req, res) => {
    if (receptionist.typingWorks()) receptionist.warmUp();
    res.status(204).end();
  });
  router.post('/api/assistant/show', patient, requireCsrf, (req, res) => res.json(receptionist.show(req.session.user, req.body)));
  router.post('/api/assistant/confirm', patient, requireCsrf, (req, res) => res.json(receptionist.confirm(req.session.user, req.body)));
  router.post('/api/assistant/messages', patient, requireCsrf, async (req, res, next) => {
    try {
      const parsed = messageSchema.safeParse(req.body);
      if (!parsed.success) throw new ValidationError('Write a message of up to 500 characters');
      if (!receptionist.mayWrite(req.ip)) return res.json({ text: 'You wrote a lot in a short time. Please wait a while. The buttons below still work.', cards: [], away: true });
      return res.json(await receptionist.write(req.session.user, sessionDigest(req.session.id), parsed.data.text));
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 503) {
        const why = { assistant_daily_limit: 'The free AI has reached its limit for today.', assistant_busy: 'Many people are writing right now.' }[error.code] || 'I cannot read typed messages right now.';
        return res.json({ text: `${why} The buttons below still work.`, cards: [], away: true });
      }
      return next(error);
    }
  });
}

module.exports = { addAssistantRoutes };
