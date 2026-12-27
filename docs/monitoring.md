# Monitoring and alarms

The app times itself and raises an alarm when it stops working well. `/status` shows the result.

## Targets

| Target | Missed when |
|---|---|
| Pages are fast | More than 5% of pages take longer than 500 ms, and at least 3 do |
| Pages work | More than 1% of pages end in a server error, and at least 3 do |
| Messages go out | A message waits longer than 2 minutes, or the worker is silent for over a minute |
| Memory stays low | The web process uses more than 300 MB |

Times are measured on the server, from the moment the app first sees a request until the answer is sent. That includes most of the time spent waiting behind other visitors' queries. Sign-in and password pages have a limit of 2 seconds because hashing a password is slow on purpose. Lab checks have 5 seconds because each one starts a separate program. Messages to the AI receptionist wait for Google, so they never count as slow pages; a failed answer is logged instead. All numbers are in [`src/monitoring/targets.js`](../src/monitoring/targets.js).

## When an alarm starts and ends

The app checks itself every 10 seconds and looks at the last 2 minutes.

1. After **3 bad checks in a row** it raises an alarm, so a short hiccup is ignored.
2. It logs the alarm, saves it in the `incidents` table and, if `ALARM_WEBHOOK_URL` is set, sends a message.
3. After **6 good checks in a row** the alarm ends. Slow pages first have to leave the 2-minute window, so this takes about 3 minutes after a repair.

An alarm that is active during a restart stays active until the target is met again.

## The evidence

Each alarm saves what the app saw when it was raised: visits, slow and failed pages, memory, the longest moment the server was stuck, the message queue, and the five pages and five queries that used the most time. Queries are saved with placeholders, so they hold no names, phone numbers or symptoms.

## Tested with a real slowdown

On 2026-12-25 a practice copy with 300,000 appointments got a steady stream of visitors, and then lost the index on `appointments(patient_id, requested_at)`, as a bad release could do.

| Time after the index was removed | What happened |
|---|---|
| 0 s | Pages go from about 10 ms to seconds |
| 36 s | The alarm rings and its evidence names the query that needs the index |

This test also found a mistake in the first version of the monitoring: the timer started too late and missed the waiting, so the page said "Good" while visitors waited for seconds.

## A message outside the app

Set `ALARM_WEBHOOK_URL` to an HTTPS address. It gets a JSON `POST` when an alarm starts or ends:

```json
{ "status": "raised", "target": "speed", "text": "ALARM: Pages are slow. 31 of 240 pages were too slow (12.9%).", "at": "2026-12-25T10:00:00.000Z" }
```

The address is never logged, because it can hold a secret. A failed message is logged and not sent again.

## Settings

| Setting | Meaning |
|---|---|
| `STATUS_PAGE_ENABLED` | Shows `/status`. On by default, except in production, because it shows page addresses and queries to everyone |
| `ALARM_WEBHOOK_URL` | Where to send alarms. Empty means nowhere |
| `METRICS_TOKEN` | Protects `/metrics`, which has the same numbers for Prometheus |

## Limits

- **It cannot report its own death.** If the process or the server is down, nothing here runs. Point an outside uptime check at `/readyz` as well.
- **In a jam, visitors wait longer than the page says.** Requests that arrive together are all counted from the moment the first one starts, so a flood of quick requests shows up. But a request that arrives in the middle of a long query is seen only when that query is done. In the test below, the app measured 1.9 seconds while visitors measured 4.4.
- **Quiet sites are not judged.** With fewer than 10 visits in 2 minutes, speed and errors count as unknown.
- **The charts start again after a restart.** Measurements live in memory; only alarms are saved.
- **Time spent waiting to write is not seen as query time.** It shows up as a slow page with little time in the database.
- **The worker's memory is not watched**, only whether it is alive.
