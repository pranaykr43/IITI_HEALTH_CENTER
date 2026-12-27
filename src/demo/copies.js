// Private copies of the clinic for visitors who want to try it. Each one is a small database in
// memory with invented patients, so nobody sees or spoils what somebody else is doing.
const crypto = require('node:crypto');
const express = require('express');
const { openDatabase } = require('../db');
const { seedDemoData } = require('../seed');
const { AppError } = require('../errors');
const { addShowcaseData } = require('./showcase-data');
const { createServices } = require('../http/services');
const { setUpPages, addErrorPages } = require('../http/pages');
const { createRouter } = require('../http/routes');

const LIFETIME_MS = 60 * 60_000;
// When every copy is taken, one that nobody has used for this long makes room.
const IDLE_MS = 10 * 60_000;
const SWEEP_MS = 60_000;
// Stops one visitor from filling the server's memory. A new copy uses about a tenth of it.
const MAX_BYTES = 3 * 1024 * 1024;
const NAMES = { admin: ['admin@health.local', 'Nisha Verma'], doctor: ['doctor@health.local', 'Dr. Neel Shah'], patient: ['patient@health.local', 'Riya Kapoor'] };

function createCopy({ config: siteConfig, logger, monitor, assistantProgram, now }) {
  const config = {
    ...siteConfig,
    nodeEnv: 'demo', dbPath: ':memory:',
    // Nobody signs in to a copy with a password, so it is random and its hash can be a quick one.
    // Fourteen accounts with the usual slow hash would hold up the whole site for seconds.
    demoPassword: crypto.randomBytes(24).toString('base64url'), passwordCost: 4,
    eventBus: 'direct', staffMfaRequired: false, demoProtectedEmails: Object.values(NAMES).map(([email]) => email),
    googleClientId: null, googleClientSecret: null, resendApiKey: null, emailFrom: null, emailEnabled: false,
  };
  const db = openDatabase(':memory:');
  let services;
  const userIds = {};
  try {
    db.pragma(`max_page_count = ${Math.floor(MAX_BYTES / db.pragma('page_size', { simple: true }))}`);
    services = createServices({ db, config, logger, options: { assistantProgram } });
    seedDemoData({ db, config });
    addShowcaseData({ db, config, auth: services.auth });
    for (const [role, [email, name]] of Object.entries(NAMES)) {
      db.prepare('UPDATE users SET name = ? WHERE email = ?').run(name, email);
      userIds[role] = db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
    }
  } catch (error) {
    db.close();
    throw error;
  }
  monitor?.timeDatabase(db);

  const startedAt = now();
  const startedAtIso = new Date(startedAt).toISOString();
  const sessions = new Map();
  const copy = { db, config, services, startedAt, lastUsedAt: startedAt, endsAt: startedAt + LIFETIME_MS, role: 'patient' };

  // The visit that the visitor is following: the last one they asked for that was not cancelled.
  copy.visit = () => {
    const row = db.prepare(`SELECT id, status, doctor_id FROM appointments
      WHERE patient_id = ? AND requested_at >= ? AND status NOT IN ('cancelled', 'rejected') ORDER BY requested_at DESC LIMIT 1`).get(userIds.patient, startedAtIso);
    return row ? { id: row.id, status: row.status, doctorId: row.doctor_id } : null;
  };

  // The doctor is whoever has the visit, so the visitor can always finish it.
  function userIdFor(role) {
    const visit = role === 'doctor' ? copy.visit() : null;
    const doctor = visit?.doctorId ? db.prepare("SELECT users.id FROM doctors JOIN users ON users.id = doctors.user_id WHERE doctors.id = ? AND users.account_status = 'active'").get(visit.doctorId) : null;
    return doctor?.id ?? userIds[role];
  }

  copy.session = () => {
    const userId = userIdFor(copy.role);
    const known = services.auth.getSession(sessions.get(userId));
    if (known) return known;
    const { id } = services.auth.createSession(userId);
    sessions.set(userId, id);
    return services.auth.getSession(id);
  };

  // Does the work of the separate worker program, so messages in the copy go out too.
  async function sendMessages() {
    const straightToTheBell = { deliver: async (event) => { services.inbox.record(event); } };
    for (let sent = 0; sent < 20; sent += 1) if (!await services.appointments.processOutboxOnce({ adapter: straightToTheBell, workerName: 'demo' })) return;
  }

  const app = express();
  setUpPages(app, config);
  app.locals.isDemoCopy = true;
  app.use(async (req, res, next) => {
    try {
      await sendMessages();
      req.session = copy.session();
      return next();
    } catch (error) { return next(error); }
  });
  app.use(createRouter({ ...services, metrics: { appointmentsCreated: 0 }, config: services.routesConfig, options: { limits: false } }));
  app.use((error, req, res, next) => next(error.code === 'SQLITE_FULL'
    ? new AppError('This demo copy is full. Leave the demo and start a new one.', 409, 'demo_full') : error));
  addErrorPages(app);
  copy.handle = app;
  copy.close = () => db.close();
  return copy;
}

function createCopies({ config, logger, monitor, assistantProgram, max = config.demoCopies, now = Date.now }) {
  const copies = new Map(); // token -> copy

  function remove(token) {
    copies.get(token)?.close();
    copies.delete(token);
  }

  function sweep() {
    for (const [token, copy] of copies) if (copy.endsAt <= now()) remove(token);
  }

  function find(token) {
    const copy = copies.get(String(token || ''));
    if (!copy) return null;
    if (copy.endsAt <= now()) { remove(token); return null; }
    copy.lastUsedAt = now();
    return copy;
  }

  // Returns null when every copy is in use.
  function start() {
    sweep();
    if (copies.size >= max) {
      const [token, idlest] = [...copies].sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)[0];
      if (now() - idlest.lastUsedAt < IDLE_MS) return null;
      remove(token);
    }
    const copy = createCopy({ config, logger, monitor, assistantProgram, now });
    const token = crypto.randomBytes(32).toString('hex');
    copies.set(token, copy);
    return { token, copy };
  }

  const timer = setInterval(sweep, SWEEP_MS);
  timer.unref();
  return {
    start, find, remove, sweep,
    count: () => copies.size,
    close: () => { clearInterval(timer); for (const token of [...copies.keys()]) remove(token); },
  };
}

module.exports = { createCopies, LIFETIME_MS, IDLE_MS };
