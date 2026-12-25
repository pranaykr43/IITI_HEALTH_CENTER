# The practice outage

At `/lab/outage` a visitor is on call: they put a bad release on a practice clinic, wait for its alarm, and bring the clinic back.

## What happens

1. The visitor opens the practice clinic. It is a second copy of this app with invented people, and a small program opens a page every 0.4 seconds.
2. They release version 2.1. It shows the desk how often each request was changed. For that it searches the audit log once for every waiting request, and the audit log has no index for that search.
3. The database reads the whole log each time. Only one query can run at a time, so patients and doctors wait too.
4. The alarm rings and shows the evidence: the slowest page, the slowest query, and how the database runs it (`SCAN audit_log`).
5. The visitor undoes the release, or releases version 2.2, which adds the index. When the alarm is over, the page shows how long everything took.

There is one outage at a time. Everybody else can watch it live, but only the person who started it can press the buttons.

## What is real

The code, the database, the slow query, the alarm and both repairs are real, and each dot on the page is a measured visit. The people are invented. The amount of history is chosen so that the slow page takes about a second on the computer it runs on: the clinic measures that when it opens, and again on the real page after the bad release. The alarm follows the rules in [monitoring.md](monitoring.md), five times as fast.

## How the real website is protected

| Protection | How |
|---|---|
| Separate | Its own Node process and an in-memory database. It never opens the site's database |
| Last in line | The lowest processor priority, and the slow page rests between visits |
| Stops for the real site | It ends within a second when the site misses one of its targets, and can't start while that lasts or when less than 220 MB of memory is free |
| Short | Each step has a time limit. If nobody answers the alarm, the clinic goes back by itself |
| No leftovers | It ends 15 seconds after its visitor leaves, and its folder is deleted |
| Limited | 10 outages an hour for everybody, 6 in ten minutes for each address, 40 people watching |
| No secrets | Node's permission model lets it read only its own folder and the packages. It gets no settings |

Visitors can only press the buttons on the page. They can't send any code.

`PRACTICE_OUTAGE=false` turns it off. That is the default when `NODE_ENV=production`. It is also off when `LAB_ENABLED=false`.

## Files

| File | What it is |
|---|---|
| `lab/outage/releases.js` | The three versions, as changes to today's code |
| `lab/outage/clinic.js` | Runs one version with its database and its alarm |
| `lab/outage/run.js` | Sends the visitors and measures how long they wait |
| `src/services/outage-service.js` | Starts, limits and stops the outage |
| `src/http/outage-routes.js` | The page, its buttons and the live stream |

`test/outage.test.js` runs real outages, both ways out, and the protections above. `e2e/outage.spec.js` plays one in three browsers.
