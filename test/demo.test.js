const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../src/http/app');
const { seedDemoData } = require('../src/seed');
const { loadConfig } = require('../src/config');

const PASSWORD = 'Real-Site-Password-1!';
const systems = new Set();
test.afterEach(() => { for (const system of systems) system.close(); systems.clear(); });

function createSystem({ demoCopies = 3, now, startLimit } = {}) {
  const system = createApp({
    config: { dbPath: ':memory:', nodeEnv: 'demo', logLevel: 'silent', demoPassword: PASSWORD, mfaEncryptionKey: crypto.randomBytes(32).toString('base64'), demoCopies, cookieSecure: false },
    rateLimitLimit: 5000, demo: { ...(now && { now }), ...(startLimit && { startLimit }) },
  });
  systems.add(system);
  seedDemoData({ db: system.db, config: system.config });
  return system;
}

const html = (agent, path) => agent.get(path).set('Accept', 'text/html');
const send = (agent, path, body = {}) => agent.post(path).set('Accept', 'text/html').type('form').send(body);
const csrf = (page) => page.text.match(/name="_csrf" value="([^"]+)"/)[1];

async function startDemo(system, role = 'patient') {
  const agent = request.agent(system.app);
  const response = await send(agent, '/demo/start', { role });
  assert.equal(response.status, 303);
  return { agent, response };
}

async function askForVisit(agent, symptoms = 'Sore throat') {
  const form = await html(agent, '/appointments/new');
  const key = form.text.match(/name="idempotencyKey" value="([^"]+)"/)[1];
  const response = await send(agent, '/appointments', { _csrf: csrf(form), idempotencyKey: key, phone: '9810012345', age: 21, symptoms, daysWithSymptoms: 2 });
  assert.equal(response.headers.location, '/dashboard', response.text);
}

test('a visitor can follow one visit through all three roles without an account', async () => {
  const system = createSystem();
  assert.match((await html(request(system.app), '/')).text, /action="\/demo\/start"/);
  const { agent, response } = await startDemo(system);
  assert.equal(response.headers.location, '/dashboard');
  assert.match(response.headers['set-cookie'].join(), /health_demo=[0-9a-f]{64};.*HttpOnly; SameSite=Lax/);
  assert.match((await html(agent, '/appointments/new')).text, />Sore throat and mild fever<\/textarea>/);
  await askForVisit(agent);

  const toDesk = await send(agent, '/demo/role', { role: 'admin' });
  const id = toDesk.headers.location.match(/^\/dashboard#slip-(.+)$/)[1];
  const desk = await html(agent, '/dashboard');
  assert.match(desk.text, /Step 2 of 4/);
  assert.match(desk.text, /Notifications are flowing/);
  assert.doesNotMatch(desk.text, /Sign out|Two-factor/i);
  // A doctor who is not the usual demo doctor: the visitor must still be able to finish the visit.
  const board = JSON.parse(desk.text.match(/data-slot-board="([^"]+)"/)[1].replaceAll('&#34;', '"'));
  const doctor = board.find((entry) => entry.name === 'Dr. Kavya Nair');
  const slot = doctor.days.flatMap((day) => day.slots).find((entry) => !entry.taken);
  const booked = await send(agent, `/admin/appointments/${id}/schedule`, { _csrf: csrf(desk), doctorId: doctor.id, scheduledFor: slot.value });
  assert.equal(booked.status, 302);

  await send(agent, '/demo/role', { role: 'doctor' });
  const schedule = await html(agent, '/dashboard');
  assert.match(schedule.text, /Dr\. Kavya Nair/);
  await send(agent, `/doctor/appointments/${id}/complete`, { _csrf: csrf(schedule), test: 'Throat swab', medicine: '', advice: 'Rest well' });

  await send(agent, '/demo/role', { role: 'patient' });
  const finished = await html(agent, '/dashboard');
  assert.match(finished.text, /Step 4 of 4/);
  assert.match(finished.text, /Rest well/);
  assert.equal(system.db.prepare('SELECT COUNT(*) AS count FROM appointments').get().count, 0, 'the real site is untouched');
});

test('visitors do not see each other, and leaving deletes the copy', async () => {
  const system = createSystem();
  const { agent: first } = await startDemo(system);
  const { agent: second } = await startDemo(system, 'admin');
  await askForVisit(first, 'Only the first visitor wrote this');
  assert.match((await html(first, '/dashboard')).text, /Only the first visitor wrote this/);
  assert.doesNotMatch((await second.get('/api/appointments')).text, /Only the first visitor/);
  assert.equal(system.demo.copies.count(), 2);

  assert.equal((await send(first, '/demo/leave')).headers.location, '/');
  assert.equal(system.demo.copies.count(), 1);
  assert.equal((await html(first, '/dashboard')).headers.location, '/login');
  assert.equal((await html(second, '/dashboard')).status, 200);
});

test('roles keep their limits inside a copy', async () => {
  const { agent } = await startDemo(createSystem());
  assert.equal((await html(agent, '/admin/accounts')).status, 403);
  assert.equal((await send(agent, '/appointments', { phone: '1' })).status, 403, 'a form without its secret is refused');
});

test('starting again keeps the open copy and only changes the role', async () => {
  const system = createSystem();
  const { agent } = await startDemo(system);
  await askForVisit(agent);
  assert.match((await send(agent, '/demo/start', { role: 'admin' })).headers.location, /^\/dashboard#slip-/);
  assert.equal(system.demo.copies.count(), 1);
});

test('a copy ends after an hour with an explanation', async () => {
  let clock = Date.now();
  const system = createSystem({ now: () => clock });
  const { agent } = await startDemo(system);
  clock += 59 * 60_000;
  assert.match((await html(agent, '/dashboard')).text, /deleted in 1 minute\./);
  clock += 61_000;
  const ended = await html(agent, '/dashboard');
  assert.equal(ended.headers.location, '/');
  assert.equal(system.demo.copies.count(), 0);
  assert.match((await html(agent, '/')).text, /Your demo has ended/);
});

test('when every copy is taken, only one that nobody uses makes room', async () => {
  let clock = Date.now();
  const system = createSystem({ demoCopies: 2, now: () => clock });
  const { agent: idle } = await startDemo(system);
  const { agent: busy } = await startDemo(system);
  const third = request.agent(system.app);
  assert.equal((await send(third, '/demo/start', { role: 'patient' })).headers.location, '/');
  assert.match((await html(third, '/')).text, /Every demo copy is in use/);

  clock += 11 * 60_000;
  await html(busy, '/dashboard');
  assert.equal((await send(third, '/demo/start', { role: 'patient' })).headers.location, '/dashboard');
  assert.equal((await html(busy, '/dashboard')).status, 200);
  assert.equal((await html(idle, '/dashboard')).headers.location, '/');
});

test('one visitor cannot fill the memory, and trying does not count as a failure of the site', async () => {
  const system = createSystem();
  const { agent } = await startDemo(system, 'patient');
  const token = csrf(await html(agent, '/appointments/new'));
  let last;
  for (let i = 0; i < 1500; i += 1) {
    last = await agent.post('/api/appointments').set('x-csrf-token', token).set('idempotency-key', crypto.randomUUID())
      .send({ phone: '9810012345', age: 21, symptoms: 'x'.repeat(2000), daysWithSymptoms: 2 });
    if (last.status !== 201) break;
  }
  assert.equal(last.status, 409, last.text);
  assert.equal(last.body.error, 'demo_full');
  assert.equal(system.metrics.errors, 0);
  assert.equal((await send(agent, '/demo/leave')).status, 303);
});

test('a demo cannot be started by another website or too often', async () => {
  const system = createSystem({ startLimit: 2 });
  const foreign = await request(system.app).post('/demo/start').set('Sec-Fetch-Site', 'cross-site').type('form').send({ role: 'admin' });
  assert.equal(foreign.headers.location, '/');
  assert.equal(system.demo.copies.count(), 0);
  await startDemo(system); await startDemo(system);
  const third = request.agent(system.app);
  assert.equal((await send(third, '/demo/start', { role: 'patient' })).headers.location, '/');
  assert.match((await html(third, '/')).text, /many demos in a short time/);
});

test('a real sign-in ends the demo, and the real account is what opens', async () => {
  const system = createSystem();
  const { agent } = await startDemo(system, 'admin');
  const signIn = await agent.post('/api/auth/login').send({ email: 'patient@health.local', password: PASSWORD });
  assert.equal(signIn.status, 200);
  const page = await html(agent, '/dashboard');
  assert.match(page.text, /Demo Patient/);
  assert.doesNotMatch(page.text, /class="demo-bar"/);
});

test('the demo is off for a real clinic', async () => {
  const system = createSystem({ demoCopies: 0 });
  assert.doesNotMatch((await html(request(system.app), '/')).text, /\/demo\/start/);
  assert.equal((await request(system.app).post('/demo/start')).status, 404);
  assert.throws(() => loadConfig({ nodeEnv: 'test', demoCopies: 51 }), /DEMO_COPIES/);
  const production = loadConfig({ nodeEnv: 'production', dbPath: ':memory:', cookieSecure: true, demoMode: true, trustProxyHops: 1, publicBaseUrl: 'https://clinic.example', mfaEncryptionKey: crypto.randomBytes(32).toString('base64') });
  assert.equal(production.demoCopies, 0);
});
