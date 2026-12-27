const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/http/app');
const { loadConfig } = require('../src/config');
const { seedDemoData } = require('../src/seed');
const { createEventBus, createDirectBus } = require('../src/events/bus');
const { createNotificationWorker } = require('../src/workers/notification-worker');

const PASSWORD = 'ChangeMe123!';
const cleanups = [];
test.afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function createClinic() {
  const system = createApp({ config: { dbPath: ':memory:', nodeEnv: 'test', logLevel: 'silent' } });
  cleanups.push(() => system.close());
  seedDemoData({ db: system.db, config: system.config });
  const user = (role) => {
    const row = system.db.prepare('SELECT id, email, role FROM users WHERE email = ?').get(`${role}@health.local`);
    return { ...row, doctorId: system.db.prepare('SELECT id FROM doctors WHERE user_id = ?').get(row.id)?.id };
  };
  const clinic = { system, inbox: system.inbox, patient: user('patient'), doctor: user('doctor'), admin: user('admin') };
  clinic.book = (key = 'inbox-test-1') => system.appointments.createAppointment(clinic.patient, { phone: '9508532340', age: 19, symptoms: 'Very private symptom', daysWithSymptoms: 1 }, key).appointment;
  clinic.schedule = (id) => system.appointments.scheduleAppointment(clinic.admin, id, clinic.doctor.doctorId, '2030-01-01T10:00');
  clinic.send = async (adapter = { deliver: async (event) => { clinic.inbox.record(event); } }) => {
    while (await system.appointments.processOutboxOnce({ adapter }));
  };
  clinic.titles = (person) => clinic.inbox.list(person.id).map((item) => item.title);
  return clinic;
}

test('each change reaches the people it is for, and nobody hears about their own action', async () => {
  const clinic = createClinic();
  const { patient, doctor, admin } = clinic;
  const { id } = clinic.book();
  await clinic.send();
  assert.deepEqual([clinic.titles(patient), clinic.titles(doctor), clinic.titles(admin)], [[], [], ['New appointment request']]);

  clinic.schedule(id);
  await clinic.send();
  assert.deepEqual(clinic.titles(patient), ['Your appointment is booked']);
  assert.deepEqual(clinic.titles(doctor), ['New appointment for you']);
  assert.equal(clinic.titles(admin).length, 1);
  assert.match(clinic.inbox.list(patient.id)[0].text, /^With .+, .*2030/);

  clinic.system.appointments.completeAppointment(doctor, id, { medicine: 'Secret medicine' });
  await clinic.send();
  assert.equal(clinic.titles(patient)[0], 'Your visit is recorded');
  assert.equal(clinic.titles(doctor).length, 1);
  for (const person of [patient, doctor, admin]) assert.doesNotMatch(JSON.stringify(clinic.inbox.list(person.id)), /private symptom|Secret medicine|9508532340/);
});

test('a cancelled visit is news for the other side only', async () => {
  const clinic = createClinic();
  const { id } = clinic.book();
  clinic.schedule(id);
  await clinic.send();
  clinic.system.appointments.transitionAppointment(clinic.patient, id, 'cancelled');
  await clinic.send();
  assert.equal(clinic.titles(clinic.doctor)[0], 'Appointment cancelled');
  assert.deepEqual(clinic.titles(clinic.patient), ['Your appointment is booked']);
});

test('an event that arrives twice makes one message, and an event about nothing makes none', async () => {
  const clinic = createClinic();
  clinic.book();
  const events = [];
  await clinic.send({ deliver: async (event) => { events.push(event); } });
  assert.equal(clinic.inbox.record(events[0]), 1);
  assert.equal(clinic.inbox.record(events[0]), 0);
  assert.equal(clinic.inbox.record({ ...events[0], eventId: 'other', aggregateId: 'gone' }), 0);
  assert.equal(clinic.inbox.record({ ...events[0], eventId: 'other', eventType: 'constructor' }), 0);
  assert.equal(clinic.titles(clinic.admin).length, 1);
});

test('events written by the previous version still reach people', async () => {
  const clinic = createClinic();
  clinic.book();
  clinic.system.db.exec("UPDATE outbox_events SET payload_json = json_remove(payload_json, '$.actorId')");
  await clinic.send();
  assert.equal(clinic.inbox.unreadCount(clinic.admin.id), 1);
});

test('the bell shows the number, and marking as read needs the form token and touches only your own', async () => {
  const clinic = createClinic();
  clinic.schedule(clinic.book().id);
  await clinic.send();
  const { app } = clinic.system;
  await request(app).get('/notifications').set('Accept', 'text/html').expect(302).expect('Location', '/login');
  await request(app).get('/api/notifications/unread').expect(401);

  const patient = request.agent(app);
  await patient.post('/api/auth/login').send({ email: 'patient@health.local', password: PASSWORD }).expect(200);
  const page = await patient.get('/notifications').set('Accept', 'text/html').expect(200);
  assert.match(page.text, /data-bell-count>1</);
  assert.match(page.text, /Your appointment is booked/);
  assert.doesNotMatch(page.text, /New appointment for you/);
  assert.deepEqual((await patient.get('/api/notifications/unread')).body, { unread: 1 });

  await patient.post('/notifications/read').set('Accept', 'application/json').expect(403);
  const token = /name="_csrf" value="([^"]+)"/.exec(page.text)[1];
  await patient.post('/notifications/read').type('form').send({ _csrf: token }).set('Accept', 'text/html').expect(302);
  assert.deepEqual((await patient.get('/api/notifications/unread')).body, { unread: 0 });
  assert.match((await patient.get('/dashboard').set('Accept', 'text/html')).text, /data-bell-count hidden>/);
  assert.equal(clinic.inbox.unreadCount(clinic.doctor.id), 1);
});

test('while the carrier is away events wait without using up their attempts, and then go out', async () => {
  const clinic = createClinic();
  clinic.book();
  let ready = false;
  const bus = createDirectBus();
  bus.start(async (event) => { clinic.inbox.record(event); });
  const worker = createNotificationWorker({
    appointments: clinic.system.appointments, adapter: bus, ready: () => ready, pollIntervalMs: 5,
    processOptions: { workerName: 'inbox-test' },
  });
  worker.start();
  try {
    await new Promise((resolve) => { setTimeout(resolve, 120); });
    const waiting = clinic.system.db.prepare('SELECT status, attempts FROM outbox_events').get();
    assert.deepEqual({ ...waiting }, { status: 'pending', attempts: 0 });
    assert.equal(clinic.system.appointments.getOutboxMetrics().workerName, 'inbox-test', 'the worker still says it is alive');
    ready = true;
    for (let i = 0; i < 100 && !clinic.inbox.unreadCount(clinic.admin.id); i += 1) await new Promise((resolve) => { setTimeout(resolve, 10); });
    assert.equal(clinic.inbox.unreadCount(clinic.admin.id), 1);
  } finally { await worker.stop(); }
});

test('Redis and Kafka that cannot be reached say so, refuse events, and stop quickly', { timeout: 20_000 }, async () => {
  const warnings = [];
  const logger = { info() {}, error() {}, warn: (fields, text) => warnings.push(text) };
  const settings = { redisUrl: 'redis://127.0.0.1:1', kafkaBrokers: ['127.0.0.1:1'], logger };
  await Promise.all(['redis', 'kafka'].map(async (eventBus) => {
    const bus = createEventBus({ ...settings, eventBus });
    assert.equal(bus.name, eventBus);
    bus.start(async () => {});
    await new Promise((resolve) => { setTimeout(resolve, 2_500); });
    assert.equal(bus.ready(), false);
    await assert.rejects(bus.deliver({ eventId: 'e', eventType: 'appointment.requested', aggregateId: 'a', payload: {} }));
    await bus.stop();
  }));
  assert.equal(warnings.filter((text) => /Redis cannot be reached/.test(text)).length, 1);
  assert.equal(warnings.filter((text) => /Kafka cannot be reached/.test(text)).length, 1);
});

test('settings for the carrier are checked at the start', () => {
  const base = { nodeEnv: 'test', dbPath: ':memory:' };
  assert.equal(loadConfig(base).eventBus, 'direct');
  assert.throws(() => loadConfig({ ...base, eventBus: 'pigeon' }), /EVENT_BUS/);
  assert.throws(() => loadConfig({ ...base, eventBus: 'redis', redisUrl: 'http://redis' }), /REDIS_URL/);
  assert.throws(() => loadConfig({ ...base, eventBus: 'kafka', kafkaBrokers: ['kafka'] }), /KAFKA_BROKERS/);
});
