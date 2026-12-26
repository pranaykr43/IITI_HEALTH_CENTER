// The practice clinic: the real app on a database in memory, watched by the real monitor. It runs
// in its own thread, so when a slow query holds it up, the visitors outside keep arriving.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { parentPort, workerData } = require('node:worker_threads');
const express = require('express');
const pino = require('pino');

const {
  folder, checkEveryMs, windowMs, waiting, slowPageMs, maxHistory,
  history = null, // play it again with exactly this much history
  measure = { path: '/dashboard', ms: slowPageMs }, // the desk's page that should take this long
  misjudge = 1, // for the tests
} = workerData;
const from = (state, file) => require(path.join(folder, state, 'src', file));
const tell = (message) => parentPort.postMessage(message);

const { openDatabase } = from('healthy', 'db');
const { loadConfig } = from('healthy', 'config');
const { createMonitor } = from('healthy', 'monitoring/monitor');
const { seedDemoData } = from('healthy', 'seed');
const { addShowcaseData } = from('healthy', 'demo/showcase-data');

const config = {
  ...loadConfig({ nodeEnv: 'demo', dbPath: ':memory:', cookieSecure: false, demoCopies: 0, logLevel: 'info', demoPassword: crypto.randomBytes(24).toString('base64url') }),
  passwordCost: 4, // nobody signs in with a password here, so a quick hash is enough
};
const db = openDatabase(':memory:');

// Remembers the full text of each query, to ask the database later how it runs it.
const texts = new Map();
const prepare = db.prepare;
db.prepare = function remember(sql) {
  if (texts.size < 500) texts.set(sql.replace(/\s+/g, ' ').trim(), sql);
  return prepare.call(this, sql);
};
function explain(label) {
  const sql = texts.get(label);
  if (!sql) return null;
  const values = new Array((sql.match(/\?/g) || []).length).fill(null);
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map((row) => row.detail).join('. ');
}

// The app's own log. Only warnings, errors and alarms are passed on.
const logger = pino({ level: 'info', base: null }, {
  write(line) {
    const entry = JSON.parse(line);
    if (entry.component === 'alarm' || entry.level >= 40) {
      const query = entry.evidence?.queries?.[0];
      tell({ type: 'log', entry: { ...entry, plan: query ? explain(query.sql) : null } });
    }
  },
});

let app = null;
let live = null;
let services = null;
let original = null; // the release without a repair, to compare their pages
const monitor = createMonitor({
  db, logger, readQueue: () => services.appointments.getOutboxMetrics(), sliceMs: checkEveryMs, windowMs, memoryMb: () => 0,
});
const sessions = {};

// What a real start does: bring the database up to date, then serve the new code.
function build(state) {
  db.exec(fs.readFileSync(path.join(folder, state, 'src', 'db', 'schema.sql'), 'utf8'));
  const { setUpPages, addErrorPages } = from(state, 'http/pages');
  const { createRouter } = from(state, 'http/routes');
  const own = from(state, 'http/services').createServices({ db, config, logger });
  const next = express();
  setUpPages(next, config);
  next.use((req, res, done) => {
    const role = req.get('x-practice-role');
    req.session = Object.hasOwn(sessions, role) ? own.auth.getSession(sessions[role]) : null;
    done();
  });
  next.use(createRouter({ ...own, metrics: { appointmentsCreated: 0 }, config: own.routesConfig, options: { limits: false } }));
  addErrorPages(next);
  return { pages: next, own };
}

function release(state) {
  const { pages, own } = build(state);
  app = pages;
  services = own;
  live = state;
}

function fill() {
  const auth = services.auth;
  seedDemoData({ db, config });
  addShowcaseData({ db, config, auth });
  for (const role of ['patient', 'doctor', 'admin']) {
    sessions[role] = auth.createSession(db.prepare('SELECT id FROM users WHERE email = ?').get(`${role}@health.local`).id).id;
  }
  // A busy week: more requests wait for the desk than usual.
  const patients = db.prepare("SELECT id FROM users WHERE role = 'patient'").pluck().all();
  const reasons = db.prepare('SELECT DISTINCT symptoms FROM appointments').pluck().all();
  const already = db.prepare("SELECT COUNT(*) FROM appointments WHERE status = 'requested'").pluck().get();
  const request = db.prepare(`INSERT INTO appointments (id, patient_id, status, requested_at, patient_phone, patient_age, symptoms, days_with_symptoms)
    VALUES (?, ?, 'requested', ?, '9800000000', 20, ?, 2)`);
  for (let index = already; index < waiting; index += 1) {
    request.run(crypto.randomUUID(), patients[index % patients.length], new Date(Date.now() - index * 3_600_000).toISOString(), reasons[index % reasons.length]);
  }
}

// Years of history in the audit log. Computers differ a lot in speed, so it adds history until the
// page of the bad release would take about `slowPageMs` on this one.
let rows = 0;
function add(amount) {
  const line = db.prepare("INSERT INTO audit_log (actor_user_id, action, aggregate_type, aggregate_id, metadata_json, created_at) VALUES (1, 'appointment.completed', 'appointment', ?, '{}', ?)");
  db.transaction(() => {
    for (let index = 0; index < amount; index += 1) line.run(crypto.randomUUID(), new Date(Date.now() - (rows + index) * 600_000).toISOString());
  })();
  rows += amount;
}
// Returns whether the page was already slow enough.
function matchHistory(pageMs) {
  const wanted = Math.min(maxHistory, Math.round(rows * Math.min(4, measure.ms / Math.max(1, pageMs))));
  if (wanted < rows * 1.15) return true;
  add(wanted - rows);
  return false;
}
function addHistory() {
  const count = db.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE aggregate_id = ?');
  const ids = db.prepare("SELECT id FROM appointments WHERE status = 'requested' LIMIT 8").pluck().all();
  if (history !== null) return add(history);
  add(5_000);
  for (let round = 0; round < 6; round += 1) {
    // The quickest of a few tries, because a busy computer makes some of them look slow.
    const page = Math.min(...ids.map((id) => { const started = performance.now(); count.get(id); return performance.now() - started; })) * waiting * misjudge;
    if (matchHistory(page * (measure.ms / slowPageMs))) break;
  }
  return undefined;
}

release('healthy');
fill();
addHistory();

let deskPageMs = null;
setInterval(() => {
  if (deskPageMs !== null) matchHistory(deskPageMs);
  deskPageMs = null;
}, 100);

const site = express();
site.use(monitor.middleware);
site.use(monitor.countAsPage);
// The first measurement can be wrong on a busy computer. So while the bad release is live, the desk's
// real page is measured too. Without this the page could stay just below the alarm's limit.
site.use((req, res, next) => {
  if (req.get('x-practice-compare')) {
    original ??= build('original').pages;
    return original(req, res, next);
  }
  const started = performance.now();
  app(req, res, next);
  // Pages are made in one go, so the page is ready here. The history is added later, outside of this
  // visit, or the evidence would blame the visitor for it.
  if (history === null && live === 'broken' && req.get('x-practice-role') === 'admin' && req.originalUrl === measure.path && res.writableEnded) {
    deskPageMs = (performance.now() - started) * 1.15;
  }
  return undefined;
});
const server = http.createServer(site).listen(0, '127.0.0.1', () => {
  tell({ type: 'open', port: server.address().port, history: rows });
});

setInterval(async () => {
  const nothing = { deliver: async () => {} };
  while (await services.appointments.processOutboxOnce({ adapter: nothing, workerName: 'practice' }));
}, 5_000);
// The monitor's own timer would do, but the page wants to hear about every check.
setInterval(() => {
  monitor.check();
  tell({ type: 'size', history: rows });
  const speed = monitor.targetStates().find((target) => target.id === 'speed');
  tell({ type: 'check', state: speed.state, text: speed.text, alarm: speed.alarm });
}, checkEveryMs);

// Every index, trigger and column that a new clinic gets from this version.
function databaseParts(state) {
  const fresh = from(state, 'db').openDatabase(':memory:');
  try {
    const parts = fresh.prepare('SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL').all();
    return parts.flatMap(({ type, name, sql }) => (type === 'table'
      ? [`table ${name}`, ...fresh.pragma(`table_info("${name}")`).map((column) => `column ${name}.${column.name}`)]
      : [`${type} ${name}: ${sql.replace(/\s+/g, ' ')}`]));
  } finally { fresh.close(); }
}
// The clinic is already open, so it would not notice a repair that only breaks new ones, or one that
// takes something away. Returns what is wrong.
function checkDatabase() {
  const before = databaseParts('original');
  let after = [];
  try { after = databaseParts('broken'); } catch (error) { return `a new clinic with an empty database cannot open: ${error.message}`; }
  const lost = before.filter((part) => !after.includes(part));
  return lost.length ? `the repair removes or changes parts of the database that were there: ${lost.join(', ')}` : null;
}

parentPort.on('message', ({ state, checkDatabase: wanted }) => {
  if (wanted) return tell({ type: 'database', problem: checkDatabase() });
  try {
    release(state);
    tell({ type: 'released', state });
  } catch (error) {
    tell({ type: 'log', entry: { level: 50, msg: `the release failed: ${error.message}` } });
  }
  return undefined;
});
