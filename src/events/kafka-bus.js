// Kafka: events are kept on disk, and each group of readers has a bookmark in them.
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function createKafkaBus({
  brokers, logger, topic = 'health.events', group = 'notifications', clientId = 'health-centre',
  maxTries = 5, retryAfterMs = 500, checkEveryMs = 2_000,
}) {
  const deadTopic = `${topic}.dead`;
  let clients = null;
  let reachable = false;
  let reported = false;
  let stopping = false;
  let running = [];

  function setReachable(yes, error) {
    if (!yes && !reported && !stopping) {
      logger.warn({ component: 'event-bus', code: error?.code }, 'Kafka cannot be reached; events wait in the outbox');
      reported = true;
    }
    if (yes && reported) { logger.info({ component: 'event-bus' }, 'Kafka is back'); reported = false; }
    reachable = yes;
  }

  async function connect() {
    // The library is an ES module, and only this kind of bus needs it.
    const kafka = await import('@platformatic/kafka');
    const base = { clientId, bootstrapBrokers: brokers, connectTimeout: 3_000, timeout: 5_000, retries: 1, retryDelay: 250 };
    clients = {
      admin: new kafka.Admin(base),
      // "All" and idempotent: Kafka confirms after storing, and a repeated send is not stored twice.
      // With fewer than 2 retries this library would try forever, and stop() would never end.
      producer: new kafka.Producer({ ...base, retries: 2, sendTimeout: 10_000, serializers: kafka.stringSerializers, acks: kafka.ProduceAcks.ALL, idempotent: true }),
      newConsumer: () => new kafka.Consumer({
        ...base, groupId: group, deserializers: kafka.stringDeserializers,
        sessionTimeout: 10_000, rebalanceTimeout: 15_000, heartbeatInterval: 2_000,
      }),
    };
  }

  // Asks Kafka every two seconds whether it is there, and makes the topics when they are missing.
  async function watch() {
    while (!stopping) {
      try {
        const present = await clients.admin.listTopics();
        const missing = [topic, deadTopic].filter((name) => !present.includes(name));
        if (missing.length) await clients.admin.createTopics({ topics: missing, partitions: 3, replicas: 1 });
        setReachable(true);
      } catch (error) { setReachable(false, error); }
      await pause(checkEveryMs);
    }
  }

  async function send(name, event, key) {
    await clients.producer.send({ messages: [{ topic: name, key, value: event }] });
  }

  async function handle(message, receive) {
    for (let attempt = 1; ; attempt += 1) {
      try { return await receive(JSON.parse(message.value)); } catch (error) {
        if (stopping) throw error;
        logger.warn({ component: 'event-bus', offset: String(message.offset), code: error.code || error.name }, 'an event could not be handled and will be tried again');
        if (attempt >= maxTries) {
          await send(deadTopic, message.value, message.key);
          logger.error({ component: 'event-bus', offset: String(message.offset) }, `an event failed ${maxTries} times and was put aside in ${deadTopic}`);
          return undefined;
        }
        await pause(retryAfterMs * (2 ** (attempt - 1)));
      }
    }
  }

  async function read(receive) {
    while (!stopping) {
      if (!reachable) { await pause(200); continue; }
      const consumer = clients.newConsumer();
      try {
        const stream = await consumer.consume({ topics: [topic], mode: 'committed', fallbackMode: 'earliest', autocommit: false, maxWaitTime: 500 });
        clients.stream = stream;
        // The bookmark moves only after the handler finished. After a crash the event comes again.
        for await (const message of stream) {
          await handle(message, receive);
          await message.commit();
          if (stopping) break;
        }
      } catch (error) {
        if (!stopping) logger.warn({ component: 'event-bus', code: error.code || error.name }, 'reading events failed; connecting again');
      }
      clients.stream = null;
      await consumer.close(true).catch(() => {});
      if (!stopping) await pause(500);
    }
  }

  return {
    name: 'kafka',
    start(receive) {
      running = [connect().then(() => Promise.all([watch(), read(receive)]))];
    },
    ready: () => reachable,
    async deliver(event) {
      if (!reachable) throw Object.assign(new Error('Kafka cannot be reached'), { code: 'KAFKA_AWAY' });
      // The key keeps all events of one appointment in order.
      try { await send(topic, JSON.stringify(event), event.aggregateId); } catch (error) {
        setReachable(false, error);
        throw error;
      }
    },
    async stop() {
      stopping = true;
      await clients?.stream?.close().catch(() => {});
      await Promise.all(running);
      await Promise.all([clients?.admin, clients?.producer].map((client) => client?.close().catch(() => {})));
    },
  };
}

module.exports = { createKafkaBus };
