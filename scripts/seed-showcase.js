#!/usr/bin/env node
// Fills a development or public demo database with invented activity. Refuses to run in production.
const { openDatabase, closeDatabase } = require('../src/db');
const { loadConfig } = require('../src/config');
const { seedDemoData, assertDemoSeedingAllowed } = require('../src/seed');
const { createAuthService } = require('../src/services/auth-service');
const { addShowcaseData, DOCTORS, PATIENTS } = require('../src/demo/showcase-data');

function main() {
  const config = loadConfig();
  assertDemoSeedingAllowed(config);
  const db = openDatabase(config.dbPath);
  try {
    seedDemoData({ db, config });
    const auth = createAuthService(db, config);
    if (db.prepare("SELECT COUNT(*) AS count FROM users WHERE email = 'meera.rao@health.local'").get().count) {
      console.log('Showcase data already present; nothing to do.');
      return;
    }
    const appointments = addShowcaseData({ db, config, auth });
    console.log(JSON.stringify({
      message: 'Showcase data added. All synthetic accounts use HEALTH_DEMO_PASSWORD; for local development only.',
      appointments,
      doctors: ['doctor@health.local', ...DOCTORS.map((doctor) => doctor.email)],
      samplePatients: ['patient@health.local', `${PATIENTS[0].toLowerCase().replace(/\s+/g, '.')}@student.example`],
    }, null, 2));
  } finally {
    closeDatabase(db);
  }
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { main };
