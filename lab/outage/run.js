// The program behind a practice outage. It opens the practice clinic in a thread of its own, sends
// it invented visitors, and reports what happens. It talks only to the website that started it.
const http = require('node:http');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const settings = JSON.parse(process.argv[2]);
const EVERY_MS = 400; // a new visitor
const DESK_EVERY_MS = 3_200; // the desk opens its page again
const DESK_REST = 2.5; // the desk rests this many times as long as its page took. This limits the work
const REPORT_MS = 400;
const GIVE_UP_MS = 15_000;
const MAX_INSIDE = 40;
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

function visit(role, address) {
  if (inside.size >= MAX_INSIDE) return;
  count += 1;
  const id = count;
  const from = clock();
  inside.set(id, { id, role, from });
  const leave = (ok) => {
    if (!inside.delete(id)) return;
    const ms = clock() - from;
    finished.push({ id, role, from, ms, ok });
    if (role === 'admin') deskFrom = clock() + Math.max(DESK_EVERY_MS - ms, ms * DESK_REST);
  };
  const request = http.get({ host: '127.0.0.1', port, path: address, agent, timeout: GIVE_UP_MS, headers: { 'x-practice-role': role, accept: 'text/html' } }, (response) => {
    response.resume();
    response.on('end', () => leave(response.statusCode === 200));
    response.on('error', () => leave(false));
  });
  request.on('timeout', () => request.destroy());
  request.on('error', () => leave(false));
}

function send(message) {
  if (process.connected) process.send({ at: clock(), ...message });
}

clinic.on('message', (message) => {
  if (message.type === 'open') {
    port = message.port;
    deskFrom = clock() + 1_000;
    setInterval(() => {
      const deskInside = [...inside.values()].some((visitor) => visitor.role === 'admin');
      if (!deskInside && clock() >= deskFrom) return visit('admin', '/dashboard');
      return visit(...VISITS[count % VISITS.length]);
    }, EVERY_MS);
    setInterval(() => {
      send({ type: 'visits', finished, inside: [...inside.values()] });
      finished = [];
    }, REPORT_MS);
  }
  send(message);
});
clinic.on('error', (error) => { console.error(error); process.exit(1); });

process.on('message', (message) => clinic.postMessage(message));
// The website stopped or restarted.
process.on('disconnect', () => process.exit(0));
