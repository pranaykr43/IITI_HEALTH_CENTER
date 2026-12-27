const crypto = require('node:crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const pino = require('pino');
const pinoHttp = require('pino-http');
const { openDatabase } = require('../db');
const { loadConfig } = require('../config');
const { createMonitor } = require('../monitoring/monitor');
const { createAlarmWebhook } = require('../monitoring/alarm-webhook');
const { createDemo } = require('../demo/demo');
const { describeTargets } = require('../services/status-presenter');
const { createAssistantProgram } = require('../assistant/program');
const { createServices } = require('./services');
const { setUpPages, addErrorPages } = require('./pages');
const { servePublicFiles } = require('./public-files');
const { createLabRouter } = require('./lab-routes');
const { createOutageService } = require('../services/outage-service');
const { createOutageRouter } = require('./outage-routes');
const { createStatusRouter } = require('./status-routes');
const { createRouter, safeEqual } = require('./routes');

function createApp(options = {}) {
  const config = loadConfig(options.config || {});
  const db = options.db || openDatabase(config.dbPath);
  const logger = options.logger || pino({ level: config.logLevel, redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers.x-csrf-token', 'req.headers.set-cookie', 'password', 'token', 'resetUrl'], censor: '[REDACTED]' } });
  const assistantProgram = options.assistantProgram ?? createAssistantProgram({ apiKey: config.geminiApiKey, models: config.assistantModels, dailyLimit: config.assistantDailyLimit, logger });
  const services = createServices({ db, config, logger, options: { ...options, assistantProgram } });
  const { auth, accounts, passwordResets, googleOAuth, appointments, housekeeping, mfa } = services;
  if (config.mfaEncryptionKeyIsDevelopmentDefault && config.nodeEnv === 'development') {
    logger.warn({ component: 'mfa' }, 'MFA_ENCRYPTION_KEY is not set; using the insecure development key');
  }
  const monitor = createMonitor({
    db,
    logger,
    readQueue: () => appointments.getOutboxMetrics(),
    notify: createAlarmWebhook({ url: config.alarmWebhookUrl, logger }),
    ...options.monitoring,
  });
  const metrics = { requests: 0, errors: 0, appointmentsCreated: 0, startedAt: new Date().toISOString() };
  const app = express();

  setUpPages(app, config);
  app.locals.metrics = metrics;

  app.use(monitor.middleware);
  app.use(helmet({
    strictTransportSecurity: config.nodeEnv === 'production' ? undefined : false,
    contentSecurityPolicy: {
      directives: {
        'upgrade-insecure-requests': config.nodeEnv === 'production' ? [] : null,
      },
    },
  }));
  app.use(express.json({ limit: '32kb' }));
  app.use(express.urlencoded({ extended: false, limit: '32kb' }));
  app.use(cookieParser());
  app.use(servePublicFiles({ keep: ['production', 'demo'].includes(config.nodeEnv) }));
  app.use(pinoHttp({
    logger,
    genReqId: (req) => req.get('x-request-id') || crypto.randomUUID(),
    serializers: {
      req(req) {
        const serialized = pino.stdSerializers.req(req);
        serialized.url = String(serialized.url || '').split('?')[0];
        return serialized;
      },
    },
  }));
  app.use((req, res, next) => {
    req.id = req.id || res.getHeader('x-request-id') || crypto.randomUUID();
    res.setHeader('x-request-id', req.id);
    metrics.requests += 1;
    res.on('finish', () => {
      if (res.statusCode >= 500) metrics.errors += 1;
    });
    next();
  });
  app.use(monitor.countAsPage);
  app.use(rateLimit({
    windowMs: 60_000,
    limit: options.rateLimitLimit ?? 120,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
  }));
  const demo = config.demoCopies ? createDemo({ config, logger, monitor, assistantProgram, ...options.demo }) : null;
  if (demo) app.use(demo.router);
  app.use((req, res, next) => {
    req.session = auth.getSession(req.cookies.health_session);
    next();
  });

  app.get('/healthz', (req, res) => res.status(200).json({ status: 'ok', service: 'health-centre' }));
  app.get('/readyz', (req, res) => {
    try {
      db.prepare('SELECT 1 AS ok').get();
      return res.status(200).json({ status: 'ready', database: 'ok' });
    } catch (error) {
      return res.status(503).json({ status: 'not_ready', database: 'unavailable', requestId: req.id });
    }
  });
  // Metrics reveal operational state. In production they are served only to a scraper
  // presenting METRICS_TOKEN; without a token configured the endpoint does not exist.
  app.get('/metrics', (req, res, next) => {
    if (config.metricsToken) {
      const presented = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
      if (!safeEqual(presented, config.metricsToken)) {
        res.set('WWW-Authenticate', 'Bearer realm="metrics"');
        return res.status(401).json({ error: 'authentication_required', message: 'Metrics token required', requestId: req.id });
      }
    } else if (config.nodeEnv === 'production') {
      return next();
    }
    const uptimeSeconds = Math.floor(process.uptime());
    const outbox = appointments.getOutboxMetrics();
    const heartbeatAgeSeconds = outbox.workerLastSeenAt
      ? Math.max(0, Math.floor((Date.now() - Date.parse(outbox.workerLastSeenAt)) / 1000))
      : -1;
    res.type('text/plain').send([
      '# HELP health_centre_http_requests_total Total HTTP requests observed.',
      '# TYPE health_centre_http_requests_total counter',
      `health_centre_http_requests_total ${metrics.requests}`,
      '# HELP health_centre_http_errors_total Total HTTP 5xx responses.',
      '# TYPE health_centre_http_errors_total counter',
      `health_centre_http_errors_total ${metrics.errors}`,
      '# HELP health_centre_appointments_created_total Appointments created, excluding idempotent replays.',
      '# TYPE health_centre_appointments_created_total counter',
      `health_centre_appointments_created_total ${metrics.appointmentsCreated}`,
      '# HELP health_centre_process_uptime_seconds Process uptime.',
      '# TYPE health_centre_process_uptime_seconds gauge',
      `health_centre_process_uptime_seconds ${uptimeSeconds}`,
      '# HELP health_centre_outbox_events Notification outbox events by status.',
      '# TYPE health_centre_outbox_events gauge',
      ...['pending', 'processing', 'failed', 'dead'].map((status) => `health_centre_outbox_events{status="${status}"} ${outbox[status]}`),
      '# HELP health_centre_outbox_oldest_pending_age_seconds Age of the oldest pending notification event.',
      '# TYPE health_centre_outbox_oldest_pending_age_seconds gauge',
      `health_centre_outbox_oldest_pending_age_seconds ${outbox.oldestPendingAgeSeconds}`,
      '# HELP health_centre_worker_heartbeat_age_seconds Seconds since the notification worker last polled; -1 if never seen.',
      '# TYPE health_centre_worker_heartbeat_age_seconds gauge',
      `health_centre_worker_heartbeat_age_seconds ${heartbeatAgeSeconds}`,
      ...monitor.prometheusLines(),
    ].join('\n') + '\n');
  });

  if (typeof options.e2eShutdown === 'function') {
    app.post('/__e2e/shutdown', (req, res) => {
      res.status(204).end();
      setImmediate(options.e2eShutdown);
    });
    if (typeof options.resetE2ERedriveFixture === 'function') {
      app.post('/__e2e/reset-redrive-fixture', (req, res) => {
        options.resetE2ERedriveFixture();
        return res.status(204).end();
      });
    }
    if (typeof options.getE2EPasswordResetLink === 'function') {
      app.get('/__e2e/password-reset-link', (req, res) => {
        const link = options.getE2EPasswordResetLink(String(req.query.email || '').trim().toLowerCase());
        if (!link) return res.status(404).json({ error: 'not_found' });
        return res.json({ link });
      });
    }
  }

  // A practice outage has to stop when the real site has trouble of its own.
  const siteIsWell = () => monitor.targetStates().every((target) => target.state !== 'bad' && !target.alarm);
  const outage = config.practiceOutage ? createOutageService({ logger, siteIsWell, ...options.outage }) : null;
  app.locals.outageEnabled = Boolean(outage);
  if (outage) app.use(createOutageRouter({ outage, config, ...options.outageRoutes }));
  if (config.labEnabled) app.use(createLabRouter(options.lab));
  if (config.statusPageEnabled) app.use(createStatusRouter({ monitor, clinicTimeZone: config.clinicTimeZone }));
  // The front page shows the live checks.
  if (config.statusPageEnabled) app.get('/', (req, res, next) => { res.locals.checks = describeTargets(monitor.targetStates()); next(); });
  app.use(createRouter({ ...services, metrics, config: services.routesConfig, options }));

  addErrorPages(app);

  return { app, db, inbox: services.inbox, timeRequests: services.timeRequests, auth, accounts, passwordResets, googleOAuth, appointments, housekeeping, mfa, config, metrics, monitor, logger, demo, outage, close: () => { monitor.stop(); demo?.close(); outage?.close(); assistantProgram.close(); db.close(); } };
}

module.exports = { createApp };
