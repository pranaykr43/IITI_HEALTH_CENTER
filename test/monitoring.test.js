const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const request = require('supertest');
const { createApp } = require('../src/http/app');
const { loadConfig } = require('../src/config');
const { seedDemoData } = require('../src/seed');
const { createMeasurements, createTimings, addTiming, percentile } = require('../src/monitoring/measurements');
const { TARGETS, BAD_CHECKS_TO_RAISE, GOOD_CHECKS_TO_END, createAlarm, limitFor } = require('../src/monitoring/targets');
const { createAlarmWebhook } = require('../src/monitoring/alarm-webhook');
const { duration, roundUp, howLong } = require('../src/services/status-presenter');

const MINUTE = 60_000;
const cleanups = [];
test.afterEach(() => { while (cleanups.length) cleanups.pop()(); });

// An app with a clock we can move and a log we can read.
function createSystem({ config = {}, monitoring = {}, dbPath = ':memory:' } = {}) {
  const clock = { ms: Date.parse('2030-01-01T10:00:00Z') };
  const logs = [];
  const write = (level) => (data, message) => logs.push({ level, message, ...data });
  const logger = { level: 'info', levels: { values: { info: 30 } }, info: write('info'), warn: write('warn'), error: write('error'), debug() {}, trace() {}, fatal: write('fatal'), child() { return logger; } };
  const sent = [];
  const system = createApp({
    config: { dbPath, nodeEnv: 'test', ...config }, logger, rateLimitLimit: 1000,
    monitoring: { now: () => clock.ms, memoryMb: () => 100, readQueue: () => ({ pending: 0, oldestPendingAgeSeconds: 0, workerLastSeenAt: new Date(clock.ms).toISOString() }), notify: async (alarm) => { sent.push(alarm); }, ...monitoring },
  });
  cleanups.push(() => system.db.open && system.close());
  const check = (times = 1) => { for (let i = 0; i < times; i += 1) { clock.ms += 10_000; system.monitor.check(); } };
  return { ...system, clock, logs, sent, check, target: (id) => system.monitor.report().targets.find((target) => target.id === id) };
}

const visit = (system, times, address = '/login') => Promise.all(Array.from({ length: times }, () => request(system.app).get(address)));
// "close" comes just after the visitor has the answer.
const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });
async function until(find) {
  for (let i = 0; i < 100; i += 1) {
    const found = find();
    if (found) return found;
    await settle();
  }
  return assert.fail('it did not happen in time');
}

// Makes the real doctor list query slow, as a missing index would. The temporary view hides the real table.
async function slowDoctorList(system, ms) {
  seedDemoData({ db: system.db, config: system.config });
  const agent = request.agent(system.app);
  assert.equal((await agent.post('/api/auth/login').send({ email: 'patient@health.local', password: system.config.demoPassword })).status, 200);
  system.db.function('dawdle', () => { const end = Date.now() + ms; while (Date.now() < end); return 1; });
  system.db.exec('CREATE TEMP VIEW doctors AS SELECT * FROM main.doctors WHERE dawdle() = 1');
  return agent;
}

test('percentiles are close to the real value and never above the slowest', () => {
  const timings = createTimings();
  assert.equal(percentile(timings, 0.95), null);
  for (let ms = 1; ms <= 100; ms += 1) addTiming(timings, ms);
  assert.ok(Math.abs(percentile(timings, 0.5) - 50) <= 2);
  assert.ok(Math.abs(percentile(timings, 0.95) - 95) <= 3);
  addTiming(timings, 60_000);
  assert.equal(percentile(timings, 1), 60_000);
});

test('old measurements leave the window and then the hour', () => {
  let ms = 1_900_000_000_000;
  const measurements = createMeasurements({ now: () => ms });
  measurements.addRequest({ route: 'GET /', ms: 20, judged: true, usual: true, slow: false, failed: false });
  assert.equal(measurements.last(2 * MINUTE).requests, 1);
  ms += 3 * MINUTE;
  assert.equal(measurements.last(2 * MINUTE).requests, 0);
  const minutes = measurements.byMinute();
  assert.equal(minutes.length, 60);
  assert.equal(minutes[56].requests, 1);
  assert.equal(minutes[59].p95Ms, null);
  ms += 61 * MINUTE;
  measurements.setGauges({ memoryMb: 1, stallMs: 0 });
  assert.equal(measurements.last(24 * 60 * MINUTE).requests, 0);
});

test('targets judge fairly at their edges', () => {
  const judge = (id, facts) => TARGETS.find((target) => target.id === id).judge(facts).state;
  const speed = (slow, judged) => judge('speed', { requests: { slow, judged } });
  assert.equal(speed(9, 9), 'unknown'); // too few visits
  assert.equal(speed(2, 10), 'ok'); // two unlucky visitors are not an outage
  assert.equal(speed(5, 100), 'ok');
  assert.equal(speed(6, 100), 'bad');
  const errors = (failed, judged) => judge('errors', { requests: { failed, judged } });
  assert.equal(errors(3, 300), 'ok');
  assert.equal(errors(4, 300), 'bad');
  const queue = (oldestSeconds, workerSilentSeconds) => judge('messages', { queue: { waiting: 1, oldestSeconds, workerSilentSeconds } });
  assert.equal(queue(120, 60), 'ok');
  assert.equal(queue(121, 1), 'bad');
  assert.equal(queue(0, 61), 'bad');
  assert.equal(queue(0, null), 'unknown');
  assert.equal(judge('messages', { queue: null }), 'bad');
  assert.equal(judge('memory', { memoryMb: 301 }), 'bad');
});

test('the alarm ignores a hiccup, rings once, and ends only after a calm minute', () => {
  const alarm = createAlarm();
  const play = (states) => states.map((state) => alarm.next(state));
  assert.deepEqual(play(['bad', 'bad', 'ok', 'bad', 'bad']), [null, null, null, null, null]);
  assert.deepEqual(play(['bad', 'bad', 'bad']), ['raise', null, null]);
  assert.deepEqual(play(['ok', 'ok', 'ok', 'ok', 'ok', 'bad']), Array(6).fill(null));
  assert.deepEqual(play(['ok', 'ok', 'ok', 'ok', 'ok', 'unknown']), [null, null, null, null, null, 'end']);
});

test('sign-in and lab checks have their own limits', () => {
  assert.deepEqual(limitFor('GET /dashboard'), { limitMs: 500, usual: true });
  assert.deepEqual(limitFor('POST /auth/login/:role'), { limitMs: 2000, usual: false });
  assert.deepEqual(limitFor('GET /lab/:id/check/:state'), { limitMs: 5000, usual: false });
  assert.deepEqual(limitFor('POST /api/assistant/messages'), { limitMs: 100_000, usual: false });
  assert.equal(limitFor('POST /api/assistant/show').limitMs, 500);
});

test('a slow database query raises the alarm with the guilty query as evidence, then ends', async () => {
  const system = createSystem();
  const agent = await slowDoctorList(system, 510);
  for (let i = 0; i < 3; i += 1) assert.equal((await agent.get('/api/doctors')).status, 200);
  await visit(system, 12);
  await settle();

  system.check(BAD_CHECKS_TO_RAISE - 1);
  assert.equal(system.target('speed').state, 'bad');
  assert.equal(system.target('speed').alarm, false);
  system.check();
  assert.equal(system.target('speed').alarm, true);
  assert.equal(system.target('errors').alarm, false);

  const [incident] = system.monitor.incidents.recent();
  assert.equal(incident.target, 'speed');
  assert.equal(incident.evidence.pages[0].route, 'GET /api/doctors');
  assert.ok(incident.evidence.pages[0].queryShare > 0.9, 'the time went to the database');
  assert.match(incident.evidence.queries[0].sql, /FROM doctors/);
  assert.ok(incident.evidence.queries[0].typicalMs > 400);
  assert.deepEqual(system.sent.map((alarm) => alarm.status), ['raised']);
  assert.match(system.sent[0].text, /^ALARM: Pages are slow\. 3 of \d+ pages were too slow/);
  assert.equal(system.logs.filter((line) => line.message === 'slow query').length, 1, 'repeated lines are held back');
  assert.ok(system.logs.some((line) => line.message === 'slow request' && line.route === 'GET /api/doctors' && line.queryMs > 400));

  const page = await request(system.app).get('/status');
  assert.match(page.text, /Alarm: pages are slow/);
  assert.match(page.text, /Still going on/);
  assert.match(page.text, /FROM doctors[^]*? 3 runs, \d\.\d s in total, slowest [\d.]+ m?s/);

  system.clock.ms += 3 * MINUTE;
  await visit(system, 12);
  await settle();
  system.check(GOOD_CHECKS_TO_END);
  assert.equal(system.target('speed').alarm, false);
  assert.ok(system.monitor.incidents.recent()[0].endedAt);
  assert.deepEqual(system.sent.map((alarm) => alarm.status), ['raised', 'ended']);
});

test('failing pages raise their own alarm', async () => {
  const system = createSystem();
  await visit(system, 12);
  system.db.exec('ALTER TABLE sessions RENAME TO sessions_gone');
  const failed = await Promise.all(Array.from({ length: 4 }, () => request(system.app).get('/login').set('Cookie', `health_session=${'a'.repeat(64)}`)));
  assert.deepEqual(failed.map((response) => response.status), [500, 500, 500, 500]);
  await settle();
  system.check(BAD_CHECKS_TO_RAISE);
  assert.equal(system.target('errors').alarm, true);
  assert.equal(system.target('speed').alarm, false);
});

test('time spent waiting behind somebody else is counted, and files are not pages', async () => {
  const system = createSystem();
  const server = http.createServer(system.app);
  // Runs right after the app has seen the request, like another visitor's slow query would.
  server.on('request', () => { const end = Date.now() + 300; while (Date.now() < end); });
  server.listen(0);
  cleanups.push(() => server.close());
  await new Promise((resolve) => { server.once('listening', resolve); });
  for (const address of ['/app.css', '/login']) {
    assert.equal((await request(server).get(address)).status, 200);
  }
  await until(() => system.monitor.report().hour.requests);
  const { pages } = system.monitor.report().hour;
  assert.deepEqual(pages.map((page) => page.route), ['GET /login']);
  assert.ok(pages[0].p95Ms >= 290, `the page took ${pages[0].p95Ms} ms`);
});

test('a flood of quick requests counts as slow, because each one waits for the ones before it', async () => {
  const system = createSystem();
  const server = http.createServer(system.app);
  server.on('request', () => { const end = Date.now() + 90; while (Date.now() < end); });
  await new Promise((resolve) => { server.listen(0, resolve); });
  cleanups.push(() => server.close());
  const sockets = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
    const socket = net.connect(server.address().port, '127.0.0.1', () => resolve(socket));
  })));
  await settle();
  for (const socket of sockets) socket.write('GET /login HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  await Promise.all(sockets.map((socket) => new Promise((resolve) => { socket.resume().on('close', resolve); })));
  await until(() => system.monitor.report().hour.requests === 8);
  const { pages } = system.monitor.report().hour;
  // Timed one by one, only 3 would count: the later a request starts, the shorter it seems.
  assert.ok(pages[0].slow >= 6, `${pages[0].slow} of 8 were slow, p95 ${pages[0].p95Ms} ms`);
});

test('unknown addresses, floods and health checks cannot make the app look healthy', async () => {
  const system = createSystem();
  await visit(system, 5, '/no-such-page');
  await visit(system, 5, '/healthz');
  await visit(system, 5, '/status');
  await visit(system, 2);
  await settle();
  system.check();
  assert.equal(system.target('speed').state, 'unknown');
  const { hour } = system.monitor.report();
  assert.deepEqual(hour.pages.map((page) => [page.route, page.count]).sort(), [['GET /login', 2], ['other', 5]]);
});

test('a visitor who gives up waiting still counts as a slow page', async () => {
  const system = createSystem();
  const visitor = new AbortController();
  // Counted from the arrival: on a busy computer the request can reach the app late.
  system.app.get('/never', () => { setTimeout(() => visitor.abort(), 600); });
  // The new route is after the "not found" handler, so move it to the front of the router.
  const { stack } = system.app._router;
  stack.splice(stack.findIndex((layer) => layer.name === 'router'), 0, stack.pop());
  const server = http.createServer(system.app).listen(0);
  cleanups.push(() => server.close());
  await new Promise((resolve) => { server.once('listening', resolve); });
  await assert.rejects(fetch(`http://127.0.0.1:${server.address().port}/never`, { signal: visitor.signal }));
  const page = await until(() => system.monitor.report().hour.pages.find((entry) => entry.route === 'GET /never'));
  assert.equal(page.slow, 1);
  assert.equal(page.failed, 0);
});

test('an alarm survives a restart and ends once', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'health-monitoring-'));
  cleanups.push(() => fs.rmSync(folder, { recursive: true, force: true }));
  const dbPath = path.join(folder, 'test.sqlite');
  const first = createSystem({ dbPath, monitoring: { memoryMb: () => 900 } });
  first.check(5);
  assert.equal(first.target('memory').alarm, true);
  first.close();

  const second = createSystem({ dbPath });
  assert.equal(second.target('memory').alarm, true);
  second.check(GOOD_CHECKS_TO_END);
  assert.equal(second.target('memory').alarm, false);
  assert.equal(second.monitor.incidents.recent().length, 1);
  assert.equal(second.monitor.incidents.open().length, 0);
  second.close();
});

test('monitoring and its page keep going when the database is broken', async () => {
  const system = createSystem({ monitoring: { readQueue: () => { throw new Error('disk I/O error'); } } });
  system.db.exec('DROP TABLE incidents');
  assert.doesNotThrow(() => system.check(BAD_CHECKS_TO_RAISE));
  assert.equal(system.target('messages').alarm, true);
  assert.deepEqual(system.sent.map((alarm) => alarm.target), ['messages']);
  assert.ok(system.logs.some((line) => line.message === 'the alarm could not be saved'));
  const page = await request(system.app).get('/status');
  assert.equal(page.status, 200);
  assert.match(page.text, /Alarm: messages are stuck/);
  assert.match(page.text, /The list of alarms cannot be read/);
});

test('the status page explains itself, holds no personal data and can be switched off', async () => {
  const system = createSystem();
  assert.match((await request(system.app).get('/status')).text, /Nobody visited in the last hour/);
  const agent = await slowDoctorList(system, 0);
  await agent.get('/dashboard?note=private-note');
  await settle();
  system.check();
  const page = await request(system.app).get('/status');
  assert.equal(page.status, 200);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.text, /No problems right now/);
  assert.match(page.text, /GET \/dashboard/);
  assert.doesNotMatch(page.text, /private-note|health\.local/);
  const live = await request(system.app).get('/status/live');
  assert.doesNotMatch(live.text, /<html/);
  assert.match((await request(system.app).get('/')).text, /href="\/status"/);

  const off = createSystem({ config: { statusPageEnabled: false } });
  assert.equal((await request(off.app).get('/status')).status, 404);
  assert.doesNotMatch((await request(off.app).get('/')).text, /href="\/status"/);
});

test('Prometheus gets times, memory and alarms', async () => {
  const system = createSystem();
  await visit(system, 3);
  await settle();
  const { text } = await request(system.app).get('/metrics');
  assert.match(text, /health_centre_http_request_duration_seconds_bucket\{route="GET \/login",le="\+Inf"\} 3/);
  assert.match(text, /health_centre_http_request_duration_seconds_count\{route="GET \/login"\} 3/);
  assert.match(text, /health_centre_db_query_duration_seconds_count \d+/);
  assert.match(text, /health_centre_process_memory_bytes 104857600/);
  assert.match(text, /health_centre_alarm_active\{target="speed"\} 0/);
  const buckets = [...text.matchAll(/duration_seconds_bucket\{route="GET \/login",le="[^"]+"\} (\d+)/g)].map((match) => Number(match[1]));
  assert.deepEqual(buckets, [...buckets].sort((a, b) => a - b));
});

test('the outside notice never leaks its address and never breaks the app', async () => {
  const url = 'https://alerts.example.test/secret-topic';
  const lines = [];
  const logger = { error: (...parts) => lines.push(JSON.stringify(parts)) };
  let sent;
  const good = createAlarmWebhook({ url, logger, fetchImpl: async (address, options) => { sent = { address, ...options }; return { ok: true }; } });
  assert.equal(await good({ text: 'ALARM' }), true);
  assert.deepEqual([sent.address, sent.method, JSON.parse(sent.body)], [url, 'POST', { text: 'ALARM' }]);
  assert.equal(await createAlarmWebhook({ url, logger, fetchImpl: async () => ({ ok: false, status: 500 }) })({}), false);
  assert.equal(await createAlarmWebhook({ url, logger, fetchImpl: async () => { throw new TypeError(`failed ${url}`); } })({}), false);
  assert.equal(await createAlarmWebhook({ url: null, logger, fetchImpl: () => assert.fail('no address, no request') })({}), false);
  assert.equal(lines.length, 2);
  assert.doesNotMatch(lines.join(), /secret-topic/);
});

test('settings for the status page and the outside notice are checked', () => {
  assert.equal(loadConfig({ nodeEnv: 'test' }).statusPageEnabled, true);
  assert.equal(loadConfig({ nodeEnv: 'test', alarmWebhookUrl: '' }).alarmWebhookUrl, null);
  assert.throws(() => loadConfig({ nodeEnv: 'test', alarmWebhookUrl: 'http://alerts.example.test' }), /ALARM_WEBHOOK_URL/);
  assert.throws(() => loadConfig({ nodeEnv: 'test', alarmWebhookUrl: 'soon' }), /ALARM_WEBHOOK_URL/);
});

test('status wording', () => {
  assert.deepEqual([duration(null), duration(0.4), duration(83.6), duration(1234)], ['–', 'under 1 ms', '84 ms', '1.2 s']);
  assert.deepEqual([roundUp(600), roundUp(1000), roundUp(10), roundUp(2100)], [1000, 1000, 10, 5000]);
  assert.equal(howLong('2030-01-01T10:00:00Z', '2030-01-01T10:03:05Z'), '3 min 5 s');
});
