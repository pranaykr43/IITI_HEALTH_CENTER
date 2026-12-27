const pino = require('pino');
const os = require('node:os');
const { openDatabase } = require('../db');
const { loadConfig } = require('../config');
const { createAppointmentService } = require('../services/appointment-service');
const { createConsoleNotificationAdapter } = require('../notifications/console-adapter');
const { createInboxService } = require('../services/inbox-service');
const { createEventBus } = require('../events/bus');
const { createNotificationWorker } = require('./notification-worker');

function positiveIntegerFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

function main() {
  const config = loadConfig();
  const maxAttempts = positiveIntegerFromEnv('NOTIFICATION_MAX_ATTEMPTS', 5);
  if (maxAttempts > 10) throw new Error('NOTIFICATION_MAX_ATTEMPTS must be between 1 and 10');
  const processOptions = {
    workerName: `notifications-${os.hostname()}-${process.pid}`.slice(0, 80),
    leaseMs: positiveIntegerFromEnv('NOTIFICATION_LEASE_MS', 30_000),
    maxAttempts,
    baseDelayMs: positiveIntegerFromEnv('NOTIFICATION_RETRY_BASE_MS', 1_000),
    maxDelayMs: positiveIntegerFromEnv('NOTIFICATION_RETRY_MAX_MS', 60_000),
  };
  if (processOptions.maxDelayMs < processOptions.baseDelayMs) {
    throw new Error('NOTIFICATION_RETRY_MAX_MS must be >= NOTIFICATION_RETRY_BASE_MS');
  }
  const dbPath = config.dbPath;
  const db = openDatabase(dbPath);
  const appointments = createAppointmentService(db);
  const logger = pino({ level: config.logLevel, redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers.x-csrf-token', 'password', 'token', 'resetUrl'], censor: '[REDACTED]' } });
  const log = createConsoleNotificationAdapter({
    write: (line) => logger.info({ component: 'notification-adapter' }, line),
  });
  const inbox = createInboxService(db);
  const bus = createEventBus({ ...config, logger });
  // Two jobs in one program: hand events from the outbox to the bus, and turn what arrives into messages.
  bus.start(async (event) => {
    inbox.record(event);
    await log.deliver(event);
  });
  const worker = createNotificationWorker({
    appointments,
    adapter: bus,
    ready: bus.ready,
    logger,
    pollIntervalMs: positiveIntegerFromEnv('NOTIFICATION_POLL_INTERVAL_MS', 1_000),
    processOptions,
  });

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'notification worker shutting down');
    try {
      await worker.stop();
      await bus.stop();
    } finally {
      db.close();
    }
  };

  process.once('SIGINT', () => { shutdown('SIGINT').catch((error) => { logger.error({ err: error }, 'worker shutdown failed'); process.exitCode = 1; }); });
  process.once('SIGTERM', () => { shutdown('SIGTERM').catch((error) => { logger.error({ err: error }, 'worker shutdown failed'); process.exitCode = 1; }); });
  logger.info({ database: dbPath, eventBus: bus.name }, 'notification worker started');
  worker.start().catch((error) => {
    logger.error({ err: error }, 'notification worker stopped unexpectedly');
    process.exitCode = 1;
    shutdown('worker-error').catch((shutdownError) => logger.error({ err: shutdownError }, 'worker shutdown failed'));
  });
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { main, positiveIntegerFromEnv };
