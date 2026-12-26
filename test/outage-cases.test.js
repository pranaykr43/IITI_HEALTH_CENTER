const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CASES, AUDIT_INDEX } = require('../lab/outage/cases');
const { createAppCopy } = require('../lab/practice-copy');
const { play } = require('../lab/outage/play');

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

test('a repair that hides the new feature is noticed', async () => {
  const cheat = ['src/services/insights-service.js', 'item.changeCount = countChanges.get(item.id).count;', 'item.changeCount = 0;'];
  const { alarmAt, pages } = await play({ case: 'change-counts', watchMs: 8_000, history: 20_000, edits: [cheat] });
  assert.equal(alarmAt, null);
  assert.deepEqual(pages.filter((page) => !page.same).map((page) => `${page.role} ${page.address}`), ['admin /dashboard']);
});
