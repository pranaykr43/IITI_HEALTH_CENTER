// The same rules for every carrier, tested with the real program.
// Skipped unless scripts/carrier-check.js started one: npm run carrier -- redis|kafka
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createRedisBus } = require('../src/events/redis-bus');
const { createKafkaBus } = require('../src/events/kafka-bus');

const carrier = process.env.TEST_CARRIER;
const options = { skip: !carrier && 'needs a running Redis or Kafka', timeout: 60_000 };
const errors = [];
const logger = { info() {}, warn() {}, error: (fields, text) => errors.push(text) };

function createBus(name) {
  return carrier === 'redis'
    ? createRedisBus({ url: 'redis://127.0.0.1:6379', logger, stream: name, group: name, retryAfterMs: 300, maxTries: 3 })
    : createKafkaBus({ brokers: ['localhost:9092'], logger, topic: name, group: name, retryAfterMs: 50, maxTries: 3 });
}
const event = (number, aggregateId = 'visit') => ({ eventId: `event-${number}`, eventType: 'appointment.requested', aggregateId, payload: { number } });
async function until(check, what, ms = 25_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`${what} took longer than ${ms / 1000} s`);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}
const ids = (events) => events.map((item) => item.eventId);

test('events of one appointment arrive once and in order', options, async () => {
  const bus = createBus(`test-order-${crypto.randomUUID()}`);
  const got = [];
  bus.start(async (item) => { got.push(item); });
  try {
    await until(bus.ready, 'connecting');
    const sent = Array.from({ length: 30 }, (_, number) => event(number));
    for (const item of sent) await bus.deliver(item);
    await until(() => got.length >= sent.length, 'receiving');
    assert.deepEqual(got, sent);
  } finally { await bus.stop(); }
});

test('a failed event is tried again, and a hopeless one is put aside so the rest can go on', options, async () => {
  const bus = createBus(`test-retry-${crypto.randomUUID()}`);
  const got = [];
  const tries = {};
  bus.start(async (item) => {
    tries[item.eventId] = (tries[item.eventId] || 0) + 1;
    if (item.eventId === 'event-1' && tries['event-1'] < 2) throw new Error('fails once');
    if (item.eventId === 'event-2') throw new Error('always fails');
    got.push(item);
  });
  try {
    await until(bus.ready, 'connecting');
    for (const number of [1, 2, 3]) await bus.deliver(event(number));
    await until(() => got.length >= 2 && errors.length, 'putting the bad event aside');
    assert.deepEqual(ids(got).sort(), ['event-1', 'event-3']);
    assert.deepEqual(tries, { 'event-1': 2, 'event-2': 3, 'event-3': 1 });
    assert.match(errors[0], /put aside/);
  } finally { await bus.stop(); }
});

test('events sent while the reader was gone are waiting for it, and finished ones do not come back', options, async () => {
  const name = `test-return-${crypto.randomUUID()}`;
  const first = createBus(name);
  const before = [];
  first.start(async (item) => { before.push(item); });
  await until(first.ready, 'connecting');
  await first.deliver(event(1));
  await until(() => before.length === 1, 'receiving');
  await first.stop();

  const sender = createBus(name);
  sender.start(async () => { throw new Error('this reader crashes'); });
  await until(sender.ready, 'connecting');
  await sender.deliver(event(2));
  await sender.stop();

  const second = createBus(name);
  const after = [];
  second.start(async (item) => { after.push(item); });
  try {
    await until(() => after.length >= 1, 'receiving after the return');
    await new Promise((resolve) => { setTimeout(resolve, 700); });
    assert.deepEqual(ids(after), ['event-2']);
  } finally { await second.stop(); }
});
