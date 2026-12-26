// The program behind a practice outage. It opens the practice clinic in a thread of its own, sends
// it invented visitors, and reports what happens. It talks only to the website that started it.
const http = require('node:http');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

// The desk rests `deskRest` times as long as its page took. This limits the work.
const { program, deskRest = 2.5, ...settings } = JSON.parse(process.argv[2]);
const EVERY_MS = 400; // a new visitor
const DESK_EVERY_MS = 3_200; // the desk opens its page again
const REPORT_MS = 400;
const GIVE_UP_MS = 15_000;
const MAX_INSIDE = 40;
const PROGRAM_REST_MS = 5;
const BROWSER = 'browser';
const ONE_TIME = /name="idempotencyKey" value="[^"]*"/g; // new on every page
const VISITS = [['patient', '/dashboard'], ['patient', '/appointments/new'], ['doctor', '/dashboard']];

const started = performance.now();
const clock = () => Math.round(performance.now() - started);
const clinic = new Worker(path.join(__dirname, 'clinic.js'), { workerData: { ...settings, folder: path.join(__dirname, '..', '..') } });
const agent = new http.Agent({ keepAlive: true, maxSockets: MAX_INSIDE });
const inside = new Map(); // visitors who are waiting for a page
let finished = [];
let count = 0;
let deskFrom = 0;
let port = null;

function visit(role, address, agentName = BROWSER, after = null) {
  if (inside.size >= MAX_INSIDE) return;
  count += 1;
  const id = count;
  const from = clock();
  inside.set(id, { id, role, from, ...(agentName === BROWSER ? {} : { program: agentName }) });
  const leave = (ok) => {
    if (!inside.delete(id)) return;
    const ms = clock() - from;
    finished.push({ id, role, from, ms, ok, ...(agentName === BROWSER ? {} : { program: agentName }) });
    if (after) return setTimeout(after, PROGRAM_REST_MS);
    if (role === 'admin') deskFrom = clock() + Math.max(DESK_EVERY_MS - ms, ms * deskRest);
    return undefined;
  };
  const request = http.get({ host: '127.0.0.1', port, path: address, agent, timeout: GIVE_UP_MS, headers: { 'x-practice-role': role, accept: 'text/html', 'user-agent': agentName } }, (response) => {
    response.resume();
    response.on('end', () => leave(response.statusCode === 200));
    response.on('error', () => leave(false));
  });
  request.on('timeout', () => request.destroy());
  request.on('error', () => leave(false));
}

// A program does not read. It asks again as soon as it has its answer.
function startProgram() {
  const again = () => visit(program.role, program.path, program.name, again);
  for (let index = 0; index < program.atOnce; index += 1) again();
}

// Opens every page twice, from the release and from the release with a repair, and compares them.
async function compare() {
  const open = (role, address, original) => fetch(`http://127.0.0.1:${port}${address}`, {
    headers: { 'x-practice-role': role, accept: 'text/html', ...(original ? { 'x-practice-compare': '1' } : {}) },
  }).then(async (response) => `${response.status} ${(await response.text()).replace(ONE_TIME, '')}`);
  const pages = [];
  for (const [role, address] of [...VISITS, ['admin', '/dashboard'], ['admin', '/admin/audit']]) {
    let same = false;
    // More than one try, because the clock moves on between two pages.
    for (let round = 0; round < 3 && !same; round += 1) same = await open(role, address, true) === await open(role, address, false);
    pages.push({ role, address, same });
  }
  send({ type: 'compared', pages });
}

function send(message) {
  if (process.connected) process.send({ at: clock(), ...message });
}

clinic.on('message', (message) => {
  if (message.type === 'open') {
    port = message.port;
    deskFrom = clock() + 1_000;
    setInterval(() => {
      const deskInside = [...inside.values()].some((visitor) => visitor.role === 'admin' && !visitor.program);
      if (!deskInside && clock() >= deskFrom) return visit('admin', '/dashboard');
      return visit(...VISITS[count % VISITS.length]);
    }, EVERY_MS);
    setInterval(() => {
      send({ type: 'visits', finished, inside: [...inside.values()] });
      finished = [];
    }, REPORT_MS);
  }
  if (message.type === 'released' && message.state === 'broken' && program) setTimeout(startProgram, program.afterMs);
  send(message);
});
clinic.on('error', (error) => { console.error(error); process.exit(1); });

process.on('message', (message) => {
  if (message.compare) compare().catch((error) => { console.error(error); process.exit(1); });
  else clinic.postMessage(message);
});
// The website stopped or restarted.
process.on('disconnect', () => process.exit(0));
