// Remembers alarms in the database, so they survive a restart.
const KEEP = 200;

function createIncidentStore(db) {
  const map = (row) => ({
    id: row.id, target: row.target, raisedAt: row.raised_at, endedAt: row.ended_at, summary: row.summary, evidence: JSON.parse(row.evidence_json),
  });
  return {
    raise({ target, summary, evidence, at }) {
      const { lastInsertRowid } = db.prepare('INSERT INTO incidents (target, raised_at, summary, evidence_json) VALUES (?, ?, ?, ?)')
        .run(target, at, summary, JSON.stringify(evidence));
      db.prepare('DELETE FROM incidents WHERE id <= ? AND ended_at IS NOT NULL').run(Number(lastInsertRowid) - KEEP);
      return Number(lastInsertRowid);
    },
    end(target, at) {
      db.prepare('UPDATE incidents SET ended_at = ? WHERE target = ? AND ended_at IS NULL').run(at, target);
    },
    open: () => db.prepare('SELECT * FROM incidents WHERE ended_at IS NULL ORDER BY id').all().map(map),
    recent: (limit = 10) => db.prepare('SELECT * FROM incidents ORDER BY id DESC LIMIT ?').all(limit).map(map),
  };
}

module.exports = { createIncidentStore };
