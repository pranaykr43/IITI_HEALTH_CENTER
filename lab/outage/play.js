// Plays a practice outage without a visitor and prints what happened, as JSON. The AI team uses it
// to get its evidence, and to test its ideas: leave a suspect out, or add a repair, and play the
// same outage again.
//
//   echo '{"record":"change-counts"}' | node lab/outage/play.js
//   echo '{"case":"change-counts","without":"C2","history":90000}' | node lab/outage/play.js
const pino = require('pino');
const { createOutageService } = require('../../src/services/outage-service');
const { diffLines } = require('../../src/services/lab-presenter');
const { CASES } = require('./cases');

const CALM_MS = 5_000; // visits before the release, to compare with
// Faster than on the page. The desk also rests less, or a very slow page would be opened too rarely
// for the alarm, which wants to see at least three slow pages.
const PACE = { checkEveryMs: 1_000, windowMs: 14_000, deskRest: 1 };

// `without` is a change (C2) or a program. `edits` is a repair on top of the release. Or `versions`
// names folders that hold the whole app: `before` with the release, and `after` with its repair.
function play({ case: id, without = null, edits = [], versions = null, history = null, watchMs = 22_000, evidence = false }) {
  const item = CASES[id];
  if (!item) throw new Error(`There is no outage "${id}". Outages: ${Object.keys(CASES).join(', ')}`);
  const changes = item.changes.filter((change) => change.id !== without);
  const program = item.program?.name === without ? undefined : item.program;
  if (without && changes.length === item.changes.length && program === item.program) throw new Error(`"${without}" is not part of this outage`);
  const release = changes.flatMap((change) => change.edits);
  const isRepaired = edits.length > 0 || Boolean(versions?.after);
  const releases = versions
    ? { broken: { edits: [], from: versions.after ?? versions.before }, original: { edits: [], from: versions.before } }
    : { broken: { edits: [...release, ...edits] }, original: { edits: release } };

  return new Promise((resolve, reject) => {
    const log = [];
    let alarm = null;
    let size = null;
    let pages = null;
    let releasedAt = null;
    let done = false;
    const minutes = 5 * 60_000;
    const outage = createOutageService({
      logger: pino({ level: 'silent' }), freeMemoryMb: () => Infinity,
      limits: { openMs: minutes, healthyMs: minutes, brokenMs: minutes },
      releases: { healthy: { version: '2.0', edits: [] }, broken: { version: '2.1', ...releases.broken }, original: { version: '2.1', ...releases.original } },
      clinic: { ...PACE, maxHistory: 400_000, ...(item.measure ? { measure: item.measure } : {}), ...(program ? { program } : {}), ...(history === null ? {} : { history }) },
      listen(message, child) {
        if (message.type === 'open') {
          if (isRepaired) child.send({ checkDatabase: true });
          setTimeout(() => outage.isOn() && outage.act(token, 'release'), CALM_MS);
        }
        if (message.type === 'database' && message.problem) return fail(message.problem);
        if (message.type === 'size') size = message.history;
        if (message.type === 'released') {
          releasedAt = message.at;
          setTimeout(finish, watchMs, child);
        }
        if (message.type === 'log' && message.entry.msg?.startsWith('the release failed')) return fail(message.entry.msg);
        if (message.type === 'log') {
          log.push({ at: message.at, ...message.entry });
          if (message.entry.component === 'alarm' && message.entry.evidence && !alarm) {
            alarm = { at: message.at, text: message.entry.msg, plan: message.entry.plan, ...message.entry.evidence };
            finish(child);
          }
        }
        if (message.type === 'compared') { pages = message.pages; end(); }
        return undefined;
      },
    });

    function fail(problem) {
      done = true;
      outage.close();
      return outage.gone().then(() => reject(new Error(problem)));
    }

    function finish(child) {
      if (done) return;
      done = true;
      if (isRepaired && !alarm) child.send({ compare: true }); else end();
    }

    async function end() {
      const { visits, reason } = outage.state();
      outage.close();
      await outage.gone();
      if (releasedAt === null) return reject(new Error(`The clinic did not open (${reason})`));
      const until = alarm?.at ?? releasedAt + watchMs;
      const own = visits.filter((visit) => visit.from + visit.ms <= until);
      const after = own.filter((visit) => visit.from >= releasedAt && !visit.program);
      return resolve({
        case: id, without, repaired: isRepaired, history: size, releasedAt, alarmAt: alarm?.at ?? null,
        visits: after.length, slow: after.filter((visit) => visit.ms > 500 || !visit.ok).length, longestMs: Math.max(0, ...after.map((visit) => visit.ms)),
        pages, dots: own.map(({ role, program: by, from, ms, ok }) => ({ role, ...(by ? { program: by } : {}), from, ms, ok })),
        ...(evidence ? { alarm, log: log.filter((entry) => entry.at <= until), changes: item.changes.map((change) => ({ id: change.id, title: change.title, message: change.message, diff: diffLines(change.edits) })) } : {}),
      });
    }

    const watchdog = setInterval(() => {
      if (outage.isOn()) return;
      clearInterval(watchdog);
      if (!done) { done = true; end(); }
    }, 500);
    const token = outage.start();
    outage.watch(token, () => {}, () => {});
  });
}

// The first run finds out how much history this computer needs. The second one has it from the start,
// so nothing but the outage itself is in the evidence.
async function record(id) {
  const { history } = await play({ case: id });
  return play({ case: id, history, evidence: true });
}

async function main() {
  let text = '';
  for await (const part of process.stdin) text += part;
  const wanted = JSON.parse(text);
  const result = await (wanted.record ? record(wanted.record) : play(wanted));
  await new Promise((resolve) => { process.stdout.write(`${JSON.stringify(result)}\n`, resolve); });
}

if (require.main === module) {
  main().then(() => process.exit(0), (error) => { console.error(error.message); process.exit(1); });
}

module.exports = { play, record };
