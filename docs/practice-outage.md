# The practice outage

At `/lab/outage` a visitor is on call: they put a bad release on a practice clinic, wait for its alarm, and bring the clinic back.

## What happens

1. The visitor opens the practice clinic. It is a second copy of this app with invented people, and a small program opens a page every 0.4 seconds.
2. They release version 2.1. It holds three changes, and one of them is bad: it shows the desk how often each request was changed. For that it searches the audit log once for every waiting request, and the audit log has no index for that search.
3. The database reads the whole log each time. Only one query can run at a time, so patients and doctors wait too.
4. The alarm rings and shows the evidence: the slowest page, the slowest query, and how the database runs it (`SCAN audit_log`).
5. The visitor can ask the AI team, which answers with a recorded investigation of this same outage.
6. The visitor undoes the release, or releases version 2.2, the repair that the AI team wrote. When the alarm is over, the page shows how long everything took.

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

## Three outages, and who is guilty

The AI team of [Break the Fix](https://github.com/pranaykr43/break-the-fix) investigates three outages. Each has its own release with several changes, and exactly one real cause:

| Outage | What makes it hard |
|---|---|
| `change-counts` | Two changes look alike: both run a query for every waiting request. Only one of them has no index |
| `last-change` | Most of the time is not spent in the database, but in a loop over the whole log |
| `report-program` | The release is innocent. A program asks for the same page again and again |

`lab/outage/play.js` plays an outage without a visitor. It can leave one change or program out, or add a repair, and reports every visit. That is how a theory is tested:

```bash
echo '{"case":"change-counts","without":"C2"}' | node lab/outage/play.js
```

With a repair it also opens each page twice, with and without the repair, and reports any page that shows something else. A repair that only hides the new feature is caught this way.

Before that, it opens a new and empty database with the release and with the repair, and compares them. A repair is refused when a new clinic could not open, or when an index, a column or a table is gone. Both have happened: one AI repair put its index above the table, and another one wrote over an index.

## Repairs as pull requests

A proven repair can become a pull request. It never goes to `main`: a `practice/...` branch holds the bad release, with one commit for each of its changes, and the repair goes there. `.github/workflows/repair.yml` checks it on GitHub's computers:

- **tests** runs the app's own tests, without those of the lab.
- **outage** plays the outage with the code before the repair, with it, and with twice the history (`lab/outage/check-repair.js`). It takes this judge from `main`, so a repair cannot change it.

A person merges the pull request or closes it. Neither changes the live website.

The recorded investigations are in `lab/recordings/outages/`, and `runs.json` there lists every run, also the ones that went wrong.

## Files

| File | What it is |
|---|---|
| `lab/outage/cases.js` | The three outages: their changes, as edits to today's code, and the real cause |
| `lab/outage/releases.js` | The versions that a visitor meets |
| `lab/outage/play.js` | Plays an outage without a visitor, for the AI team |
| `lab/outage/check-repair.js` | Judges a pull request with a repair |
| `src/services/investigations.js` | Prepares the recorded investigations for the page |
| `lab/outage/clinic.js` | Runs one version with its database and its alarm |
| `lab/outage/run.js` | Sends the visitors and measures how long they wait |
| `src/services/outage-service.js` | Starts, limits and stops the outage |
| `src/http/outage-routes.js` | The page, its buttons and the live stream |

`test/outage.test.js` runs real outages, both ways out, and the protections above. `test/outage-cases.test.js` checks that taking out the guilty change ends the outage and that a false repair is noticed. `e2e/outage.spec.js` plays one in three browsers.
