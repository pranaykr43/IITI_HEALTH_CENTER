const path = require('node:path');
const { AppError } = require('../errors');
const { formatClinicDateTime, clinicDateParts } = require('../domain/clinic-time');
const { wantsJson } = require('./routes');
const { fileUrl } = require('./public-files');

// Where the chat button at the bottom right appears: "chat" for a patient, "start" on the front page
// for somebody who can try the demo, and nowhere else.
function chatMode(view) {
  if (view.useAssistant || view.useLab || view.useOutage || view.useInvestigation || view.useStatus) return null;
  const isPatient = view.currentUser?.role === 'patient' && Boolean(view.csrfToken) && Boolean(view.chatTyping);
  if (isPatient && (!view.demo || view.isDemoCopy)) return 'chat';
  return view.useHome && view.demoOffered ? 'start' : null;
}

function setUpPages(app, config) {
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxyHops);
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('view engine', 'ejs');
  // Express only does this for "production", but the public demo runs as "demo".
  app.set('view cache', ['production', 'demo'].includes(config.nodeEnv));
  app.locals.appName = 'Health Centre';
  app.locals.fileUrl = fileUrl;
  app.locals.chatMode = chatMode;
  app.locals.labEnabled = config.labEnabled;
  app.locals.statusPageEnabled = config.statusPageEnabled;
  app.locals.clinicTimeZone = config.clinicTimeZone;
  app.locals.slotMinutes = config.slotMinutes;
  app.locals.formatDateTime = (value) => formatClinicDateTime(value, config.clinicTimeZone);
  app.locals.clinicDateParts = (value) => clinicDateParts(value, config.clinicTimeZone);
  app.locals.clinicZoneLabel = config.clinicTimeZone === 'Asia/Kolkata' ? 'IST' : config.clinicTimeZone;
}

function addErrorPages(app) {
  app.use((req, res) => {
    const error = new AppError('Route not found', 404, 'not_found');
    if (wantsJson(req)) return res.status(404).json({ error: error.code, message: error.message, requestId: req.id });
    return res.status(404).render('error', { title: 'Not found', error });
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const isAppError = err instanceof AppError;
    const statusCode = isAppError ? err.statusCode : 500;
    const payload = {
      error: isAppError ? err.code : 'internal_error',
      message: isAppError ? err.message : 'Unexpected server error',
      details: isAppError ? err.details : undefined,
      requestId: req.id,
    };
    req.log?.error({ err, requestId: req.id, statusCode }, 'request failed');
    if (wantsJson(req)) return res.status(statusCode).json(payload);
    return res.status(statusCode).render('error', { title: 'Request failed', error: payload });
  });
}

module.exports = { setUpPages, addErrorPages };
