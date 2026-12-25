// Answers update.sh's questions about the database. It is piped into the app's container, so it
// also works with versions that do not contain this file.
//   node release-check.js database-change <before.sqlite> <after.sqlite>
//   node release-check.js alarms <since, ISO time>
const Database = require('better-sqlite3');

function readStructure(file) {
  const db = new Database(file, { readonly: true });
  try {
    const rows = db.prepare("SELECT type, name, tbl_name AS tableName, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all();
    return {
      version: db.pragma('user_version', { simple: true }),
      parts: new Map(rows.map((row) => [`${row.type} ${row.name}`, { ...row, sql: row.sql.replace(/\s+/g, ' ') }])),
    };
  } finally {
    db.close();
  }
}

// The old version can live with new tables and ordinary indexes. Anything else may break it.
function databaseChange(beforeFile, afterFile) {
  const before = readStructure(beforeFile);
  const after = readStructure(afterFile);
  const changes = [];
  if (before.version !== after.version) changes.push(`version ${before.version} becomes ${after.version}`);
  for (const [name, part] of before.parts) {
    if (!after.parts.has(name)) changes.push(`${name} is removed`);
    else if (after.parts.get(name).sql !== part.sql) changes.push(`${name} is changed`);
  }
  for (const [name, part] of after.parts) {
    const addsRule = part.type === 'trigger' || /^CREATE UNIQUE/i.test(part.sql);
    if (!before.parts.has(name) && addsRule && before.parts.has(`table ${part.tableName}`)) changes.push(`${name} is a new rule on an old table`);
  }
  return changes;
}

function alarmsSince(file, since) {
  const db = new Database(file, { readonly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'incidents'").get()) return [];
    return db.prepare('SELECT target, summary FROM incidents WHERE raised_at >= ? ORDER BY id').all(since).map((row) => `${row.target}: ${row.summary}`);
  } finally {
    db.close();
  }
}

const [command, ...args] = process.argv.slice(2);
if (command === 'database-change') console.log(databaseChange(args[0], args[1]).join(', '));
else if (command === 'alarms') console.log(alarmsSince(process.env.HEALTH_DB_PATH, args[0]).join(', '));
else throw new Error(`Unknown command: ${command}`);
