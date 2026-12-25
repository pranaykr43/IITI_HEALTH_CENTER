// Counts and times what the app does, in slices of ten seconds, for the last hour.
// Everything is in memory: it is cheap, and a restart starts a new hour.

const SLICE_MS = 10_000;
const KEEP_MS = 60 * 60_000;
const MAX_QUERIES = 200;
// Upper edges in milliseconds. Times are counted per range, so an estimate costs no list of values.
const EDGES = [1, 2, 5, 10, 20, 35, 50, 75, 100, 150, 200, 300, 400, 500, 750, 1000, 1500, 2000, 3000, 5000, 10_000];

function createTimings() {
  return { count: 0, totalMs: 0, maxMs: 0, ranges: new Uint32Array(EDGES.length + 1) };
}

function addTiming(timings, ms) {
  timings.count += 1;
  timings.totalMs += ms;
  timings.maxMs = Math.max(timings.maxMs, ms);
  const position = EDGES.findIndex((edge) => ms <= edge);
  timings.ranges[position === -1 ? EDGES.length : position] += 1;
}

function mergeTimings(target, source) {
  target.count += source.count;
  target.totalMs += source.totalMs;
  target.maxMs = Math.max(target.maxMs, source.maxMs);
  source.ranges.forEach((count, index) => { target.ranges[index] += count; });
}

// The time that a share of all requests stayed under, estimated inside the range it falls in.
function percentile(timings, share) {
  if (!timings.count) return null;
  const wanted = timings.count * share;
  let seen = 0;
  for (let index = 0; index < timings.ranges.length; index += 1) {
    const inRange = timings.ranges[index];
    if (inRange && seen + inRange >= wanted) {
      const from = index === 0 ? 0 : EDGES[index - 1];
      const to = Math.min(EDGES[index] ?? timings.maxMs, timings.maxMs);
      return Math.max(from, from + (to - from) * ((wanted - seen) / inRange));
    }
    seen += inRange;
  }
  return timings.maxMs;
}

function createSlice(at) {
  return { at, requests: 0, judged: 0, slow: 0, failed: 0, pages: createTimings(), routes: new Map(), queries: new Map(), memoryMb: null, stallMs: null };
}

function entry(map, key, create) {
  if (!map.has(key)) map.set(key, create());
  return map.get(key);
}

const createRoute = () => ({ timings: createTimings(), slow: 0, failed: 0, queryMs: 0, queries: 0 });

function addInto(target, source) {
  for (const key of ['requests', 'judged', 'slow', 'failed']) target[key] += source[key];
  mergeTimings(target.pages, source.pages);
  for (const [name, route] of source.routes) {
    const total = entry(target.routes, name, createRoute);
    mergeTimings(total.timings, route.timings);
    for (const key of ['slow', 'failed', 'queryMs', 'queries']) total[key] += route[key];
  }
  for (const [sql, timings] of source.queries) mergeTimings(entry(target.queries, sql, createTimings), timings);
  target.memoryMb = source.memoryMb ?? target.memoryMb;
  target.stallMs = source.stallMs === null ? target.stallMs : Math.max(target.stallMs ?? 0, source.stallMs);
  return target;
}

function createMeasurements({ now = Date.now, sliceMs = SLICE_MS } = {}) {
  let slices = [];

  function current() {
    const at = Math.floor(now() / sliceMs) * sliceMs;
    if (slices.at(-1)?.at !== at) {
      slices = slices.filter((slice) => slice.at > at - KEEP_MS);
      slices.push(createSlice(at));
    }
    return slices.at(-1);
  }

  // `judged` requests count towards the targets. `usual` ones also belong in the speed chart;
  // sign-in, for example, is slow on purpose and would hide everything else.
  function addRequest({ route, ms, judged, usual, slow, failed, queryMs = 0, queries = 0 }) {
    const slice = current();
    slice.requests += 1;
    if (judged) slice.judged += 1;
    if (judged && slow) slice.slow += 1;
    if (judged && failed) slice.failed += 1;
    if (judged && usual) addTiming(slice.pages, ms);
    const total = entry(slice.routes, route, createRoute);
    addTiming(total.timings, ms);
    total.slow += slow ? 1 : 0;
    total.failed += failed ? 1 : 0;
    total.queryMs += queryMs;
    total.queries += queries;
  }

  function addQuery(sql, ms) {
    const { queries } = current();
    const known = queries.has(sql) || queries.size < MAX_QUERIES;
    addTiming(entry(queries, known ? sql : 'other queries', createTimings), ms);
  }

  function setGauges({ memoryMb, stallMs }) {
    const slice = current();
    slice.memoryMb = memoryMb;
    slice.stallMs = Math.max(slice.stallMs ?? 0, stallMs);
  }

  // Everything that happened in the last `ms` milliseconds.
  function last(ms) {
    const from = now() - ms;
    return slices.filter((slice) => slice.at + sliceMs > from).reduce(addInto, createSlice(from));
  }

  // One total for each of the last 60 minutes, oldest first. A quiet minute has no times.
  function byMinute(minutes = 60) {
    const end = Math.floor(now() / 60_000) * 60_000;
    const totals = Array.from({ length: minutes }, (_, index) => createSlice(end - (minutes - 1 - index) * 60_000));
    for (const slice of slices) {
      const position = minutes - 1 - (end - Math.floor(slice.at / 60_000) * 60_000) / 60_000;
      if (totals[position]) addInto(totals[position], slice);
    }
    return totals.map((total) => ({
      at: total.at, requests: total.requests, failed: total.failed, slow: total.slow, memoryMb: total.memoryMb,
      p95Ms: percentile(total.pages, 0.95),
    }));
  }

  return { addRequest, addQuery, setGauges, last, byMinute };
}

module.exports = { SLICE_MS, EDGES, createTimings, addTiming, percentile, createMeasurements };
