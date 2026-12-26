const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const pino = require('pino');
const { createApp } = require('../src/http/app');
const { loadInvestigations, shorten } = require('../src/services/investigations');
const { createAppCopy } = require('../lab/practice-copy');
const { CASES } = require('../lab/outage/cases');
const releases = require('../lab/outage/releases');

const { items, runs } = loadInvestigations();

test('every outage has an investigation, and the list of runs hides nothing', () => {
  assert.deepEqual(items.map((item) => item.id), Object.keys(CASES));
  for (const item of items) {
    assert.ok(runs.some((run) => run.id === item.id), item.id);
    if (item.solved) assert.equal(item.suspect, CASES[item.id].suspect, `${item.id}: the grade is right`);
    assert.ok(item.experiments.length >= 2 && item.experiments.every((experiment) => experiment.chart.dots.length > 10), item.id);
    assert.doesNotMatch(JSON.stringify(item), /[A-Z]:\\\\|\/Users\/|\/tmp\//, 'no folder names of the computer that made it');
  }
});

test('recorded repairs still fit the code, and a visitor releases the one the AI wrote', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'health-repairs-'));
  try {
    fs.symlinkSync(path.join(__dirname, '..', 'node_modules'), path.join(folder, 'node_modules'), 'junction');
    const open = (name) => require(path.join(folder, name, 'src', 'db')).openDatabase(':memory:');
    const indexes = (db) => { try { return db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").pluck().all(); } finally { db.close(); } };
    for (const { id, edits } of items) {
      const release = CASES[id].changes.flatMap((change) => change.edits);
      await createAppCopy(path.join(folder, `${id}-before`), release);
      await createAppCopy(path.join(folder, id), [...release, ...edits]);
      const after = indexes(open(id));
      assert.deepEqual(indexes(open(`${id}-before`)).filter((name) => !after.includes(name)), [], `${id}: a new clinic opens, and no index is lost`);
    }
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  assert.equal(releases.repaired.byTheAi, true);
  assert.deepEqual(releases.repaired.change, items[0].edits);
  assert.ok(shorten(items[0]).length >= 6);
});

test('the pages show the evidence, the experiments and the score', async () => {
  const system = createApp({ config: { nodeEnv: 'test', dbPath: ':memory:' }, logger: pino({ level: 'silent' }) });
  try {
    const lab = (await request(system.app).get('/lab').expect(200)).text;
    for (const item of items) {
      assert.match(lab, new RegExp(`href="/lab/investigation/${item.id}"`));
      const { text } = await request(system.app).get(`/lab/investigation/${item.id}`).expect(200);
      assert.match(text, /Code tests the idea/);
      assert.equal((text.match(/<svg viewBox="0 0 320/g) || []).length, item.experiments.length);
    }
    assert.match((await request(system.app).get('/lab/investigation/report-program')).text, /Nothing to repair in the release/);
    await request(system.app).get('/lab/investigation/runs').expect(404);
    await request(system.app).get('/lab/investigation/..%2F..%2Fpackage').expect(404);
  } finally { system.close(); }
});
