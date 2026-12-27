# Events, Redis and Kafka

When something happens to an appointment, the people it is for get a message behind the bell in the app.

| What happened | Who gets a message |
|---|---|
| A patient asks for an appointment | All administrators |
| It is scheduled | The patient and the doctor |
| The visit is recorded | The patient |
| It is cancelled | The patient and the doctor |
| It is declined | The patient |

Nobody gets a message about something they did themselves. A message never contains symptoms, phone numbers or medical notes.

## The road of an event

```mermaid
flowchart LR
  App[Web app] -->|same transaction| Outbox[(Outbox in SQLite)]
  Outbox --> Relay[Worker: hand over]
  Relay --> Carrier{{Redis or Kafka}}
  Carrier --> Reader[Worker: receive]
  Reader --> Bell[(Messages behind the bell)]
```

1. The app saves the booking and its event together, so there is never one without the other. It does not talk to Redis or Kafka, so booking works while they are off.
2. The worker hands each event to the carrier and ticks it off in the outbox once the carrier has stored it.
3. The worker receives the event, writes the messages, and only then tells the carrier that it is done.

After a crash an event can arrive twice. The database allows one message per event and person, so nobody sees it twice.

## Three carriers, one setting

| `EVENT_BUS` | What it is | Used |
|---|---|---|
| `direct` | No carrier, the worker writes the messages at once | Development, tests, the public demo |
| `redis` | [Redis Streams](https://redis.io/docs/latest/develop/data-types/streams/) | The live server |
| `kafka` | [Apache Kafka](https://kafka.apache.org/) | Your own computer and GitHub's tests |

The code is in [`src/events`](../src/events). Each carrier has the same four functions, so the rest of the app does not know which one is used.

The live server has 1 GB of memory. Redis is limited to 96 MB there. Kafka needs several times that, so it does not run on the server.

| | Redis | Kafka |
|---|---|---|
| Name | stream `health:events` | topic `health.events`, 3 partitions |
| Order | all events in order | events of one appointment in order |
| Done means | `XACK` | the group's offset is committed |
| Kept | about the last 10,000 events | as long as Kafka is set to, 7 days by default |
| Hopeless events | `health:events:dead` | `health.events.dead` |

## When something breaks

- **The carrier is off.** Events wait in the outbox and use up none of their attempts. They go out by themselves when it is back. After 2 minutes the alarm "Messages go out" rings, see [monitoring.md](monitoring.md).
- **The worker crashes.** Events it had not finished are handed out again after it restarts.
- **An event cannot be handled.** It is tried 5 times and then put aside, so it does not block the others. Look at them with `docker compose exec redis redis-cli XRANGE health:events:dead - +`.

## Try it

This needs Docker. It starts the carrier, books appointments, switches the carrier off for 25 seconds, kills the worker, and counts the messages at the end:

```bash
npm run carrier -- redis
npm run carrier -- kafka
```

GitHub runs both on every push.

To use Kafka with the app on your own computer:

```bash
docker compose -f compose.brokers.yaml up -d --wait kafka
EVENT_BUS=kafka npm run worker:notifications   # and npm start in a second terminal
```
