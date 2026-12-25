# Updates that undo themselves

`deploy/update.sh` puts a new version live. If that version is unhealthy, the script goes back to the old one without waiting for a person.

```bash
bash /opt/health-centre/app/deploy/update.sh
```

## What it does

1. **Build** the new version while the old one keeps serving.
2. **Back up** the database and check the backup.
3. **Try** the new version next to the live one, on a copy of that backup. If it crashes or a public page fails, the update stops here and visitors never meet it.
4. **Switch over.** This is the only moment when visitors can notice a short interruption.
5. **Watch** for 3 minutes. Every 10 seconds the script opens the public pages, looks for crashed programs and asks the app for new [alarms](monitoring.md).
6. **Go back** if there is a new alarm, or if 3 checks in a row fail. The old version is still on the server, so nothing has to be built.

Only the program goes back. The database stays as it is, so everything visitors saved in between is kept.

## When it asks a person

A version that changes the database cannot always be undone, because the old program may not understand the new structure. The trial notices this. New tables and ordinary indexes are fine; for anything else the update stops until you run it again with `--allow-database-change`. If such a version turns out unhealthy, the script leaves it running and says so. Restoring the backup would delete what visitors saved since.

A version that was undone is not installed again by accident. Push a repaired version, or use `--again`.

## The history

| Where | What |
|---|---|
| `releases/history.jsonl` | One line for each update: from, to, result (`live`, `refused`, `undone`, `needs_person`) and reason |
| `releases/*.log` | The logs of each version that was unhealthy after going live |
| `health-centre:previous` | The version before the current one |

The script ends with 0 when the new version is live, 1 when the old version is still live, and 2 when a person is needed.

## How it is tested

[`deploy/test-update.sh`](../deploy/test-update.sh) runs in GitHub Actions on every push. It starts the whole app and gives it versions that are broken on purpose:

| Version | Expected |
|---|---|
| Crashes while starting | Refused in the trial |
| Changes the database | Refused, and the live database is untouched |
| Pages become slow after 25 seconds | Undone by the alarm, and nothing visitors saved is lost |
| The worker crashes | Undone |
| The connection drops during the watch | Undone |
| The undone version again | Refused |
| Repaired version | Goes live |
| Accepted database change, but unhealthy | Left for a person |

Measured there on 2026-12-25 with the slow version: 97 seconds from the start of the update until the old version was live again, all 85 things saved in the meantime still there, and a longest interruption of about 3 seconds for a visitor who opened a page every second. A smaller server takes longer.

## Limits

- **It judges what it can see.** The script opens public pages only. A page behind the sign-in is covered by the alarms, which need real visitors to use it during the 3 minutes.
- **An alarm that was already on is not counted**, so an update that repairs a problem is not undone for that same problem.
- **A slow leak can take longer than 3 minutes.** Set `WATCH_SECONDS` to watch longer.
- **If the server loses power during the watch**, the new version stays without being judged.
- **Changes to `Caddyfile` and `.env` are not covered.** Caddy reads its file only when it restarts.
