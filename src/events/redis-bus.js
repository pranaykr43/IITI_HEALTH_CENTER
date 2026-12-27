// Redis Streams: a list in Redis that remembers which events each group of readers has finished.
const { createClient } = require('@redis/client');

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function createRedisBus({
  url, logger, stream = 'health:events', group = 'notifications', consumer = 'worker',
  keep = 10_000, retryAfterMs = 5_000, maxTries = 5,
}) {
  // Without the offline queue a send fails at once while Redis is away, and the outbox keeps the event.
  const sender = createClient({
    url, disableOfflineQueue: true, pingInterval: 10_000,
    socket: { connectTimeout: 5_000, reconnectStrategy: (tries) => Math.min(250 * (2 ** Math.min(tries, 5)), 5_000) },
  });
  const reader = sender.duplicate(); // waiting for events blocks a connection, so it has its own
  let away = false;
  let stopping = false;
  let reading = null;

  sender.on('ready', () => { if (away) logger.info({ component: 'event-bus' }, 'Redis is back'); away = false; });
  sender.on('error', (error) => {
    if (!away && !stopping) logger.warn({ component: 'event-bus', code: error.code }, 'Redis cannot be reached; events wait in the outbox');
    away = true;
  });
  reader.on('error', () => {}); // the sender reports the same trouble

  async function makeGroup() {
    try { await reader.xGroupCreate(stream, group, '0', { MKSTREAM: true }); } catch (error) { if (!/BUSYGROUP/.test(error.message)) throw error; }
  }

  async function giveUp(message) {
    await reader.xAdd(`${stream}:dead`, '*', { event: message.message.event ?? '' }, { TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: 1_000 } });
    await reader.xAck(stream, group, message.id);
    logger.error({ component: 'event-bus', id: message.id }, `an event failed ${maxTries} times and was put aside in ${stream}:dead`);
  }

  // An event is only ticked off after the handler finished. Otherwise Redis offers it again.
  async function handle(message, receive) {
    try {
      await receive(JSON.parse(message.message.event));
    } catch (error) {
      logger.warn({ component: 'event-bus', id: message.id, code: error.code || error.name }, 'an event could not be handled and will be tried again');
      return;
    }
    await reader.xAck(stream, group, message.id);
  }

  // Events that were taken but never ticked off: the handler failed, or the worker crashed.
  async function retryUnfinished(receive) {
    const { messages } = await reader.xAutoClaim(stream, group, consumer, retryAfterMs, '0-0', { COUNT: 20 });
    for (const message of messages.filter(Boolean)) {
      const [state] = await reader.xPendingRange(stream, group, message.id, message.id, 1);
      if (state && state.deliveriesCounter > maxTries) await giveUp(message);
      else await handle(message, receive);
    }
  }

  async function read(receive) {
    let hasGroup = false;
    while (!stopping) {
      try {
        if (!reader.isReady) { await pause(200); continue; }
        if (!hasGroup) { await makeGroup(); hasGroup = true; }
        await retryUnfinished(receive);
        const answer = await reader.xReadGroup(group, consumer, { key: stream, id: '>' }, { COUNT: 20, BLOCK: 1_000 });
        for (const message of answer?.[0]?.messages ?? []) await handle(message, receive);
      } catch (error) {
        hasGroup = false; // Redis may have come back empty
        if (!stopping && reader.isReady) logger.warn({ component: 'event-bus', code: error.code || error.name }, 'reading events failed; trying again');
        await pause(500);
      }
    }
  }

  return {
    name: 'redis',
    start(receive) {
      for (const client of [sender, reader]) client.connect().catch(() => {});
      reading = read(receive);
    },
    ready: () => sender.isReady,
    async deliver(event) {
      await sender.xAdd(stream, '*', { event: JSON.stringify(event) }, { TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: keep } });
    },
    async stop() {
      stopping = true;
      await reading;
      for (const client of [sender, reader]) if (client.isOpen) client.destroy();
    },
  };
}

module.exports = { createRedisBus };
