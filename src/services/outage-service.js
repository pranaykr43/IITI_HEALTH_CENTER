// The practice outage. A visitor puts a bad release on a practice clinic, sees its alarm go off and
// repairs it. The clinic is a separate program with invented people. The real website always goes
// first: there is one outage at a time, it gets the lowest priority, and it stops as soon as the
// real website misses one of its own targets.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { AppError } = require('../errors');

const LAB = path.join(__dirname, '..', '..', 'lab');
const SECOND = 1000;
const LIMITS = {
  openMs: 90 * SECOND, // a small server needs its time to start a second app
  healthyMs: 120 * SECOND,
  brokenMs: 120 * SECOND, // then the clinic goes back by itself
  recoverMs: 120 * SECOND,
  resultMs: 20 * SECOND, // the clinic stays open a little, so the visitor sees it work again
  goneMs: 15 * SECOND, // the visitor who started it closed the page
  startsPerHour: 10,
  watchers: 40,
  freeMemoryMb: 220,
};
// The practice alarm follows the same rules as the real one, five times as fast.
const CLINIC = { checkEveryMs: 2_000, windowMs: 24_000, waiting: 80, slowPageMs: 900, maxHistory: 250_000 };
const SLOW_MS = 500;
const HOUR_MS = 60 * 60 * SECOND;

const EXPLAIN = {
  site_busy: 'The real website needs the server right now, so the practice outage has to wait. Please try again in a few minutes.',
  taken: 'Somebody else is running the outage right now. You can watch it here, and start your own when it is over.',
  resting: 'The practice clinic was used a lot in the last hour and is resting. Please try again later.',
};

function createOutageService({ logger, siteIsWell = () => true, now = Date.now, limits: ownLimits = {}, clinic = {}, freeMemoryMb = () => os.freemem() / 1024 / 1024, releases: ownReleases = null, listen = () => {} } = {}) {
  const { createAppCopy, ROOT } = require(path.join(LAB, 'practice-copy'));
  const releases = ownReleases ?? require(path.join(LAB, 'outage', 'releases'));
  const limits = { ...LIMITS, ...ownLimits };
  const watchers = new Set();
  let starts = [];
  let run = null; // the outage that is going on, or the last one

  const isOn = () => Boolean(run) && run.phase !== 'over';
  const publicState = () => (run ? {
    phase: run.phase, version: run.version, visits: run.visits, inside: run.inside, events: run.events, check: run.check, clock: run.clock,
    evidence: run.evidence, result: run.result, history: run.history, reason: run.reason,
  } : { phase: 'closed', visits: [], inside: [], events: [] });

  function tellWatchers(type, data) {
    for (const watcher of watchers) watcher.send(type, data);
  }

  function note(kind, text, at = run.clock) {
    run.events.push({ kind, text, at });
    tellWatchers('note', run.events.at(-1));
  }

  function enter(phase, lastsMs, details = {}) {
    Object.assign(run, { phase, deadline: now() + lastsMs }, details);
    tellWatchers('phase', { phase, version: run.version, evidence: run.evidence, result: run.result, reason: run.reason, clock: run.clock });
  }

  async function removeFolder({ folder, isGone }) {
    await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((error) => logger.warn({ component: 'outage', err: error }, 'a practice folder could not be removed'));
    isGone();
  }

  function stop(reason) {
    if (!isOn()) return;
    clearInterval(run.timer);
    run.child?.kill('SIGKILL');
    if (!run.child) removeFolder(run);
    run.inside = [];
    logger.info({ component: 'outage', reason, during: run.phase, repairedBy: run.repairedBy }, 'the practice outage ended');
    enter('over', 0, { reason });
  }

  function summarize() {
    const since = run.visits.filter((visit) => visit.from + visit.ms >= run.releasedAt);
    return {
      repairedBy: run.repairedBy,
      alarmAfterMs: run.alarmAt === null ? null : run.alarmAt - run.releasedAt,
      actedAfterMs: run.actedAt - run.releasedAt,
      slow: since.filter((visit) => visit.ms > SLOW_MS || !visit.ok).length,
      visits: since.length,
      longestMs: Math.max(0, ...since.map((visit) => visit.ms)),
    };
  }

  const heard = {
    open({ history }) {
      run.history = history;
      note('good', 'Version 2.0 is open. Patients, doctors and the desk come in.');
      enter('healthy', limits.healthyMs, { version: '2.0' });
    },
    visits({ finished, inside }) {
      run.visits.push(...finished);
      run.inside = inside;
      tellWatchers('visits', { finished, inside, clock: run.clock });
    },
    released({ state }) {
      const { version } = releases[state];
      run.version = version;
      if (state === 'broken') {
        note('release', `Version ${version} is live, with ${releases[state].changes?.length ?? 'some'} changes.`);
        enter('broken', limits.brokenMs, { releasedAt: run.clock });
      } else {
        note('release', state === 'healthy' ? 'The release was undone. Version 2.0 is live again.' : `Version ${version} is live. It holds the repair.`);
        enter('recovering', limits.recoverMs, { actedAt: run.clock });
      }
    },
    check(check) {
      run.check = { state: check.state, text: check.text, alarm: check.alarm };
      tellWatchers('check', run.check);
      if (run.phase === 'recovering' && !check.alarm && check.state !== 'bad') {
        note('good', 'The alarm is over. Every page is fast again.');
        enter('recovered', limits.resultMs, { result: summarize() });
      }
    },
    log({ entry }) {
      if (entry.component === 'alarm' && entry.evidence) {
        const query = entry.evidence.queries?.[0];
        run.alarmAt = run.clock;
        run.evidence = {
          text: entry.msg.replace(/^ALARM: /, ''), requests: entry.evidence.requests, slow: entry.evidence.slow, p95Ms: entry.evidence.p95Ms,
          page: entry.evidence.pages?.[0] && { route: entry.evidence.pages[0].route, queriesEach: entry.evidence.pages[0].queriesEach, queryShare: entry.evidence.pages[0].queryShare },
          query: query && { sql: query.sql, count: query.count, totalMs: query.totalMs, plan: entry.plan },
        };
        note('alarm', entry.msg);
        if (run.phase === 'broken') enter('alarm', limits.brokenMs);
      } else if (entry.level >= 40 && entry.component !== 'alarm') {
        // One line for each kind of trouble is enough for the page. The rest would push it away.
        if (run.seen.has(entry.msg)) return;
        run.seen.add(entry.msg);
        note(entry.level >= 50 ? 'alarm' : 'warn', entry.route ? `Slow page: ${entry.route} took ${Math.round(entry.ms)} ms, with ${entry.queries} database queries` : entry.msg);
      }
    },
  };

  function watchOver() {
    if (!siteIsWell()) return stop('site_busy');
    if (now() > run.goneSince + limits.goneMs) return stop('left');
    if (now() <= run.deadline) return undefined;
    if (['broken', 'alarm'].includes(run.phase)) {
      note('release', 'Nobody answered the alarm, so the clinic goes back by itself.');
      return change('healthy');
    }
    return stop(run.phase === 'recovered' ? 'finished' : 'timeout');
  }

  function change(state) {
    run.repairedBy = state === 'healthy' ? 'undo' : 'repair';
    enter('changing', limits.openMs);
    run.child.send({ state });
  }

  async function launch(mine) {
    await Promise.all([
      ...Object.keys(releases).map((state) => createAppCopy(path.join(mine.folder, state), releases[state].edits, releases[state].from)),
      fs.promises.cp(path.join(LAB, 'outage'), path.join(mine.folder, 'lab', 'outage'), { recursive: true }),
      fs.promises.writeFile(path.join(mine.folder, 'package.json'), '{"private":true,"type":"commonjs"}\n'),
      fs.promises.symlink(path.join(ROOT, 'node_modules'), path.join(mine.folder, 'node_modules'), 'junction'),
    ]);
    if (mine.phase === 'over') return removeFolder(mine);
    const packages = fs.realpathSync(path.join(ROOT, 'node_modules'));
    // Like the lab's checks, the program gets no settings or secrets, may read only its own folder
    // and the packages, and cannot write files or start programs.
    const child = spawn(process.execPath, [
      '--no-warnings', '--permission', '--allow-addons', '--allow-worker', '--max-old-space-size=96',
      ...(process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net'] : []),
      `--allow-fs-read=${mine.folder}`, `--allow-fs-read=${packages}`,
      path.join(mine.folder, 'lab', 'outage', 'run.js'), JSON.stringify({ ...CLINIC, ...clinic }),
    ], { cwd: mine.folder, env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
    mine.child = child;
    let trouble = '';
    child.stderr.on('data', (data) => { trouble = (trouble + data).slice(-2000); });
    child.on('message', (message) => {
      if (mine.phase === 'over') return;
      mine.clock = message.at;
      listen(message, mine.child);
      if (Object.hasOwn(heard, message.type)) heard[message.type](message);
    });
    child.on('error', (error) => logger.error({ component: 'outage', err: error }, 'the practice clinic could not start'));
    child.on('close', (code) => {
      if (mine.phase !== 'over') {
        logger.error({ component: 'outage', code, trouble }, 'the practice clinic stopped');
        stop('crashed');
      }
      removeFolder(mine);
    });
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* it already ended */ }
    return undefined;
  }

  function refusal() {
    if (isOn()) return 'taken';
    if (!siteIsWell() || freeMemoryMb() < limits.freeMemoryMb) return 'site_busy';
    starts = starts.filter((at) => at > now() - HOUR_MS);
    return starts.length >= limits.startsPerHour ? 'resting' : null;
  }

  // Returns the secret that lets this visitor, and nobody else, use the buttons.
  function start() {
    const why = refusal();
    if (why) throw new AppError(EXPLAIN[why], 409, why);
    starts.push(now());
    const token = crypto.randomBytes(32).toString('hex');
    const mine = {
      token, folder: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'health-outage-'))), child: null, clock: 0,
      visits: [], inside: [], events: [], seen: new Set(), check: null, evidence: null, result: null, reason: null, history: null,
      version: null, releasedAt: null, alarmAt: null, actedAt: null, repairedBy: null, goneSince: now(),
    };
    mine.gone = new Promise((resolve) => { mine.isGone = resolve; });
    run = mine;
    enter('opening', limits.openMs);
    mine.timer = setInterval(() => { if (run === mine) watchOver(); }, SECOND);
    mine.timer.unref();
    launch(mine).catch((error) => {
      logger.error({ component: 'outage', err: error }, 'the practice clinic could not be prepared');
      if (run === mine) stop('crashed');
    });
    return token;
  }

  const isMine = (token) => Boolean(token) && isOn() && token === run.token;
  const ALLOWED = { release: ['healthy'], undo: ['alarm'], repair: ['alarm'] };

  function act(token, action) {
    if (!isMine(token)) throw new AppError('Only the person who started this outage can do that.', 403, 'not_yours');
    if (action === 'stop') return stop('stopped');
    if (!Object.hasOwn(ALLOWED, action) || !ALLOWED[action].includes(run.phase)) throw new AppError('That is not possible right now.', 409, 'not_now');
    if (action === 'release') {
      enter('changing', limits.openMs);
      return run.child.send({ state: 'broken' });
    }
    return change(action === 'undo' ? 'healthy' : 'repaired');
  }

  // `send(type, data)` is called for everything that happens. Returns a function to stop watching.
  function watch(token, send, end) {
    if (watchers.size >= limits.watchers) throw new AppError('Many people are watching right now. Please try again in a few minutes.', 503, 'too_many');
    const watcher = { send, end, mine: isMine(token) ? run : null };
    watchers.add(watcher);
    if (watcher.mine) watcher.mine.goneSince = Infinity;
    send('state', publicState());
    return () => {
      if (!watchers.delete(watcher) || !watcher.mine) return;
      if (![...watchers].some((other) => other.mine === watcher.mine)) watcher.mine.goneSince = now();
    };
  }

  function close() {
    stop('restart');
    for (const watcher of watchers) watcher.end();
    watchers.clear();
  }

  // For a program that wants to end: resolves when nothing of the last outage is left on the disk.
  const gone = async () => run?.gone;

  return { start, act, watch, close, gone, isMine, isOn, state: publicState, releases };
}

module.exports = { createOutageService, SLOW_MS };
