// Shows that no message is lost when Redis or Kafka goes away. Needs Docker.
//   npm run carrier -- redis|kafka
// It uses its own temporary database and the containers in compose.brokers.yaml.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { openDatabase } = require('../src/db');
const { seedDemoData } = require('../src/seed');
const { createAppointmentService } = require('../src/services/appointment-service');
const { createInboxService } = require('../src/services/inbox-service');

const ROOT = path.join(__dirname, '..');
const AWAY_MS = 25_000; // longer than all five delivery attempts together
const carrier = process.argv[2];
if (!['redis', 'kafka'].includes(carrier)) {
  console.error('Choose one: npm run carrier -- redis   or   npm run carrier -- kafka');
  process.exit(1);
}
const name = { redis: 'Redis', kafka: 'Kafka' }[carrier];
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const say = (text) => console.log(process.env.GITHUB_ACTIONS ? `::notice::${text}` : text);

function docker(...args) {
  const result = spawnSync('docker', ['compose', '-f', path.join(ROOT, 'compose.brokers.yaml'), ...args], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  if (result.error) throw new Error('Docker is needed for this check. Install and start Docker Desktop first.');
  if (result.status !== 0) throw new Error(`docker compose ${args.join(' ')} failed: ${result.stderr.trim().split('\n').slice(-3).join(' ')}`);
}

async function main() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'health-centre-carrier-'));
  const dbPath = path.join(folder, 'check.sqlite');
  let worker = null;
  let log = '';
  let db;
  const startWorker = () => {
    worker = spawn(process.execPath, [path.join(ROOT, 'src/workers/run-notification-worker.js')], {
      env: { ...process.env, NODE_ENV: 'test', HEALTH_DB_PATH: dbPath, EVENT_BUS: carrier, REDIS_URL: 'redis://127.0.0.1:6379', KAFKA_BROKERS: 'localhost:9092', LOG_LEVEL: 'info', NOTIFICATION_POLL_INTERVAL_MS: '200' },
    });
    for (const stream of [worker.stdout, worker.stderr]) stream.on('data', (text) => { log += text; });
  };
  const crashWorker = async () => {
    if (!worker || worker.exitCode !== null) return;
    const ended = new Promise((resolve) => { worker.once('exit', resolve); });
    worker.kill('SIGKILL');
    await ended;
  };

  try {
    say(`Starting ${name}`);
    docker('up', '-d', '--wait', carrier);
    const rules = spawnSync(process.execPath, ['--test', path.join(ROOT, 'test/event-carriers.test.js')], { env: { ...process.env, TEST_CARRIER: carrier }, encoding: 'utf8' });
    if (rules.status !== 0) throw new Error(`the rules for carriers are broken:\n${rules.stdout}`);
    say(`${name}: events arrive once and in order, failures are tried again, hopeless events are put aside`);

    db = openDatabase(dbPath);
    seedDemoData({ db, config: { demoPassword: 'Carrier-check-only-1', nodeEnv: 'test' } });
    const appointments = createAppointmentService(db);
    const inbox = createInboxService(db);
    const patient = db.prepare("SELECT id, email, role FROM users WHERE email = 'patient@health.local'").get();
    const admin = db.prepare("SELECT id FROM users WHERE email = 'admin@health.local'").get();
    let booked = 0;
    const book = () => {
      booked += 1;
      appointments.createAppointment(patient, { phone: '9508532340', age: 19, symptoms: 'Carrier check', daysWithSymptoms: 1 }, `carrier-check-${booked}`);
    };
    const messages = () => inbox.unreadCount(admin.id);
    const waitForMessages = async (seconds, what) => {
      const start = Date.now();
      while (messages() < booked) {
        if (Date.now() - start > seconds * 1000) throw new Error(`${what}: only ${messages()} of ${booked} messages after ${seconds} s`);
        await pause(20);
      }
      return ((Date.now() - start) / 1000).toFixed(1);
    };

    startWorker();
    book();
    await waitForMessages(45, 'the first message');
    book();
    say(`${name} is running: a message arrives ${await waitForMessages(20, 'a normal message')} s after the booking`);

    docker('stop', '--timeout', '5', carrier);
    for (let i = 0; i < 3; i += 1) book();
    await pause(AWAY_MS);
    const waiting = db.prepare("SELECT COUNT(*) AS count, SUM(status = 'dead') AS dead, MAX(attempts) AS attempts FROM outbox_events WHERE status <> 'delivered'").get();
    if (waiting.count !== 3 || waiting.dead) throw new Error(`with ${name} off, 3 events should wait, but: ${JSON.stringify(waiting)}`);
    say(`${name} is off for ${AWAY_MS / 1000} s: booking still works, and all 3 events wait safely in the outbox`);

    docker('start', carrier);
    say(`${name} is back: the 3 waiting messages arrive within ${await waitForMessages(60, 'after the return')} s`);

    await crashWorker();
    book();
    startWorker();
    say(`The worker was killed: the message arrives ${await waitForMessages(45, 'after the crash')} s after it starts again`);

    await pause(2_000);
    if (messages() !== booked) throw new Error(`${booked} bookings made ${messages()} messages`);
    say(`Result for ${name}: ${booked} bookings, ${messages()} messages. Nothing lost, nothing twice.`);
  } catch (error) {
    if (log) console.error(log.split('\n').slice(-25).join('\n'));
    throw error;
  } finally {
    await crashWorker();
    db?.close();
    fs.rmSync(folder, { recursive: true, force: true });
    try { docker('rm', '--stop', '--force', '--volumes', carrier); } catch { /* Docker itself is missing */ }
  }
}

main().catch((error) => {
  console.error(process.env.GITHUB_ACTIONS ? `::error::${error.message.replace(/\r?\n/g, '%0A')}` : error.message);
  process.exitCode = 1;
});
