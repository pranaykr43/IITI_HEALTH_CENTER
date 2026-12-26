# The repair lab

`/lab` lets a visitor break this app and watch a team of AI agents repair it.

## What happens

1. The page checks one rule on a practice copy of the booking code, such as "a doctor sees one patient at a time". The rule is kept.
2. The visitor presses **Break it**. A known bug goes into the copy and the same check runs again. Now the rule is broken.
3. The visitor sends in the AI team. The page replays a recorded run: the agents reproduce the bug with a test, fix it, and try to break the fix.
4. The visitor approves the fix. The check runs once more, on the repaired code.

## What is live and what is recorded

| Part | How it runs |
|---|---|
| The break and all checks | Live on the server, every time |
| The AI's work | A recording of a real run, played faster |
| The website and its database | Never used by the lab |

The AI is recorded because the free Gemini limits allow only a few runs a day. The page says so. Every recorded run is listed on `/lab`, including runs that went wrong.

## How it stays safe

- Visitors choose from a fixed list. They cannot send any code.
- Each check gets a new folder with only the booking code and invented people. It is deleted afterwards.
- The check runs in its own Node process with Node's permission model: it can read its own folder and the installed packages, and it cannot write files or start programs. It receives no settings or secrets.
- One check runs at a time, with a time limit. A long queue is refused, and each visitor has a limit per minute.
- `LAB_ENABLED=false` removes the lab completely.

Node's permission model reduces what a mistake can do. It is not a sandbox against hostile code, which is why visitors cannot send any.

## Files

| File | What it is |
|---|---|
| `lab/breaks.js` | The bugs, and the complaint the AI team receives |
| `lab/clinic.js` | A small clinic in memory, used by the checks and by the AI's tests |
| `lab/checks.js` | One check for each bug |
| `lab/practice-copy.js` | Makes the throwaway copy |
| `lab/recordings/` | One recording for each bug, and `runs.json` with every run |
| `lab/recordings/outages/` | The investigations of the [practice outages](practice-outage.md) |
| `docs/business-rules.md` | The rules that decide what is correct |

## Adding a bug

1. Add it to `lab/breaks.js`, with a check in `lab/checks.js`.
2. Run `npm test`. It proves that the check catches the bug and passes on the healthy code.
3. Record the AI team with `record.py` from [the AI team's project](https://github.com/pranaykr43/break-the-fix).

`npm test` also applies every recorded repair to today's code. If the booking code changes so much that a recording no longer fits, the test fails and the bug has to be recorded again.
