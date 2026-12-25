#!/usr/bin/env bash
# Tests update.sh with real containers and versions that are broken on purpose. For CI only: it
# starts its own copy of the whole app on port 8443.
#   CI=true bash deploy/test-update.sh live|trial
set -euo pipefail
[[ "${CI:-}" == true ]] || { echo 'This test is for CI only, never for a real server.' >&2; exit 1; }

part="$1"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)"
dev="$work/dev"     # where versions are made
app="$work/app"     # the server
out="$work/out.txt"
export GIT_AUTHOR_NAME=ci GIT_AUTHOR_EMAIL=ci@example.test GIT_COMMITTER_NAME=ci GIT_COMMITTER_EMAIL=ci@example.test

fail() { echo "::error::$*"; tail -n 8 "$out" 2>/dev/null | sed 's/^/::error::  /'; exit 1; }
trap 'fail "line $LINENO failed"' ERR
passed() { echo "::notice::$*"; }
# If something hangs, say what, instead of waiting for GitHub to stop the job without a word.
(sleep 540; echo "::error::Still running after 9 minutes: $(ps -eo etimes,args --sort=etimes | grep -E 'docker|curl|update.sh|sleep|node' | grep -v grep | head -n 12 | cut -c1-160 | tr '\n' '|')"; tail -n 6 "$out" | sed 's/^/::error::  /'; kill $$) & watchdog=$!
trap 'kill "$watchdog" 2>/dev/null || true' EXIT

base() { git -C "$dev" checkout -q "$start" -- . ; }
release() { git -C "$dev" commit -qam "$1"; git -C "$dev" rev-parse HEAD; }
live_version() { git -C "$app" rev-parse HEAD; }
in_web() { timeout --kill-after=5 20 docker compose --project-directory "$app" exec -T web "$@"; }

update() { # expected exit code, options...
  local expected="$1" code=0
  shift
  bash "$app/deploy/update.sh" "$@" > "$out" 2>&1 || code=$?
  cat "$out"
  [[ "$code" == "$expected" ]] || fail "update.sh ended with $code instead of $expected"
}
expect_live() { [[ "$(live_version)" == "$1" ]] || fail "the wrong version is live"; }
expect_history() { # result, reason
  local line
  line="$(tail -n 1 "$app/releases/history.jsonl")"
  echo "$line"
  node -e "
    const line = JSON.parse(process.argv[1]);
    if (line.result !== process.argv[2] || !new RegExp(process.argv[3]).test(line.reason)) process.exit(1);" "$line" "$1" "$2" \
    || fail "expected $1 because of '$2', but the history says: $line"
}

# --- A server with a healthy version
mkdir "$dev"
git -C "$root" archive HEAD | tar -x -C "$dev"
git -C "$dev" init -q -b main
git -C "$dev" add -A
git -C "$dev" commit -qm 'healthy version'
start="$(git -C "$dev" rev-parse HEAD)"
git clone -q "$dev" "$app"
sudo install -d -o 1000 -g 1000 -m 700 "$work/backups"
chmod 755 "$work"
cat > "$app/.env" <<ENV
PUBLIC_HOST=localhost:8443
PUBLIC_BASE_URL=https://localhost:8443
BACKUP_HOST_DIR=$work/backups
NODE_ENV=demo
HEALTH_DEMO_PASSWORD=Ci-Showcase-Password-1
MFA_ENCRYPTION_KEY=$(openssl rand -base64 32)
METRICS_TOKEN=$(openssl rand -hex 16)
ENV
cd "$app"
# GitHub's machines sometimes use port 443 themselves.
cat > compose.override.yaml <<'YAML'
services:
  caddy:
    ports: !override ["8443:8443"]
YAML
docker compose up -d --build > "$out" 2>&1
certificate=/data/caddy/pki/authorities/local/root.crt
for _ in $(seq 1 30); do docker compose cp "caddy:$certificate" "$work/root.crt" >/dev/null 2>&1 && break; sleep 1; done
export CURL_CA_BUNDLE="$work/root.crt"
curl -fsS --retry 20 --retry-delay 1 --retry-all-errors https://localhost:8443/readyz

if [[ "$part" == live ]]; then
  # --- Slow pages, but only after a while: the trial cannot see it, the alarm can.
  slow="  app.use((req, res, next) => { const until = Date.now() + (process.uptime() > 25 \&\& req.path !== '/readyz' ? 700 : 0); while (Date.now() < until); next(); });"
  sed -i "s|^  app.use(monitor.middleware);|&\n$slow|" "$dev/src/http/app.js"
  grep -q 'process.uptime() > 25 &&' "$dev/src/http/app.js"
  bad="$(release 'slow pages')"

  # Visitors keep saving things and opening pages during the whole update.
  in_web node -e "new (require('better-sqlite3'))(process.env.HEALTH_DB_PATH).exec('CREATE TABLE saved (n INTEGER)')"
  touch "$work/saved" "$work/visits"
  (while [[ ! -e "$work/stop" ]]; do
    n=$((${n:-0} + 1))
    in_web node -e "const db = new (require('better-sqlite3'))(process.env.HEALTH_DB_PATH); db.pragma('busy_timeout = 5000'); db.prepare('INSERT INTO saved VALUES (?)').run($n)" 2>/dev/null && echo "$n" >> "$work/saved"
    sleep 1
  done) & saver=$!
  (while [[ ! -e "$work/stop" ]]; do
    echo "$(date +%s%3N) $(curl -s -o /dev/null --max-time 5 -w '%{http_code}' https://localhost:8443/healthz)" >> "$work/visits"
    sleep 1 # the app refuses more than 120 requests a minute, and update.sh needs some of them
  done) & visitor=$!
  began=$SECONDS
  update 1
  took=$((SECONDS - began))
  touch "$work/stop"
  wait "$saver" "$visitor" || true
  expect_live "$start"
  expect_history undone 'alarm, speed'
  [[ -s "$(ls releases/*.log | tail -n 1)" ]] || fail 'the logs of the bad version should be kept'
  written="$(wc -l < "$work/saved")"
  kept="$(in_web node -e "console.log(new (require('better-sqlite3'))(process.env.HEALTH_DB_PATH).prepare('SELECT COUNT(DISTINCT n) AS n FROM saved').get().n)")"
  (( written > 20 && kept >= written )) || fail "$written things were saved but only $kept are left"
  longest="$(awk '$2 == 200 { if (last && broken && $1 - last > most) most = $1 - last; last = $1; broken = 0; next } { broken = 1 } END { print most + 0 }' "$work/visits")"
  passed "Slow version: undone by the alarm, $took s from start to end. All $written things saved meanwhile are still there. Longest interruption $longest ms."

  # --- The same version is not tried again by accident.
  update 1
  grep -q 'was undone before' "$out" || fail 'the same version should be refused'
  expect_live "$start"
  passed 'The undone version is refused the second time.'

  # --- A repaired version goes live.
  base
  sed -i 's/Live status/Live status now/' "$dev/src/views/status.ejs"
  good="$(release 'repaired version')"
  WATCH_SECONDS=30 update 0
  expect_live "$good"
  expect_history live '^$'
  # Read the whole page first: `curl | grep -q` can fail when grep finds the text before curl is done.
  code="$(curl -s -o "$work/status.html" -w '%{http_code}' https://localhost:8443/status)" || fail "the status page did not answer (curl ended with $?)"
  grep -q 'Live status now' "$work/status.html" || fail "the new page should be live, but the status page answered $code: $(head -c 200 "$work/status.html" | tr '\n' ' ')"
  docker image inspect health-centre:previous >/dev/null
  passed 'The repaired version goes live.'
fi

if [[ "$part" == trial ]]; then
  web_before="$(docker compose ps -q web)"

  # --- Crashes while starting: visitors never meet it.
  sed -i "1i throw new Error('broken on purpose');" "$dev/src/server.js"
  release 'crashes while starting' >/dev/null
  update 1
  expect_live "$start"
  expect_history refused 'in the trial, it crashes'
  passed 'A version that crashes while starting is refused in the trial.'

  # --- Changes the database: a person has to accept it.
  base
  echo 'CREATE TRIGGER IF NOT EXISTS broken_on_purpose AFTER INSERT ON users BEGIN SELECT 1; END;' >> "$dev/src/db/schema.sql"
  sed -i "1i throw new Error('broken on purpose');" "$dev/src/workers/run-notification-worker.js"
  risky="$(release 'changes the database, and its worker crashes')"
  update 1
  expect_live "$start"
  expect_history refused 'trigger broken_on_purpose'
  [[ "$(docker compose ps -q web)" == "$web_before" ]] || fail 'the live app should not have been touched'
  in_web node -e "if (new (require('better-sqlite3'))(process.env.HEALTH_DB_PATH).prepare(\"SELECT 1 FROM sqlite_master WHERE name = 'broken_on_purpose'\").get()) process.exit(1)" || fail 'the trial changed the live database'
  [[ -z "$(docker ps -aq --filter label=com.docker.compose.project=health-centre-trial)$(docker volume ls -q --filter label=com.docker.compose.project=health-centre-trial)" ]] || fail 'the trial left something behind'
  passed 'A version that changes the database is refused, and the live database is untouched.'

  # --- The worker crashes after going live. The trial does not run it, so only the watch can see it.
  base
  sed -i "1i throw new Error('broken on purpose');" "$dev/src/workers/run-notification-worker.js"
  release 'worker crashes' >/dev/null
  update 1
  expect_live "$start"
  expect_history undone 'worker program crashed'
  [[ "$(docker inspect -f '{{.State.Status}}' "$(docker compose ps -q worker)")" == running ]] || fail 'the old worker should run again'
  passed 'A version with a crashing worker is undone.'

  # --- The connection to the server drops while the new version is being watched.
  base
  sed -i 's/Live status/Live status now/' "$dev/src/views/status.ejs"
  release 'a good version, but nobody finishes watching it' >/dev/null
  bash deploy/update.sh > "$out" 2>&1 & updater=$!
  for _ in $(seq 1 120); do grep -q 'Watching' "$out" && break; sleep 1; done
  grep -q 'Watching' "$out" || fail 'the update did not get as far as watching'
  kill -HUP "$updater"
  code=0; wait "$updater" || code=$?
  cat "$out"
  [[ "$code" == 1 ]] || fail "the interrupted update ended with $code instead of 1"
  expect_live "$start"
  expect_history undone 'interrupted'
  passed 'An interrupted update is undone.'

  # --- An accepted database change is never undone automatically.
  git -C "$dev" checkout -q "$risky" -- .
  risky="$(release 'changes the database again')"
  update 2 --allow-database-change
  expect_live "$risky"
  expect_history needs_person 'worker program crashed'
  passed 'An unhealthy version that changed the database is left for a person.'
fi
