// The versions of the clinic that a visitor meets at /lab/outage. 2.1 holds three changes. One of
// them works well with little data and is slow with years of history, because the column it searches
// has no index. 2.2 is the repair that the AI team wrote and tested, once there is a recording of it.
const fs = require('node:fs');
const path = require('node:path');
const { CASES, AUDIT_INDEX } = require('./cases');

const RECORDING = path.join(__dirname, '..', 'recordings', 'outages', 'change-counts.json');
const recording = fs.existsSync(RECORDING) ? JSON.parse(fs.readFileSync(RECORDING, 'utf8')) : null;
const repair = recording?.solved ? recording.edits : [AUDIT_INDEX];

const { changes } = CASES['change-counts'];
const edits = changes.flatMap((change) => change.edits);

module.exports = {
  healthy: { version: '2.0', edits: [] },
  broken: { version: '2.1', edits, changes },
  repaired: { version: '2.2', edits: [...edits, ...repair], change: repair, byTheAi: Boolean(recording?.solved) },
};
