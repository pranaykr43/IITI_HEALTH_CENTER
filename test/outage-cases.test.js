const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CASES, AUDIT_INDEX } = require('../lab/outage/cases');
const { execFile } = require('node:child_process');
const { createAppCopy } = require('../lab/practice-copy');
const { play } = require('../lab/outage/play');
const { checkRepair, note, outageOf, report } = require('../lab/outage/check-repair');

test('every change of every outage can be left out of its release', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'health-cases-'));
  try {
    for (const [id, item] of Object.entries(CASES)) {
      const known = [...item.changes.map((change) => change.id), item.program?.name];
      assert.ok(known.includes(item.suspect), id);
      for (const without of [null, ...item.changes]) {
        const edits = item.changes.filter((change) => change !== without).flatMap((change) => change.edits);
        await createAppCopy(path.join(folder, `${id}-${without?.id ?? 'all'}`), edits);
      }
    }
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test('playing an outage again shows who is guilty, and whether a repair works', async () => {
  const quick = { case: 'change-counts', watchMs: 16_000 };
  const outage = await play({ ...quick, evidence: true });
  assert.ok(outage.alarmAt > outage.releasedAt, JSON.stringify(outage.log));
  assert.match(outage.alarm.plan, /^SCAN audit_log/);
  assert.ok(outage.alarm.queries.every((query) => !/^INSERT/.test(query.sql)), 'the clinic filling itself is not evidence');
  assert.equal(JSON.stringify(outage).includes('"suspect"'), false, 'the evidence does not hold the answer');

  const { history } = outage;
  const [innocent, repaired] = await Promise.all([
    play({ ...quick, history, without: 'C2' }), play({ ...quick, history, edits: [AUDIT_INDEX] }),
  ]);
  assert.equal(innocent.alarmAt, null);
  assert.equal(innocent.pages, null);

  assert.equal(repaired.alarmAt, null);
  assert.deepEqual(repaired.pages.filter((page) => !page.same), [], 'the repair changes no page');
  assert.throws(() => play({ ...quick, without: 'C9' }), /not part of this outage/);
  const typo = ['src/services/insights-service.js', 'item.changeCount =', 'item.changeCount = ='];
  await assert.rejects(play({ ...quick, history: 1000, edits: [typo] }), /the release failed: /);
});

test('playing an outage from the command line leaves nothing behind', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'health-play-'));
  try {
    const typo = ['src/services/insights-service.js', 'item.changeCount =', 'item.changeCount = ='];
    const script = path.join(__dirname, '..', 'lab', 'outage', 'play.js');
    const play = (wanted) => new Promise((resolve) => {
      execFile(process.execPath, [script], { env: { ...process.env, TMPDIR: folder, TEMP: folder, TMP: folder } }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }))
        .stdin.end(JSON.stringify(wanted));
    });
    const [good, bad] = await Promise.all([
      play({ case: 'change-counts', history: 1000, watchMs: 500 }), play({ case: 'change-counts', history: 1000, edits: [typo] }),
    ]);
    assert.equal(JSON.parse(good.stdout).alarmAt, null);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /the release failed: /);
    assert.deepEqual(fs.readdirSync(folder).filter((name) => name.startsWith('health-')), []);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

// Both happened: an AI repair put its index above the table, and another one wrote over an index.
test('a repair that harms the database is refused before it is played', async () => {
  const [file, table, repaired] = AUDIT_INDEX;
  const appointments = 'CREATE INDEX IF NOT EXISTS idx_appointments_doctor';
  const sessions = 'CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);';
  const index = repaired.replace(table, '').trim();
  const quick = { case: 'change-counts', history: 1000, watchMs: 500 };
  await Promise.all([
    assert.rejects(play({ ...quick, edits: [[file, appointments, `${index}\n${appointments}`]] }), /^Error: a new clinic with an empty database cannot open: no such table: main\.audit_log$/),
    assert.rejects(play({ ...quick, edits: [[file, sessions, index]] }), /^Error: the repair removes or changes parts .*: index idx_sessions_expiry: CREATE INDEX/),
    assert.rejects(play({ ...quick, edits: [[file, '  summary TEXT NOT NULL,\n', '']] }), /column incidents\.summary/),
  ]);
});

test('GitHub judges a repair by the code before and after it', async () => {
  assert.equal(outageOf('practice/change-counts-20261226-151005'), 'change-counts');
  for (const branch of ['main', 'practice/nothing-20261226-151005', 'practice/change-counts', 'practice/change-counts-20261226-151005; ls']) assert.throws(() => outageOf(branch), /does not belong/);

  const page = (same) => [{ role: 'admin', address: '/dashboard', same }];
  const result = (rings, pages = null) => ({ releasedAt: 5000, alarmAt: rings ? 15_000 : null, visits: 40, slow: rings ? 6 : 0, longestMs: 90, history: 500, pages });
  const judge = async (...results) => {
    const asked = [];
    const { ok, tests, problems } = await checkRepair({ outage: 'change-counts', before: 'b', after: 'a' }, async (wanted) => {
      asked.push(wanted);
      const next = results.shift();
      if (next instanceof Error) throw next;
      return next;
    });
    return { ok, problems: problems.join(' '), asked, text: report({ ok, tests, problems }), note: note({ ok, tests, problems }) };
  };
  const good = await judge(result(true), result(false, page(true)), result(false, page(true)));
  assert.equal(good.ok, true);
  assert.deepEqual(good.asked.map(({ versions, history }) => [versions.after, history]), [[undefined, undefined], ['a', 500], ['a', 1000]]);
  assert.match(good.text, /\| Before the repair \| rang after 10\.0 s \| 6 of 40 visits/);
  assert.match(good.note, /^::notice title=The repair ends the outage::Before the repair: rang after 10\.0 s, 6 of 40 visits too slow, longest wait 90 ms%0AWith the repair: quiet/);
  assert.equal((await judge(result(false), result(true), result(false, page(true)), result(false, page(true)))).ok, true, 'a second try');

  for (const [results, reason] of [
    [[result(false), result(false)], /did not happen without the repair/],
    [[result(true), result(true), result(false, page(true))], /With the repair: the alarm still rings/],
    [[result(true), result(false, page(true)), result(true)], /twice the history: the alarm still rings/],
    [[result(true), result(false, page(false)), result(false, page(false))], /changes what people see: \/dashboard for admin\./],
    [[result(true), new Error('a new clinic cannot open')], /does not work: a new clinic cannot open/],
  ]) {
    const bad = await judge(...results);
    assert.equal(bad.ok, false);
    assert.match(bad.problems, reason);
    assert.match(bad.text, /This repair is not proven/);
    assert.match(bad.note, /^::error title=This repair is not proven::[^\n]+$/);
  }
});

test('a repair that hides the new feature is noticed', async () => {
  const cheat = ['src/services/insights-service.js', 'item.changeCount = countChanges.get(item.id).count;', 'item.changeCount = 0;'];
  const { alarmAt, pages } = await play({ case: 'change-counts', watchMs: 8_000, history: 20_000, edits: [cheat] });
  assert.equal(alarmAt, null);
  assert.deepEqual(pages.filter((page) => !page.same).map((page) => `${page.role} ${page.address}`), ['admin /dashboard']);
});
