// The three versions of the practice clinic. 2.1 adds a small feature that works well with little
// data. It is slow with years of history, because the column it searches has no index.
// `edits` are [file, code before, code after] on top of today's code.
const FEATURE = [
  [
    'src/services/insights-service.js',
    '    const upcoming = db.prepare(',
    "    const countChanges = db.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE aggregate_id = ?');\n    for (const item of queue) item.changeCount = countChanges.get(item.id).count;\n    const upcoming = db.prepare(",
  ],
  [
    'src/views/partials/slip.ejs',
    '        <div><dt>Patient</dt>',
    '        <% if (item.changeCount) { %><div><dt>Changes</dt><dd><%= item.changeCount %></dd></div><% } %>\n        <div><dt>Patient</dt>',
  ],
];
const INDEX = [
  'src/db/schema.sql',
  'CREATE TABLE IF NOT EXISTS sessions (',
  'CREATE INDEX IF NOT EXISTS idx_audit_aggregate ON audit_log(aggregate_id);\n\nCREATE TABLE IF NOT EXISTS sessions (',
];

module.exports = {
  healthy: { version: '2.0', edits: [] },
  broken: { version: '2.1', edits: FEATURE },
  repaired: { version: '2.2', edits: [...FEATURE, INDEX], change: [INDEX] },
};
