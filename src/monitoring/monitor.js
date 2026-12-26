// Watches the app from the inside: times each request and query, compares the last two minutes
// with the targets, and raises an alarm when a target is missed for a while.
const { AsyncLocalStorage } = require('node:async_hooks');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const { createMeasurements, createTimings, addTiming, percentile, SLICE_MS, EDGES } = require('./measurements');
const { TARGETS, WINDOW_MS, limitFor, createAlarm } = require('./targets');
const { createIncidentStore } = require('./incidents');
const { timeQueries } = require('./query-timer');

const SLOW_QUERY_MS = 100;
// Health checks and the status page itself would only water down the numbers. The live view of a
// practice outage stays open for minutes on purpose.
const NOT_COUNTED = /^\/(healthz|readyz|metrics|status|__e2e|lab\/outage\/live)(\/|$)/;
const OTHER = 'other';

const round = (value) => (value === null ? null : Math.round(value * 10) / 10);

function slowest(map, limit, describe) {
  return [...map].map(([name, value]) => describe(name, value)).sort((a, b) => b.totalMs - a.totalMs).slice(0, limit);
}

function createMonitor({ db, logger, readQueue, notify = async () => false, now = Date.now, memoryMb = () => process.memoryUsage().rss / 1024 / 1024, sliceMs = SLICE_MS, windowMs = WINDOW_MS }) {
  const measurements = createMeasurements({ now, sliceMs });
  const incidents = createIncidentStore(db);
  const requestContext = new AsyncLocalStorage();
  const stall = monitorEventLoopDelay({ resolution: 20 });
  const totals = { routes: new Map(), queries: createTimings() };
  const alarms = new Map(TARGETS.map((target) => [target.id, createAlarm()]));
  const states = new Map(TARGETS.map((target) => [target.id, { state: 'unknown', text: 'Not checked yet' }]));
  const lastLogged = new Map();
  const startedAt = new Date(now()).toISOString();
  let timer = null;

  // An alarm from before a restart stays on until the target is met again.
  for (const incident of incidents.open()) if (alarms.has(incident.target)) alarms.set(incident.target, createAlarm({ active: true }));

  // A slow query can run thousands of times. One line per query every ten seconds is enough.
  function logSometimes(key, write) {
    if (now() - (lastLogged.get(key) ?? -Infinity) < sliceMs) return;
    if (lastLogged.size > 500) lastLogged.clear();
    lastLogged.set(key, now());
    write();
  }

  const onQuery = (sql, ms) => {
    addTiming(totals.queries, ms);
    const request = requestContext.getStore();
    if (request) { // background work, such as this monitor's own checks, is left out
      measurements.addQuery(sql, ms);
      request.queries += 1;
      request.queryMs += ms;
    }
    if (ms >= SLOW_QUERY_MS) logSometimes(sql, () => logger.warn({ component: 'monitoring', sql, ms: round(ms) }, 'slow query'));
  };
  const timeDatabase = (database) => timeQueries(database, onQuery);
  timeDatabase(db);

  // Requests that arrive together are handled one after the other. All of them were ready when the
  // first one started, so the wait of the last one is counted from there. Without this, a flood of
  // quick requests looks fast while every visitor waits.
  let turnStarted = null;
  function startOfTurn() {
    if (turnStarted === null) {
      turnStarted = performance.now();
      setImmediate(() => { turnStarted = null; });
    }
    return turnStarted;
  }

  // Goes first, so everything the app does for a request is counted. The wait in front of a long
  // query of somebody else is not: that request reaches the app only when the query is done.
  function middleware(req, res, next) {
    if (NOT_COUNTED.test(req.path)) return next();
    const started = startOfTurn();
    const request = { queries: 0, queryMs: 0, isPage: false };
    // "close" also comes when a visitor gives up waiting, which "finish" would miss.
    res.on('close', () => {
      if (!request.isPage) return;
      const ms = performance.now() - started;
      const answered = res.writableFinished;
      const path = typeof req.route?.path === 'string' ? req.route.path : null;
      const route = path ? `${req.method} ${path}` : OTHER;
      const { limitMs, usual } = limitFor(route);
      const failed = answered && res.statusCode >= 500;
      const slow = ms > limitMs;
      // Unknown addresses and refused floods are answered at once and would make the app look fast.
      const judged = failed || (path !== null && res.statusCode !== 429 && (answered || slow));
      measurements.addRequest({ route, ms, judged, usual, slow, failed, queryMs: request.queryMs, queries: request.queries });
      if (!totals.routes.has(route)) totals.routes.set(route, createTimings());
      addTiming(totals.routes.get(route), ms);
      if (slow) logSometimes(route, () => logger.warn({ component: 'monitoring', route, ms: round(ms), queries: request.queries, queryMs: round(request.queryMs), requestId: req.id }, 'slow request'));
    });
    return requestContext.run(request, next);
  }

  // Goes after the images, styles and scripts, which are not pages.
  function countAsPage(req, res, next) {
    const request = requestContext.getStore();
    if (request) request.isPage = true;
    next();
  }

  function readQueueSafely() {
    try {
      const queue = readQueue();
      return {
        waiting: queue.pending,
        oldestSeconds: queue.oldestPendingAgeSeconds,
        workerSilentSeconds: queue.workerLastSeenAt ? Math.max(0, Math.floor((now() - Date.parse(queue.workerLastSeenAt)) / 1000)) : null,
      };
    } catch (error) {
      logger.error({ component: 'monitoring', err: error }, 'the message queue could not be read');
      return null;
    }
  }

  const describeRoute = (route, value) => ({
    route, count: value.timings.count, typicalMs: round(percentile(value.timings, 0.5)), p95Ms: round(percentile(value.timings, 0.95)), totalMs: round(value.timings.totalMs),
    failed: value.failed, slow: value.slow, queryShare: value.timings.totalMs ? Math.min(1, value.queryMs / value.timings.totalMs) : 0, queriesEach: round(value.queries / value.timings.count),
  });
  const describeQuery = (sql, timings) => ({
    sql, count: timings.count, typicalMs: round(percentile(timings, 0.5)), slowestMs: round(timings.maxMs), totalMs: round(timings.totalMs),
  });
  const busiest = (window, limit) => ({ pages: slowest(window.routes, limit, describeRoute), queries: slowest(window.queries, limit, describeQuery) });

  // What somebody needs to start looking for the cause.
  function collectEvidence(window, queue) {
    return {
      seconds: windowMs / 1000, appStartedAt: startedAt, requests: window.requests, slow: window.slow, failed: window.failed, p95Ms: round(percentile(window.pages, 0.95)),
      memoryMb: round(window.memoryMb), longestStallMs: round(window.stallMs), queue, ...busiest(window, 5),
    };
  }

  function change(target, action, result, window, queue) {
    const at = new Date(now()).toISOString();
    if (action === 'raise') {
      const evidence = collectEvidence(window, queue);
      logger.error({ component: 'alarm', target: target.id, evidence }, `ALARM: ${target.problem}. ${result.text}`);
      try {
        incidents.raise({ target: target.id, summary: result.text, evidence, at });
      } catch (error) {
        logger.error({ component: 'alarm', err: error }, 'the alarm could not be saved');
      }
    } else {
      logger.info({ component: 'alarm', target: target.id }, `alarm ended: ${target.name}. ${result.text}`);
      try {
        incidents.end(target.id, at);
      } catch (error) {
        logger.error({ component: 'alarm', err: error }, 'the end of the alarm could not be saved');
      }
    }
    const text = action === 'raise' ? `ALARM: ${target.problem}. ${result.text}.` : `Over: ${target.problem}. ${result.text}.`;
    notify({ status: action === 'raise' ? 'raised' : 'ended', target: target.id, text, at }).catch(() => {});
  }

  function check() {
    const stallMs = stall.max / 1e6;
    stall.reset();
    measurements.setGauges({ memoryMb: memoryMb(), stallMs: Number.isFinite(stallMs) ? stallMs : 0 });
    const window = measurements.last(windowMs);
    const queue = readQueueSafely();
    for (const target of TARGETS) {
      const result = target.judge({ requests: window, queue, memoryMb: window.memoryMb });
      states.set(target.id, result);
      const action = alarms.get(target.id).next(result.state);
      if (action) change(target, action, result, window, queue);
    }
  }

  function checkSafely() {
    try {
      check();
    } catch (error) {
      // Watching the app must never be the thing that stops it.
      logger.error({ component: 'monitoring', err: error }, 'the check failed');
    }
  }

  function start() {
    if (timer) return;
    stall.enable();
    checkSafely();
    timer = setInterval(checkSafely, sliceMs);
    timer.unref();
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    stall.disable();
  }

  // The status page matters most when something is broken, so it must open without the database.
  function recentIncidents() {
    try {
      return incidents.recent().map((incident) => ({ ...incident, problem: TARGETS.find((target) => target.id === incident.target)?.problem ?? incident.target }));
    } catch (error) {
      logSometimes('incidents', () => logger.error({ component: 'monitoring', err: error }, 'the recent alarms could not be read'));
      return null;
    }
  }

  const targetStates = () => TARGETS.map((target) => ({
    id: target.id, name: target.name, problem: target.problem, goal: target.goal, ...states.get(target.id), alarm: alarms.get(target.id).active,
  }));

  function report() {
    const targets = targetStates();
    const hour = measurements.last(60 * 60_000);
    return {
      targets,
      minutes: measurements.byMinute(),
      hour: { requests: hour.requests, ...busiest(hour, 6) },
      incidents: recentIncidents(),
    };
  }

  // The same numbers for Prometheus. These only ever grow, as it expects.
  function prometheusLines() {
    const lines = ['# HELP health_centre_http_request_duration_seconds Time to answer, by route.', '# TYPE health_centre_http_request_duration_seconds histogram'];
    for (const [route, timings] of totals.routes) {
      const label = `route="${route.replace(/["\\\n]/g, '')}"`;
      lines.push(...histogram('health_centre_http_request_duration_seconds', timings, label));
    }
    lines.push('# HELP health_centre_db_query_duration_seconds Time of each database query.', '# TYPE health_centre_db_query_duration_seconds histogram');
    lines.push(...histogram('health_centre_db_query_duration_seconds', totals.queries));
    lines.push('# HELP health_centre_process_memory_bytes Memory used by the web process.', '# TYPE health_centre_process_memory_bytes gauge');
    lines.push(`health_centre_process_memory_bytes ${Math.round(memoryMb() * 1024 * 1024)}`);
    lines.push('# HELP health_centre_alarm_active 1 while the target is missed.', '# TYPE health_centre_alarm_active gauge');
    for (const target of TARGETS) lines.push(`health_centre_alarm_active{target="${target.id}"} ${alarms.get(target.id).active ? 1 : 0}`);
    return lines;
  }

  return { middleware, countAsPage, timeDatabase, check, start, stop, targetStates, report, prometheusLines, incidents };
}

const PROMETHEUS_EDGES = [5, 10, 20, 50, 100, 200, 300, 500, 1000, 2000, 5000, 10_000];

function histogram(name, timings, label = '') {
  const separator = label ? `${label},` : '';
  const upTo = (edge) => timings.ranges.slice(0, EDGES.indexOf(edge) + 1).reduce((sum, value) => sum + value, 0);
  const suffix = label ? `{${label}}` : '';
  return [
    ...PROMETHEUS_EDGES.map((edge) => `${name}_bucket{${separator}le="${edge / 1000}"} ${upTo(edge)}`),
    `${name}_bucket{${separator}le="+Inf"} ${timings.count}`,
    `${name}_sum${suffix} ${(timings.totalMs / 1000).toFixed(6)}`,
    `${name}_count${suffix} ${timings.count}`,
  ];
}

module.exports = { createMonitor };
