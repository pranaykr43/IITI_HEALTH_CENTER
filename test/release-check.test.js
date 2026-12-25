const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');
const { openDatabase, closeDatabase } = require('../src/db');

const script = fs.readFileSync(path.join(__dirname, '../deploy/release-check.js'), 'utf8');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'release-check-'));
test.after(() => fs.rmSync(folder, { recursive: true, force: true }));

// Through stdin, the way update.sh runs it inside the container.
function ask(args, dbPath = '') {
  const result = spawnSync(process.execPath, ['-', ...args], { input: script, encoding: 'utf8', cwd: path.join(__dirname, '..'), env: { ...process.env, HEALTH_DB_PATH: dbPath } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function database(name, sql = '') {
  const file = path.join(folder, `${name}.sqlite`);
  const db = openDatabase(file);
  db.exec(sql);
  closeDatabase(db);
  return file;
}

test('only database changes that could break the old version are reported', () => {
  const before = database('before');
  const compare = (name, sql) => ask(['database-change', before, database(name, sql)]);
  assert.equal(compare('same', ''), '');
  assert.equal(compare('additions', 'CREATE TABLE extra (id INTEGER, code TEXT); CREATE UNIQUE INDEX extra_code ON extra(code); CREATE INDEX extra_users ON users(created_at)'), '');
  assert.equal(compare('version', 'PRAGMA user_version = 99'), 'version 6 becomes 99');
  assert.equal(compare('column', 'ALTER TABLE users ADD COLUMN nickname TEXT'), 'table users is changed');
  assert.equal(compare('removed', 'DROP TABLE incidents'), 'table incidents is removed');
  assert.equal(compare('rule', 'CREATE UNIQUE INDEX one_name ON users(name)'), 'index one_name is a new rule on an old table');
});

test('only alarms raised after the switch count', () => {
  const file = database('alarms', `INSERT INTO incidents (target, raised_at, summary, evidence_json) VALUES
    ('errors', '2026-12-25T09:59:59.000Z', 'old', '{}'), ('speed', '2026-12-25T10:00:00.500Z', '9 of 40 pages were too slow', '{}')`);
  assert.equal(ask(['alarms', '2026-12-25T10:00:00.000Z'], file), 'speed: 9 of 40 pages were too slow');
  assert.equal(ask(['alarms', '2026-12-25T10:00:01.000Z'], file), '');
  const old = path.join(folder, 'old.sqlite');
  new Database(old).exec('CREATE TABLE users (id INTEGER)').close();
  assert.equal(ask(['alarms', '2026-12-25T10:00:00.000Z'], old), '');
});
