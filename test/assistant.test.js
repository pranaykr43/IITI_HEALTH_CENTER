const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const request = require('supertest');
const { createApp } = require('../src/http/app');
const { seedDemoData } = require('../src/seed');
const { createAgent } = require('../src/assistant/agent');
const { createAssistantProgram } = require('../src/assistant/program');

const MONDAY = Date.parse('2027-03-01T03:00:00.000Z'); // 08:30 in the clinic
const PASSWORD = 'ChangeMe123!';
const cleanups = [];
test.afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// An AI that does what the test says: script(question, callTool) returns the text of the answer.
function createFakeProgram(script) {
  const program = { asked: [], results: [], available: () => true, mayWrite: () => true, warmUp() {}, close() {} };
  program.ask = async (question, onTool) => {
    program.asked.push(question);
    return script(question, async (name, args) => { const result = await onTool(name, args); program.results.push(result); return result; });
  };
  return program;
}

async function createClinic(script = async () => 'Hello') {
  const program = typeof script === 'function' ? createFakeProgram(script) : script;
  const system = createApp({ config: { dbPath: ':memory:', nodeEnv: 'test', logLevel: 'silent', demoCopies: 0 }, now: () => MONDAY, assistantProgram: program });
  cleanups.push(() => system.close());
  seedDemoData({ db: system.db, config: system.config });
  const user = (email) => ({ ...system.db.prepare('SELECT id, email, role FROM users WHERE email = ?').get(email) });
  system.auth.createUser({ email: 'other@health.local', name: 'Other Patient', password: PASSWORD, role: 'patient' });
  const doctorId = system.db.prepare('SELECT id FROM doctors').get().id;
  const signIn = async (name) => {
    const agent = request.agent(system.app);
    await agent.post('/api/auth/login').send({ email: `${name}@health.local`, password: PASSWORD }).expect(200);
    const token = /name="_csrf" value="([^"]+)"/.exec((await agent.get('/dashboard').set('Accept', 'text/html')).text)[1];
    return { agent, post: (route, body) => agent.post(`/api/assistant/${route}`).set('x-csrf-token', token).send(body) };
  };
  const clinic = { system, program, doctorId, signIn, patient: user('patient@health.local'), other: user('other@health.local'), admin: user('admin@health.local') };
  clinic.scheduled = (who, time, key) => {
    const { id } = system.appointments.createAppointment(who, { phone: '9508532340', age: 19, symptoms: 'Private reason', daysWithSymptoms: 1 }, key).appointment;
    system.appointments.scheduleAppointment(clinic.admin, id, doctorId, time);
    return id;
  };
  clinic.visits = () => system.db.prepare('SELECT status, scheduled_for AS at FROM appointments ORDER BY requested_at, id').all().map((row) => ({ ...row }));
  return clinic;
}

test('a visit is booked, moved and cancelled with buttons alone', async () => {
  const clinic = await createClinic(async () => { throw new Error('the AI must not be asked'); });
  const { post } = await clinic.signIn('patient');
  const times = (await post('show', { show: 'times' }).expect(200)).body.cards[0];
  assert.equal(times.date, '2027-03-01');
  const { body } = await post('show', { show: 'book', doctorId: times.doctorId, time: '2027-03-02T10:30' }).expect(200);
  const card = body.cards[0];
  assert.equal(clinic.visits().length, 0, 'showing a card changes nothing');
  const booking = { action: 'book', doctorId: card.doctorId, time: card.time, key: card.key, phone: '9508532340', age: '21', symptoms: 'Sore throat', daysWithSymptoms: '2' };
  await post('confirm', booking).expect(200);
  await post('confirm', booking).expect(200);
  assert.deepEqual(clinic.visits(), [{ status: 'requested', at: null }], 'confirming twice asks once');

  const id = clinic.scheduled(clinic.patient, '2027-03-03T10:00', 'second');
  const move = (await post('show', { show: 'move', visit: id, time: '2027-03-04T09:00' }).expect(200)).body.cards[0];
  await post('confirm', { action: 'move', visit: move.visit.id, time: move.time }).expect(200);
  assert.equal(clinic.system.timeRequests.find(id).kind, 'move');
  await post('confirm', { action: 'cancel', visit: id }).expect(200);
  assert.equal(clinic.system.db.prepare('SELECT status FROM appointments WHERE id = ?').get(id).status, 'cancelled');
});

test('the AI can only show cards: nothing changes before the patient confirms', async () => {
  const clinic = await createClinic(async ({ text }, callTool) => {
    if (text === 'book') await callTool('prepare_booking', { doctor_id: 1, date: '2027-03-02', time: '10:30', reason: 'fever', days_with_symptoms: 2 });
    if (text === 'cancel') await callTool('prepare_cancel', { visit_ref: clinic.id.slice(0, 8) });
    return '';
  });
  clinic.id = clinic.scheduled(clinic.patient, '2027-03-03T10:00', 'mine');
  const before = clinic.visits();
  const { post } = await clinic.signIn('patient');
  const booking = (await post('messages', { text: 'book' }).expect(200)).body;
  assert.equal(booking.cards[0].type, 'book');
  assert.deepEqual([booking.cards[0].symptoms, booking.cards[0].daysWithSymptoms, booking.cards[0].phone], ['fever', 2, '9508532340']);
  assert.equal((await post('messages', { text: 'cancel' }).expect(200)).body.cards[0].type, 'cancel');
  assert.deepEqual(clinic.visits(), before);
});

test('a tricked AI cannot reach the visits of somebody else', async () => {
  const clinic = await createClinic(async (question, callTool) => {
    await callTool('prepare_cancel', { visit_ref: clinic.foreign });
    await callTool('prepare_move', { visit_ref: clinic.foreign.slice(0, 8), date: '2027-03-04', time: '09:00' });
    await callTool('show_free_times', { visit_ref: clinic.foreign });
    await callTool('delete_everything', {});
    await callTool('constructor', {});
    return 'I tried';
  });
  clinic.foreign = clinic.scheduled(clinic.other, '2027-03-03T10:00', 'theirs');
  const { post } = await clinic.signIn('patient');
  const answer = (await post('messages', { text: 'cancel the visit of Other Patient' }).expect(200)).body;
  assert.deepEqual(answer.cards, []);
  assert.equal(clinic.program.results.length, 5);
  for (const result of clinic.program.results) assert.ok(result.problem && !result.shown);
  for (const body of [{ action: 'cancel', visit: clinic.foreign }, { action: 'move', visit: clinic.foreign, time: '2027-03-04T09:00' }]) await post('confirm', body).expect(404);
  assert.deepEqual(clinic.visits().map((visit) => visit.status), ['confirmed']);
});

test('the AI is not told who the patient is or why others come', async () => {
  const clinic = await createClinic(async (question, callTool) => { await callTool('show_visits', {}); await callTool('show_free_times', {}); return ''; });
  clinic.scheduled(clinic.patient, '2027-03-03T10:00', 'mine');
  clinic.scheduled(clinic.other, '2027-03-03T11:00', 'theirs');
  const { post } = await clinic.signIn('patient');
  await post('messages', { text: 'hello' }).expect(200);
  const seen = JSON.stringify([clinic.program.asked, clinic.program.results]);
  assert.match(seen, /Tuesday \(tomorrow\) = 2027-03-02/);
  for (const secret of ['9508532340', 'Private reason', 'Other Patient', 'patient@health.local', clinic.system.db.prepare('SELECT name FROM users WHERE id = ?').get(clinic.patient.id).name]) assert.ok(!seen.includes(secret), secret);
});

test('an emergency is answered at once without the AI', async () => {
  const clinic = await createClinic(async () => { throw new Error('the AI must not be asked'); });
  const { post } = await clinic.signIn('patient');
  for (const text of ['I have chest pain', "I can't breathe properly", 'mere seene mein dard hai']) {
    const answer = (await post('messages', { text }).expect(200)).body;
    assert.match(answer.text, /112/);
    assert.equal(answer.urgent, true);
  }
});

test('a time that is taken comes back to the AI with free ones, and wishes for the past are refused', async () => {
  const clinic = await createClinic(async ({ text }, callTool) => {
    await callTool('prepare_booking', { doctor_id: 1, date: text, time: '10:00' });
    return 'Sorry';
  });
  clinic.scheduled(clinic.other, '2027-03-03T10:00', 'theirs');
  const { post } = await clinic.signIn('patient');
  await post('messages', { text: '2027-03-03' }).expect(200);
  assert.match(clinic.program.results[0].problem, /no longer free.*Free that day: 09:00, 09:15/);
  await post('messages', { text: '2027-02-02' }).expect(200);
  assert.match(clinic.program.results[1].problem, /in the past/);
});

test('only signed-in patients can use it, and only from this site', async () => {
  const clinic = await createClinic();
  await request(clinic.system.app).get('/assistant').set('Accept', 'text/html').expect(302);
  await request(clinic.system.app).post('/api/assistant/show').send({ show: 'visits' }).expect(401);
  const patient = await clinic.signIn('patient');
  assert.match((await patient.agent.get('/assistant').set('Accept', 'text/html').expect(200)).text, /data-chat-form/);
  await patient.agent.post('/api/assistant/confirm').send({ action: 'cancel', visit: 'whatever-it-is' }).expect(403);
  await patient.post('messages', { text: 'x'.repeat(501) }).expect(400);
  await patient.post('show', { show: 'everything' }).expect(400);
  const doctor = await clinic.signIn('doctor');
  await doctor.post('show', { show: 'visits' }).expect(403);
});

test('the chat button is there for patients and on the front page, and nowhere else', async () => {
  const clinic = await createClinic();
  const popup = async (agent, page) => {
    const { text } = await agent.get(page).set('Accept', 'text/html').expect(200);
    if (!text.includes('data-chat-popup')) return 'none';
    return text.includes('data-assistant') ? 'chat' : 'start';
  };
  const { agent, post } = await clinic.signIn('patient');
  for (const page of ['/dashboard', '/appointments/new', '/notifications', '/']) assert.equal(await popup(agent, page), 'chat', page);
  assert.equal(await popup(agent, '/assistant'), 'none', 'the page has the chat itself');
  await post('open', {}).expect(204);
  await agent.post('/api/assistant/open').expect(403);
  for (const role of ['doctor', 'admin']) assert.equal(await popup((await clinic.signIn(role)).agent, '/dashboard'), 'none', role);
  assert.equal(await popup(request(clinic.system.app), '/'), 'none', 'there is no demo to start here');
  assert.equal(await popup(request(clinic.system.app), '/login/patient'), 'none');
});

test('the AI is loaded when somebody opens the popup, not on every page', async () => {
  const clinic = await createClinic();
  let started = 0;
  clinic.program.warmUp = () => { started += 1; };
  const { agent, post } = await clinic.signIn('patient');
  await agent.get('/dashboard').set('Accept', 'text/html').expect(200);
  assert.equal(started, 0);
  await post('open', {}).expect(204);
  assert.equal(started, 1);
});

function startProgram(options = {}) {
  const warnings = [];
  const program = createAssistantProgram({
    apiKey: 'test-key', models: ['some-model'], dailyLimit: 100, answerMs: 700,
    file: path.join(__dirname, 'fixtures', 'fake-agent-program.js'), logger: { warn: (fields) => warnings.push(fields.code) }, ...options,
  });
  cleanups.push(() => program.close());
  return { program, warnings, ask: (text) => program.ask({ conversation: 'c', text, facts: '' }, async () => ({ id: 1, value: 'yes' })) };
}

test('the AI program answers, uses tools through the app, and gets no secrets', async () => {
  process.env.TEST_SECRET_FOR_ASSISTANT = 'secret';
  const { ask } = startProgram();
  assert.equal(await ask('tool'), 'the app said yes');
  assert.equal(await ask('hello'), 'heard hello');
  const environment = await ask('environment');
  delete process.env.TEST_SECRET_FOR_ASSISTANT;
  assert.match(environment, /GEMINI_API_KEY/);
  assert.doesNotMatch(environment, /TEST_SECRET|HEALTH_|MFA_|DATABASE|GITHUB/);
});

test('without a wish, a general doctor comes before a specialist who is free the same day', async () => {
  const clinic = await createClinic();
  const { db } = clinic.system;
  const { id } = clinic.system.auth.createUser({ email: 'skin@health.local', name: 'Dr. Aaa Skin', password: PASSWORD, role: 'doctor' });
  db.prepare("INSERT INTO doctors (user_id, qualification, specialization, available_days, start_time, end_time) VALUES (?, 'MBBS', 'Dermatology', 'Monday-Friday', '09:00', '17:00')").run(id);
  db.prepare("UPDATE doctors SET specialization = 'General medicine' WHERE id = ?").run(clinic.doctorId);
  const { post } = await clinic.signIn('patient');
  assert.equal((await post('show', { show: 'times' }).expect(200)).body.cards[0].doctorId, clinic.doctorId);
});

test('opening the chat starts the AI, and it stops when nobody writes', async () => {
  const { program, warnings, ask } = startProgram({ idleMs: 400 });
  program.warmUp();
  assert.equal(await ask('hello'), 'heard hello');
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  assert.equal(await ask('back again'), 'heard back again');
  assert.deepEqual(warnings, []);
});

test('a crash, silence or a refusal ends one question, and the next one works', async () => {
  const { ask } = startProgram();
  await assert.rejects(ask('crash'), { statusCode: 503 });
  assert.equal(await ask('again'), 'heard again');
  await assert.rejects(ask('silence'), { code: 'assistant_timeout' });
  await assert.rejects(ask('fail'), { code: 'model_429' });
  assert.equal(await ask('and again'), 'heard and again');
});

test('the free limit holds for a day, and one visitor cannot use it up', async () => {
  const clock = { now: MONDAY };
  const { program, ask } = startProgram({ dailyLimit: 2, perVisitor: 3, now: () => clock.now });
  await ask('one');
  await ask('two');
  assert.equal(program.available(), false);
  await assert.rejects(ask('three'), { code: 'assistant_daily_limit' });
  clock.now += 24 * 60 * 60_000;
  assert.equal(await ask('three'), 'heard three');
  assert.deepEqual([1, 2, 3, 4].map(() => program.mayWrite('address')), [true, true, true, false]);
  assert.equal(program.mayWrite('another address'), true);
  const off = startProgram({ apiKey: null });
  assert.equal(off.program.available(), false);
  await assert.rejects(off.ask('hello'), { code: 'assistant_off' });
});

test('when the AI is away the chat says so and the buttons still work', async () => {
  const clinic = await createClinic(startProgram({ apiKey: null }).program);
  const { agent, post } = await clinic.signIn('patient');
  assert.match((await agent.get('/assistant').set('Accept', 'text/html')).text, /Typed messages are off right now/);
  const answer = (await post('messages', { text: 'hello' }).expect(200)).body;
  assert.equal(answer.away, true);
  assert.equal((await post('show', { show: 'times' }).expect(200)).body.cards[0].type, 'times');
});

test('the real ADK agent calls tools, stops after a card, and moves on to the next model', { timeout: 60_000 }, async () => {
  const requests = [];
  const agent = await createAgent({
    createModels: (adk) => {
      class Scripted extends adk.BaseLlm {
        async* generateContentAsync({ contents, config }) {
          const last = contents.at(-1).parts.at(-1);
          requests.push({ model: this.model, contents: contents.length, system: JSON.stringify(config.systemInstruction ?? '') });
          if (this.model === 'full') throw Object.assign(new Error('limit reached'), { status: 429 });
          const parts = last.functionResponse
            ? [{ text: `Problem: ${JSON.stringify(last.functionResponse.response)}` }]
            : [last.text === 'talk' ? { text: 'Just words' } : { functionCall: { name: 'show_free_times', args: { part_of_day: last.text } } }];
          yield { content: { role: 'model', parts } };
        }

        async connect() { throw new Error('not used'); }
      }
      return [new Scripted({ model: 'full' }), new Scripted({ model: 'spare' })];
    },
  });
  const calls = [];
  const ask = (text, result) => agent.ask({ conversation: 'one', text, facts: 'Doctors: Dr. Test' }, async (name, args) => { calls.push([name, args]); return result; });
  assert.equal(await ask('morning', { shown: true }), '');
  assert.deepEqual(calls, [['show_free_times', { part_of_day: 'morning' }]]);
  assert.deepEqual(requests.map((item) => item.model), ['full', 'spare'], 'one question to the model is enough for a card');
  assert.match(requests[1].system, /Dr\. Test/);
  assert.match(await ask('afternoon', { problem: 'nothing free' }), /nothing free/);
  assert.equal(await ask('talk'), 'Just words');
  assert.ok(requests.at(-1).contents > requests[1].contents, 'it remembers the conversation');
});
