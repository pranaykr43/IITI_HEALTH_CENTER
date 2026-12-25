// Turns the monitor's numbers into words and chart shapes for the status page.
const { PAGE_LIMIT_MS } = require('../monitoring/targets');

const LABELS = { ok: 'Good', bad: 'Missed', unknown: 'No answer yet' };

function duration(ms) {
  if (ms === null || ms === undefined) return '–';
  if (ms < 1) return 'under 1 ms';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

// The next round number, so the scale is easy to read: 1, 2, 5, 10, 20, 50 ...
function roundUp(value) {
  const step = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 5, 10].map((factor) => factor * step).find((candidate) => candidate >= value);
}

function howLong(from, to) {
  const seconds = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  if (seconds < 60) return `${seconds} s`;
  return seconds < 3600 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

const describeTargets = (targets) => targets.map((target) => ({ ...target, label: target.alarm ? 'Alarm' : LABELS[target.state], tone: target.alarm ? 'bad' : target.state }));

function present(report, clinicTimeZone) {
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: clinicTimeZone, hour: '2-digit', minute: '2-digit' });
  const alarms = report.targets.filter((target) => target.alarm);
  const missed = report.targets.filter((target) => target.state === 'bad');
  const headline = alarms.length
    ? { state: 'bad', text: `Alarm: ${alarms.map((target) => target.problem.toLowerCase()).join(', ')}` }
    : missed.length ? { state: 'unknown', text: 'Checking a possible problem' } : { state: 'ok', text: 'No problems right now' };

  const { minutes } = report;
  const speedTop = roundUp(Math.max(PAGE_LIMIT_MS * 1.2, ...minutes.map((minute) => minute.p95Ms ?? 0)));
  const visitsTop = roundUp(Math.max(10, ...minutes.map((minute) => minute.requests)));
  // Each minute is one unit wide, and the plot is 100 high. Quiet minutes leave a gap in the line.
  const height = (value, top) => Number((100 - (value / top) * 100).toFixed(2));
  let line = '';
  minutes.forEach((minute, index) => {
    if (minute.p95Ms === null) return;
    const y = height(minute.p95Ms, speedTop);
    const joined = index > 0 && minutes[index - 1].p95Ms !== null;
    // "h0" draws a dot for a minute with quiet neighbours.
    line += joined ? `L${index + 0.5} ${y}` : `M${index + 0.5} ${y}h0`;
  });

  return {
    headline,
    targets: describeTargets(report.targets),
    quiet: report.hour.requests === 0,
    speed: { line, top: duration(speedTop), limitY: height(PAGE_LIMIT_MS, speedTop), limit: duration(PAGE_LIMIT_MS) },
    visits: {
      top: visitsTop,
      bars: minutes.map((minute, index) => ({
        x: index, good: height(minute.requests - minute.failed, visitsTop), all: height(minute.requests, visitsTop), hasFailed: minute.failed > 0,
      })).filter((_, index) => minutes[index].requests > 0),
    },
    axis: [clock.format(minutes[0].at), clock.format(minutes[Math.floor(minutes.length / 2)].at), 'Now'],
    minutes: minutes.map((minute) => ({ time: clock.format(minute.at), visits: minute.requests, failed: minute.failed, speed: duration(minute.p95Ms) })),
    pages: report.hour.pages.map((page) => ({
      ...page, route: page.route === 'other' ? 'Unknown addresses' : page.route, typical: duration(page.typicalMs), p95: duration(page.p95Ms), inDatabase: `${Math.round(page.queryShare * 100)}%`,
    })),
    queries: report.hour.queries.map((query) => ({ ...query, typical: duration(query.typicalMs), slowest: duration(query.slowestMs) })),
    incidents: report.incidents && report.incidents.map((incident) => ({
      ...incident,
      lasted: incident.endedAt ? `Lasted ${howLong(incident.raisedAt, incident.endedAt)}` : 'Still going on',
      topPage: incident.evidence.pages?.[0], topQuery: incident.evidence.queries?.[0],
      pageP95: duration(incident.evidence.pages?.[0]?.p95Ms),
      queryTotal: duration(incident.evidence.queries?.[0]?.totalMs), querySlowest: duration(incident.evidence.queries?.[0]?.slowestMs),
    })),
  };
}

module.exports = { present, describeTargets, duration, roundUp, howLong };
