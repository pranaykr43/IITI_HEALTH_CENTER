// Carries events from the outbox to the program that acts on them. All three kinds work the same:
//   start(handler)  begin receiving; handler gets one event at a time
//   ready()         false while the carrier cannot be reached; the outbox then keeps its events
//   deliver(event)  hand an event over; it fails unless the carrier has stored it
//   stop()          finish the current event and disconnect
// An event can arrive more than once, so the handler has to cope with that. See docs/events.md.
const { createRedisBus } = require('./redis-bus');
const { createKafkaBus } = require('./kafka-bus');

const BUS_NAMES = ['direct', 'redis', 'kafka'];

// No carrier at all: the event goes straight to the handler. For development and small setups.
function createDirectBus() {
  let handler = null;
  return {
    name: 'direct',
    start(receive) { handler = receive; },
    ready: () => handler !== null,
    async deliver(event) { await handler(event); },
    async stop() {},
  };
}

function createEventBus({ eventBus, redisUrl, kafkaBrokers, logger }) {
  if (eventBus === 'redis') return createRedisBus({ url: redisUrl, logger });
  if (eventBus === 'kafka') return createKafkaBus({ brokers: kafkaBrokers, logger });
  return createDirectBus();
}

module.exports = { BUS_NAMES, createEventBus, createDirectBus };
