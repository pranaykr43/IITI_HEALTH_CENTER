const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const pino = require('pino');
const { createApp } = require('../src/http/app');
const { createLabService } = require('../src/services/lab-service');
const { diffLines, presentEvents } = require('../src/services/lab-presenter');

const lab = createLabService();
const ids = lab.cases.map((item) => item.id);

function site(options = {}) {
  return createApp({
    config: { nodeEnv: 'test', dbPath: ':memory:', ...options.config },
    logger: pino({ level: 'silent' }), ...options,
  });
}

test('every break is caught by its check, and the healthy app passes it', async () => {
  for (const id of ids) {
    assert.equal((await lab.check(id, 'healthy')).ok, true, `${id} healthy`);
    assert.equal((await lab.check(id, 'broken')).ok, false, `${id} broken`);
  }
});

test('every recorded repair still works on the current code', async () => {
  for (const { id, repaired } of lab.cases) {
    if (repaired) assert.equal((await lab.check(id, 'repaired')).ok, true, id);
  }
});

test('checks leave no practice copies behind', async () => {
  const copies = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('health-lab-')).length;
  const before = copies();
  await lab.check(ids[0], 'broken');
  assert.ok(copies() <= before);
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'node_modules', 'express')));
});

test('people asking for the same check share one run, and a long queue is refused', async () => {
  const small = createLabService({ maxWaiting: 1 });
  const first = small.check(ids[0], 'healthy');
  assert.equal(small.check(ids[0], 'healthy'), first);
  assert.throws(() => small.check(ids[1], 'healthy'), { statusCode: 503 });
  await first;
  assert.equal((await small.check(ids[1], 'healthy')).ok, true);
});

test('lab pages show the breaks, and say what is live and what is recorded', async () => {
  const { app, close } = site();
  const list = await request(app).get('/lab').expect(200);
  for (const { id, title } of lab.cases) {
    assert.match(list.text, new RegExp(`href="/lab/${id}">${title.slice(0, 12)}`));
    await request(app).get(`/lab/${id}`).expect(200);
  }
  assert.match(list.text, /It is the log of a real run/);
  assert.match((await request(app).get('/').expect(200)).text, /href="\/lab"/);
  close();
});

test('a check returns a piece of the page and never touches the site database', async () => {
  const { app, db, close } = site();
  const response = await request(app).get('/lab/double-booking/check/broken').expect(200);
  assert.match(response.text, /data-ok="false"/);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 0);
  close();
});

test('only known breaks and checks exist, and checks are rate limited', async () => {
  const { app, close } = site({ lab: { checksPerMinute: 2 } });
  await request(app).get('/lab/nothing').expect(404);
  await request(app).get('/lab/double-booking/check/..%2F..%2Fsrc').expect(404);
  await request(app).get('/lab/nothing/check/broken').expect(404);
  await request(app).get('/lab/double-booking/check/healthy').expect(429);
  close();
});

test('LAB_ENABLED=false removes the lab completely', async () => {
  const { app, close } = site({ config: { labEnabled: false } });
  await request(app).get('/lab').expect(404);
  assert.doesNotMatch((await request(app).get('/').expect(200)).text, /href="\/lab"/);
  close();
});

test('recordings hold nothing private', () => {
  const folder = path.join(__dirname, '..', 'lab', 'recordings');
  for (const name of fs.readdirSync(folder).filter((file) => file.endsWith('.json'))) {
    const text = fs.readFileSync(path.join(folder, name), 'utf8');
    assert.doesNotMatch(text, /[A-Za-z]:\\\\|\/home\/|\/Users\/|AIza|api[_-]?key|@(?!example\.test)[\w-]+\.\w/i, name);
  }
});

test('edits are shown as added and removed lines', () => {
  const [{ file, lines }] = diffLines([['a.js', 'one\ntwo\nthree\n', 'one\n2\nthree\n']]);
  assert.equal(file, 'a.js');
  assert.deepEqual(lines.map(({ sign, text }) => sign + text), [' one', '-two', '+2', ' three']);
});

test('the log becomes plain sentences, and unknown lines are kept as they are', () => {
  const events = presentEvents([
    { at: 1, who: 'fixer', what: 'list files' },
    { at: 2, who: 'fixer', what: 'read a.js, b.js' },
    { at: 3, who: 'bar_raiser', what: 'REJECTED with proof: It breaks R2.' },
    { at: 4, who: 'code', what: 'something new' },
  ]);
  assert.deepEqual(events.map(({ name, text, tone }) => [name, text, tone]), [
    ['Fixer', 'Reads 2 files.', 'plain'],
    ['Bar raiser', 'Rejects the fix, with a failing test as proof. It breaks R2.', 'bad'],
    ['Rules', 'something new', 'plain'],
  ]);
});
