const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const pino = require('pino');
const request = require('supertest');
const { createApp } = require('../src/http/app');
const { loadConfig } = require('../src/config');
const { createOutageService } = require('../src/services/outage-service');

// Test files run side by side, and others play outages too. With a temporary folder of its own, this
// file sees only what its own outages leave behind.
const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'health-own-')));
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = temporary;
test.after(() => fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

const logger = pino({ level: 'silent' });
const folders = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('health-outage-'));
const open = new Set();
test.afterEach(async () => { for (const outage of open) outage.close(); open.clear(); });

function createOutage(options = {}) {
  const outage = createOutageService({ logger, freeMemoryMb: () => 4000, ...options });
  open.add(outage);
  return outage;
}

// Collects the news, and lets a test wait for a step.
function follow(outage, token) {
  const news = [];
  const waiting = [];
  const leave = outage.watch(token, (type, data) => {
    news.push({ type, data });
    if (type === 'phase') waiting.filter((item) => item.phase === data.phase).forEach((item) => item.resolve(data));
  }, () => {});
  const until = (phase, ms = 60_000) => Promise.race([
    outage.state().phase === phase ? outage.state() : new Promise((resolve) => { waiting.push({ phase, resolve }); }),
    sleep(ms, null, { ref: false }).then(() => { throw new Error(`no "${phase}" within ${ms} ms, still "${outage.state().phase}": ${JSON.stringify(outage.state().events)}`); }),
  ]);
  return { news, leave, until };
}

async function toAlarm(outage) {
  const token = outage.start();
  const { until, news } = follow(outage, token);
  await until('healthy');
  await sleep(2500);
  assert.ok(outage.state().visits.length >= 4);
  assert.ok(outage.state().visits.every((visit) => visit.ok), 'every page opens before the release');
  outage.act(token, 'release');
  await until('alarm');
  return { token, until, news };
}

test('a bad release rings the alarm, its evidence shows the cause, and the index ends it', async () => {
  const outage = createOutage({ clinic: { checkEveryMs: 1_000, windowMs: 14_000 } }); // a shorter wait than on the page
  const { token, until } = await toAlarm(outage);
  const { evidence } = outage.state();
  assert.match(evidence.text, /^Pages are slow\. \d+ of \d+ pages were too slow/);
  assert.equal(evidence.query.sql, 'SELECT COUNT(*) AS count FROM audit_log WHERE aggregate_id = ?');
  assert.match(evidence.query.plan, /^SCAN audit_log/);
  assert.throws(() => outage.act('somebody else', 'undo'), { code: 'not_yours' });
  assert.throws(() => outage.act(token, 'release'), { code: 'not_now' });

  outage.act(token, 'repair');
  const { result } = await until('recovered');
  assert.equal(outage.state().version, '2.2');
  assert.equal(result.repairedBy, 'repair');
  assert.ok(result.slow >= 3 && result.longestMs > 500, JSON.stringify(result));
  assert.ok(result.alarmAfterMs > 0 && result.actedAfterMs >= result.alarmAfterMs, JSON.stringify(result));
  outage.act(token, 'stop');
  assert.equal(outage.isOn(), false);
});

test('the alarm rings even when the clinic misjudged the speed of the computer', async () => {
  // As if the first measurement had been far too high: hardly any history when the release goes live.
  const outage = createOutage({ clinic: { checkEveryMs: 1_000, windowMs: 14_000, misjudge: 8 } });
  const token = outage.start();
  const { until } = follow(outage, token);
  await until('healthy');
  outage.act(token, 'release');
  await until('alarm', 45_000);
});

test('when nobody answers the alarm, the clinic goes back by itself', async () => {
  const outage = createOutage({ limits: { brokenMs: 3_000 } });
  const token = outage.start();
  const { until } = follow(outage, token);
  await until('healthy');
  outage.act(token, 'release');
  await until('recovering', 15_000);
  assert.equal(outage.state().version, '2.0');
  assert.match(outage.state().events.map((event) => event.text).join(' '), /Nobody answered the alarm/);
});

test('the outage stops at once when the real website has trouble, and cannot start then', async () => {
  let well = true;
  const outage = createOutage({ siteIsWell: () => well });
  const { until } = follow(outage, outage.start());
  await until('healthy');
  well = false;
  const { reason } = await until('over', 3_000);
  assert.equal(reason, 'site_busy');
  assert.throws(() => outage.start(), { code: 'site_busy' });
  const crowded = createOutage({ freeMemoryMb: () => 100 });
  assert.throws(() => crowded.start(), { code: 'site_busy' });
});

test('there is one outage at a time, it ends when its visitor leaves, and nothing stays behind', async () => {
  const before = folders();
  const outage = createOutage({ limits: { goneMs: 500, startsPerHour: 2 } });
  const token = outage.start();
  const { until, leave } = follow(outage, token);
  assert.throws(() => outage.start(), { code: 'taken' });
  await until('healthy');
  const watcher = follow(outage, undefined);
  leave();
  assert.equal((await watcher.until('over', 5_000)).reason, 'left', 'somebody who only watches does not keep it open');
  outage.start();
  outage.close(); // while it is still opening
  assert.throws(() => outage.start(), { code: 'resting' });
  for (let i = 0; i < 40 && folders().some((name) => !before.includes(name)); i += 1) await sleep(250);
  assert.deepEqual(folders().filter((name) => !before.includes(name)), []);
});

test('the page streams the news, and only the visitor who started it can press the buttons', async () => {
  const system = createApp({ config: { dbPath: ':memory:', nodeEnv: 'demo', logLevel: 'silent' }, outage: { freeMemoryMb: () => 4000 }, outageRoutes: { startLimit: 2 } });
  const server = http.createServer(system.app).listen(0);
  try {
    const page = await request(server).get('/lab/outage');
    assert.equal(page.status, 200);
    assert.match(page.text, /You are on call/);
    assert.match((await request(server).get('/lab')).text, /href="\/lab\/outage"/);
    assert.equal((await request(server).get('/lab/outage/live')).status, 204, 'nothing to follow yet');
    assert.equal((await request(server).post('/lab/outage/start').set('Sec-Fetch-Site', 'cross-site')).status, 403);

    const started = await request(server).post('/lab/outage/start');
    assert.equal(started.status, 204);
    const cookie = started.headers['set-cookie'][0];
    assert.match(cookie, /^health_outage=[0-9a-f]{64}; Path=\/lab\/outage; HttpOnly; SameSite=Strict/);
    assert.equal((await request(server).post('/lab/outage/start')).body.error, 'taken');
    assert.equal((await request(server).post('/lab/outage/start')).status, 429);
    assert.equal((await request(server).post('/lab/outage/stop')).body.error, 'not_yours');
    assert.equal((await request(server).post('/lab/outage/release').set('Cookie', cookie)).body.error, 'not_now');
    assert.equal((await request(server).post('/lab/outage/explode').set('Cookie', cookie)).status, 404);

    const { port } = server.address();
    const text = await new Promise((resolve, reject) => {
      http.get({ port, path: '/lab/outage/live', headers: { cookie } }, (response) => {
        assert.match(response.headers['content-type'], /^text\/event-stream/);
        let all = '';
        response.on('data', (part) => {
          if (!all) request(server).post('/lab/outage/stop').set('Cookie', cookie).then(() => {}, reject);
          all += part;
        });
        response.on('end', () => resolve(all)); // the stream ends with the outage
      }).on('error', reject);
    });
    assert.match(text, /^event: state\ndata: \{"phase":"opening"/);
    assert.match(text, /event: phase\ndata: \{"phase":"over".*"reason":"stopped"/);
    assert.doesNotMatch(text, new RegExp(cookie.slice(14, 78)), 'the secret is never sent to watchers');
    assert.equal(system.db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 0, 'the real database is untouched');
  } finally {
    system.close();
    server.close();
  }
});

test('a real clinic does not offer practice outages', async () => {
  const system = createApp({ config: { dbPath: ':memory:', nodeEnv: 'test', logLevel: 'silent', practiceOutage: false } });
  try {
    assert.equal((await request(system.app).post('/lab/outage/start')).status, 404);
    assert.doesNotMatch((await request(system.app).get('/lab')).text, /\/lab\/outage/);
  } finally { system.close(); }
  assert.equal(loadConfig({ nodeEnv: 'test', dbPath: ':memory:', labEnabled: false }).practiceOutage, false);
});
