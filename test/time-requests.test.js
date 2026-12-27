const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/http/app');
const { seedDemoData } = require('../src/seed');

// A Monday morning in the clinic, so the demo doctor (Monday to Friday, 9 to 17) is there all week.
const MONDAY = Date.parse('2027-03-01T03:00:00.000Z');
const cleanups = [];
test.afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function createClinic() {
  const clock = { now: MONDAY };
  const system = createApp({ config: { dbPath: ':memory:', nodeEnv: 'test', logLevel: 'silent', demoCopies: 0 }, now: () => clock.now });
  cleanups.push(() => system.close());
  seedDemoData({ db: system.db, config: system.config });
  const user = (email) => {
    const row = system.db.prepare('SELECT id, email, role FROM users WHERE email = ?').get(email);
    return { ...row, doctorId: system.db.prepare('SELECT id FROM doctors WHERE user_id = ?').get(row.id)?.id };
  };
  const other = system.auth.createUser({ email: 'other@health.local', name: 'Other Patient', password: 'Another-pass-123', role: 'patient' });
  const clinic = { system, clock, wishes: system.timeRequests, patient: user('patient@health.local'), doctor: user('doctor@health.local'), admin: user('admin@health.local'), other: { ...other, role: 'patient' } };
  let key = 0;
  clinic.ask = (wantedFor, actor = clinic.patient) => {
    key += 1;
    return clinic.wishes.askForVisit(actor, { phone: '9508532340', age: 19, symptoms: 'Sore throat', daysWithSymptoms: 1, doctorId: clinic.doctor.doctorId, wantedFor }, `wish-${key}`).appointment;
  };
  clinic.status = (id) => ({ ...system.db.prepare('SELECT status, scheduled_for AS at FROM appointments WHERE id = ?').get(id) });
  clinic.times = (options) => clinic.wishes.freeTimes(options)[0].days.flatMap((day) => day.times.map((time) => `${day.date}T${time}`));
  clinic.accept = (id) => clinic.wishes.accept(clinic.admin, id, clinic.wishes.find(id).wantedFor);
  return clinic;
}

test('a wished time books nothing until an administrator accepts it', () => {
  const clinic = createClinic();
  const { id } = clinic.ask('2027-03-02T10:30');
  assert.deepEqual(clinic.status(id), { status: 'requested', at: null });
  assert.throws(() => clinic.wishes.accept(clinic.patient, id, clinic.wishes.find(id).wantedFor), /Only administrators/);
  clinic.accept(id);
  assert.deepEqual(clinic.status(id), { status: 'confirmed', at: '2027-03-02T05:00:00.000Z' });
  assert.equal(clinic.wishes.find(id), null);
});

test('a time is offered to one patient only, and wrong times are refused', () => {
  const clinic = createClinic();
  assert.ok(clinic.times().includes('2027-03-02T10:30'));
  clinic.ask('2027-03-02T10:30');
  assert.ok(!clinic.times().includes('2027-03-02T10:30'));
  const count = () => clinic.system.db.prepare('SELECT COUNT(*) AS n FROM appointments').get().n;
  const before = count();
  assert.throws(() => clinic.ask('2027-03-02T10:30', clinic.other), /no longer free/);
  assert.throws(() => clinic.ask('2027-03-02T10:31', clinic.other), /slot boundary/);
  assert.throws(() => clinic.ask('2027-03-06T10:30', clinic.other), /not available on Saturday/);
  assert.throws(() => clinic.ask('2027-02-26T10:30', clinic.other), /in the past/);
  assert.throws(() => clinic.ask('2027-05-04T10:30', clinic.other), /next 14 days/);
  assert.equal(count(), before, 'a refused time leaves no half-made request');
});

test('moving keeps the old time until it is accepted, and everybody concerned is told', async () => {
  const clinic = createClinic();
  const { id } = clinic.ask('2027-03-02T10:30');
  clinic.accept(id);
  assert.throws(() => clinic.wishes.askToMove(clinic.other, id, '2027-03-05T09:00'), /permission|allowed|authori/i);
  clinic.wishes.askToMove(clinic.patient, id, '2027-03-05T09:00');
  assert.equal(clinic.status(id).at, '2027-03-02T05:00:00.000Z');
  clinic.wishes.declineMove(clinic.admin, id, clinic.wishes.find(id).wantedFor);
  assert.equal(clinic.status(id).at, '2027-03-02T05:00:00.000Z');
  clinic.wishes.askToMove(clinic.patient, id, '2027-03-05T09:15');
  clinic.accept(id);
  assert.equal(clinic.status(id).at, '2027-03-05T03:45:00.000Z');
  assert.ok(clinic.times().includes('2027-03-02T10:30'), 'the old time is free again');

  while (await clinic.system.appointments.processOutboxOnce({ now: () => MONDAY, adapter: { deliver: async (event) => { clinic.system.inbox.record(event); } } }));
  const titles = (person) => clinic.system.inbox.list(person.id).map((item) => item.title).sort();
  assert.deepEqual(titles(clinic.patient), ['Your appointment is booked', 'Your visit has a new time', 'Your visit stays at its old time']);
  assert.deepEqual(titles(clinic.doctor), ['A visit was moved', 'New appointment for you']);
  assert.deepEqual(titles(clinic.admin), ['A patient wants another time', 'A patient wants another time', 'New appointment request']);
});

test('an administrator accepts only the time they saw, and only while it is still free', () => {
  const clinic = createClinic();
  const { id } = clinic.ask('2027-03-02T10:30');
  clinic.accept(id);
  clinic.wishes.askToMove(clinic.patient, id, '2027-03-03T10:00');
  const seen = clinic.wishes.find(id).wantedFor;
  clinic.wishes.askToMove(clinic.patient, id, '2027-03-03T11:00');
  assert.throws(() => clinic.wishes.accept(clinic.admin, id, seen), /another time meanwhile/);
  // Somebody else gets the time from the scheduling desk first.
  const second = clinic.system.appointments.createAppointment(clinic.other, { phone: '9508532341', age: 20, symptoms: 'Cough', daysWithSymptoms: 1 }, 'desk').appointment;
  clinic.system.appointments.scheduleAppointment(clinic.admin, second.id, clinic.doctor.doctorId, '2027-03-03T11:00');
  assert.throws(() => clinic.accept(id), /already booked/);
  assert.equal(clinic.status(id).at, '2027-03-02T05:00:00.000Z', 'the visit is unchanged');
  assert.ok(clinic.wishes.find(id), 'the wish is still there to be declined');
});

test('wishes end with their visit, with time, and when there are too many', () => {
  const clinic = createClinic();
  const first = clinic.ask('2027-03-02T10:30');
  clinic.system.appointments.transitionAppointment(clinic.patient, first.id, 'cancelled');
  assert.ok(clinic.times().includes('2027-03-02T10:30'));
  for (const time of ['09:00', '09:15', '09:30']) clinic.ask(`2027-03-02T${time}`);
  assert.throws(() => clinic.ask('2027-03-02T09:45'), /already asked for 3 times/);
  clinic.clock.now = Date.parse('2027-03-03T03:00:00.000Z');
  assert.equal(clinic.wishes.all().size, 0);
});

test('the pages show the wish, and one click accepts it', async () => {
  const clinic = createClinic();
  const { id } = clinic.ask('2027-03-02T10:30');
  const { app } = clinic.system;
  const signIn = async (role) => {
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: `${role}@health.local`, password: 'ChangeMe123!' }).expect(200);
    const page = await agent.get('/dashboard').set('Accept', 'text/html').expect(200);
    return { agent, page: page.text, token: /name="_csrf" value="([^"]+)"/.exec(page.text)[1] };
  };
  const patient = await signIn('patient');
  assert.match(patient.page, /You asked for 2 Mar 2027, 10:30/);
  assert.doesNotMatch(patient.page, /Accept this time/);
  const wantedFor = '2027-03-02T05:00:00.000Z';
  await patient.agent.post(`/admin/appointments/${id}/accept-time`).type('form').send({ _csrf: patient.token, wantedFor }).expect(403);
  const admin = await signIn('admin');
  assert.match(admin.page, /Accept this time/);
  await admin.agent.post(`/admin/appointments/${id}/accept-time`).type('form').send({ wantedFor }).expect(403);
  await admin.agent.post(`/admin/appointments/${id}/accept-time`).set('Accept', 'text/html').type('form').send({ _csrf: admin.token, wantedFor }).expect(302);
  assert.equal(clinic.status(id).status, 'confirmed');
  clinic.wishes.askToMove(clinic.patient, id, '2027-03-04T09:00');
  assert.match((await admin.agent.get('/dashboard').set('Accept', 'text/html')).text, /Patients who want another time/);
});
