// The practice outages. Each one happens right after version 2.1 goes live, and that release always
// holds several changes. `suspect` is the answer: the change, or the visiting program, that causes it.
// `edits` are [file, code before, code after] on top of today's code, so any change can be left out.
const INSIGHTS = 'src/services/insights-service.js';
const SLIP = 'src/views/partials/slip.ejs';
const SCHEMA = 'src/db/schema.sql';
const AUDIT_INDEX = [
  SCHEMA,
  'CREATE TABLE IF NOT EXISTS sessions (',
  'CREATE INDEX IF NOT EXISTS idx_audit_aggregate ON audit_log(aggregate_id);\n\nCREATE TABLE IF NOT EXISTS sessions (',
];

// Harmless, but some of them look suspicious.
const wording = {
  title: 'Say "No doctor yet" instead of "Not assigned"',
  message: 'The desk found "Not assigned" confusing.',
  edits: [[SLIP, "item.doctorName || 'Not assigned'", "item.doctorName || 'No doctor yet'"]],
};
const openRequests = {
  title: 'Show the desk how many requests a patient has open',
  message: 'Some patients send the same request twice. The desk now sees that at once.',
  edits: [
    [
      INSIGHTS,
      '    const recent = db.prepare(`${withNames} WHERE appointments.status IN',
      "    const countOpen = db.prepare(\"SELECT COUNT(*) AS count FROM appointments WHERE patient_id = ? AND status = 'requested'\");\n    for (const item of queue) item.openRequests = countOpen.get(item.patientId).count;\n    const recent = db.prepare(`${withNames} WHERE appointments.status IN",
    ],
    [SLIP, '<%= item.patientPhone %></dd></div>', '<%= item.patientPhone %><% if (item.openRequests > 1) { %> (<%= item.openRequests %> open requests)<% } %></dd></div>'],
  ],
};
const longerAgenda = {
  title: 'Show doctors more of their booked visits',
  message: 'Doctors with a full month could not see the last days of it.',
  edits: [[INSIGHTS, "AND appointments.status = 'confirmed' ORDER BY appointments.scheduled_for ASC LIMIT 100", "AND appointments.status = 'confirmed' ORDER BY appointments.scheduled_for ASC LIMIT 200"]],
};
const sessionIndex = {
  title: 'Find the sessions of one person faster',
  message: 'Turning off an account signs the person out everywhere. That search gets an index.',
  edits: [[SCHEMA, 'CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);', 'CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);\nCREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);']],
};

const changeCounts = {
  title: 'Show the desk how often each request was changed',
  message: 'Requests that changed many times need a closer look. Tested, and fast on my computer.',
  edits: [
    [
      INSIGHTS,
      '    const upcoming = db.prepare(',
      "    const countChanges = db.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE aggregate_id = ?');\n    for (const item of queue) item.changeCount = countChanges.get(item.id).count;\n    const upcoming = db.prepare(",
    ],
    [SLIP, '        <div><dt>Patient</dt>', '        <% if (item.changeCount) { %><div><dt>Changes</dt><dd><%= item.changeCount %></dd></div><% } %>\n        <div><dt>Patient</dt>'],
  ],
};
const lastChange = {
  title: 'Show the desk when each request was last changed',
  message: 'The desk wants to see which requests nobody has touched for a while.',
  edits: [
    [
      INSIGHTS,
      '    const upcoming = db.prepare(',
      "    const changes = db.prepare('SELECT aggregate_id, created_at FROM audit_log ORDER BY id').all();\n    for (const item of queue) {\n      const own = changes.filter((change) => change.aggregate_id === item.id);\n      item.lastChangedAt = own.length ? own[own.length - 1].created_at : null;\n    }\n    const upcoming = db.prepare(",
    ],
    [SLIP, '        <div><dt>Patient</dt>', '        <% if (item.lastChangedAt) { %><div><dt>Last change</dt><dd><%= formatDateTime(item.lastChangedAt) %></dd></div><% } %>\n        <div><dt>Patient</dt>'],
  ],
};

const CASES = {
  'change-counts': { changes: [openRequests, changeCounts, wording], suspect: 'C2' },
  'last-change': { changes: [sessionIndex, wording, openRequests, lastChange], suspect: 'C4' },
  // The release is innocent this time. It even repeats the change from the first outage, but with its
  // index. The trouble is a program that asks for the same slow page over and over.
  'report-program': {
    changes: [longerAgenda, { ...changeCounts, message: `${changeCounts.message} The search has its own index.`, edits: [...changeCounts.edits, AUDIT_INDEX] }, wording],
    suspect: 'DeskReport/1.4',
    program: { name: 'DeskReport/1.4', role: 'admin', path: '/admin/audit?category=mfa', atOnce: 30, afterMs: 5_000 },
    measure: { path: '/admin/audit?category=mfa', ms: 26 },
  },
};
for (const item of Object.values(CASES)) item.changes = item.changes.map((change, index) => ({ id: `C${index + 1}`, ...change }));

module.exports = { CASES, AUDIT_INDEX };
