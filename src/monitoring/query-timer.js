// Times every database query. better-sqlite3 runs a query to the end before anything else can
// happen, so one slow query holds up every visitor. That makes these times worth watching.
const { performance } = require('node:perf_hooks');

const LISTENER = Symbol('query listener');
const MAX_LENGTH = 400;

function createLabeller() {
  const known = new Map();
  // Queries use placeholders, so their text never holds a value such as a name or a phone number.
  return (sql) => {
    if (known.has(sql)) return known.get(sql);
    const text = String(sql).replace(/\s+/g, ' ').trim();
    const label = text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}…` : text;
    if (known.size < 500) known.set(sql, label);
    return label;
  };
}

function timeQueries(db, onQuery) {
  const alreadyTimed = Boolean(db[LISTENER]);
  db[LISTENER] = onQuery;
  if (alreadyTimed) return;
  const label = createLabeller();
  const prepare = db.prepare;
  db.prepare = function timedPrepare(sql) {
    const statement = prepare.call(this, sql);
    for (const method of ['get', 'all', 'run']) {
      const original = statement[method];
      statement[method] = function timed(...values) {
        const started = performance.now();
        try {
          return original.apply(this, values);
        } finally {
          db[LISTENER](label(sql), performance.now() - started);
        }
      };
    }
    return statement;
  };
}

module.exports = { timeQueries };
