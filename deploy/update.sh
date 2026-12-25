#!/usr/bin/env bash
# Puts a new version live, and goes back to the old one by itself if the new one is unhealthy.
#   bash deploy/update.sh [--again] [--allow-database-change] [branch]
# --again                  try a version again that was undone before
# --allow-database-change  accept a version that cannot be undone automatically
# Ends with 0: the new version is live. 1: the old version is still live. 2: a person is needed.
# How it works: docs/updates.md
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WATCH_SECONDS="${WATCH_SECONDS:-180}"
CHECK_EVERY=10
BAD_CHECKS=3
PAGES=(/readyz / /login /login/patient /register)

BRANCH=main
again=''
allow_database_change=''
switched=''      # set while the new version is live but not yet trusted
can_undo=yes
reason=''
work=''
trial=()

say() { echo "==> $*" || true; }

record() { # result
  local clean
  clean="$(printf '%s' "$reason" | tr -d '"\\' | tr -s '[:space:][:cntrl:]' ' ')"
  printf '{"at":"%s","from":"%s","to":"%s","result":"%s","reason":"%s"}\n' \
    "$(date -u +%FT%TZ)" "$previous" "$new" "$1" "$clean" >> releases/history.jsonl
}

refuse() { # reason
  reason="$1"
  say "Not updated: $reason. ${previous:0:7} is still live."
  record refused
  exit 1
}

# Prints what is wrong with the pages of a running app, or nothing.
page_problem() { # address
  local page code
  for page in "${PAGES[@]}"; do
    code="$(curl -s -o /dev/null --max-time 5 -w '%{http_code}' "$1$page")" || true
    case "$code" in
      2?? | 3??) ;;
      000 | '') echo "$page did not answer"; return ;;
      *) echo "$page answered with error $code"; return ;;
    esac
  done
}

container() { $DOCKER compose ps -aq "$1" | head -n 1; }

crash_problem() {
  local service state
  for service in web worker; do
    state="$($DOCKER inspect -f '{{.State.Status}}, {{.RestartCount}} restarts' "$(container "$service")" 2>/dev/null)" || state='missing'
    [[ "$state" == 'running, 0 restarts' ]] || { echo "the $service program crashed ($state)"; return; }
  done
}

# The time limits matter: asking a container that is just stopping can wait forever, and a stuck
# watch would never undo anything.
new_alarm() { timeout --kill-after=5 20 $DOCKER compose exec -T web node - alarms "$since" <<< "$RELEASE_CHECK" 2>/dev/null || true; }

start_containers() { # sets reason when the app does not come up
  $DOCKER compose up -d --no-build web || { reason='the app could not be started'; return 1; }
  local restarts
  for _ in $(seq 1 45); do
    curl -fsS -o /dev/null --max-time 5 "https://$HOST/readyz" 2>/dev/null && break
    restarts="$($DOCKER inspect -f '{{.RestartCount}}' "$(container web)" 2>/dev/null)" || restarts=0
    if (( restarts >= 2 )); then reason='the app crashes while starting'; return 1; fi
    sleep 2
  done
  curl -fsS -o /dev/null --max-time 5 "https://$HOST/readyz" 2>/dev/null || { reason='the app did not get ready'; return 1; }
  $DOCKER compose up -d --no-build || { reason='not every program could be started'; return 1; }
}

watch_new_version() {
  local end=$((SECONDS + WATCH_SECONDS)) bad=0 problem alarm
  while (( SECONDS < end || bad > 0 )); do
    sleep "$CHECK_EVERY"
    alarm="$(new_alarm)"
    if [[ -n "$alarm" ]]; then reason="alarm, $alarm"; return 1; fi
    problem="$(page_problem "https://$HOST")"
    [[ -n "$problem" ]] || problem="$(crash_problem)"
    if [[ -z "$problem" ]]; then bad=0; continue; fi
    bad=$((bad + 1))
    say "Bad check $bad of $BAD_CHECKS: $problem"
    if (( bad >= BAD_CHECKS )); then reason="$problem"; return 1; fi
  done
}

undo() {
  switched=''
  trap '' INT TERM HUP
  local why="$reason" log
  log="releases/$(date -u +%Y%m%dT%H%M%SZ)-${new:0:7}.log"
  timeout --kill-after=5 30 $DOCKER compose logs --no-color --since "$since" web worker > "$log" 2>&1 || true
  if [[ -z "$can_undo" ]]; then
    say "${new:0:7} is unhealthy: $why. It changed the database, so it was not undone."
    say "A person has to decide: repair it with a newer version, or restore the backup made just before"
    say "the update (docs/backup-and-restore-production.md), which loses everything saved since then."
    record needs_person
    exit 2
  fi
  say "Going back to ${previous:0:7}: $why"
  reason='the old version could not be put back'
  if $DOCKER tag health-centre:previous health-centre:local && git checkout --quiet --detach "$previous" \
    && start_containers && reason="$(page_problem "https://$HOST")" && [[ -z "$reason" ]]; then
    $DOCKER image rm health-centre:next >/dev/null 2>&1 || true
    reason="$why"
    record undone
    say "${previous:0:7} is live again. The logs of ${new:0:7} are in $log"
    exit 1
  fi
  reason="$why. After going back: $reason"
  record needs_person
  say "The old version is not healthy either: $reason. Check the server."
  exit 2
}

on_exit() {
  local code=$?
  set +e
  if [[ -n "$work" ]]; then
    [[ ${#trial[@]} -eq 0 ]] || "${trial[@]}" down --volumes --timeout 2 >/dev/null 2>&1
    rm -rf "$work"
  fi
  if [[ -n "$switched" ]]; then
    reason="${reason:-the update was interrupted}"
    undo
  fi
  $DOCKER image rm health-centre:next >/dev/null 2>&1
  exit "$code"
}

# Starts the new version on a copy of the data and visits it, while the old one keeps serving.
try_new_version() {
  local id ip problem='' change
  say 'Trying the new version on a copy of the data'
  "${trial[@]}" down --volumes >/dev/null 2>&1 || true # left over if the server restarted during a trial
  "${trial[@]}" up -d --no-build web || refuse 'the trial could not be started'
  id="$("${trial[@]}" ps -aq web)"
  ip="$($DOCKER inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$id")"
  for _ in $(seq 1 45); do
    problem="$(page_problem "http://$ip:3000")"
    [[ -n "$problem" ]] || break
    if [[ "$($DOCKER inspect -f '{{.State.Running}}' "$id")" != true ]]; then problem='it crashes while starting'; break; fi
    sleep 2
  done
  if [[ -n "$problem" ]]; then
    $DOCKER logs --tail 25 "$id" >&2 || true
    refuse "in the trial, $problem"
  fi
  change="$(timeout --kill-after=5 60 "${trial[@]}" exec -T web sh -c 'node - database-change /tmp/before.sqlite "$HEALTH_DB_PATH"' <<< "$RELEASE_CHECK")" || refuse 'the database check failed'
  if [[ -n "$change" ]]; then
    [[ -n "$allow_database_change" ]] || refuse "it changes the database ($change), so it could not be undone. If that is fine, run again with --allow-database-change"
    say "This version changes the database ($change), so it will not be undone automatically."
    can_undo=''
  fi
  "${trial[@]}" down --volumes --timeout 2 >/dev/null 2>&1 || true
}

main() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --again) again=yes ;;
      --allow-database-change) allow_database_change=yes ;;
      -*) echo "Unknown option: $1" >&2; exit 1 ;;
      *) BRANCH="$1" ;;
    esac
    shift
  done
  cd "$APP_DIR"
  [[ -f .env ]] || { echo 'No .env found; run deploy/install.sh first.' >&2; exit 1; }
  # The nightly showcase reset takes the same lock, so it cannot stop the app during an update.
  exec 9< "$APP_DIR"
  flock --nonblock 9 || { echo 'Another update or the nightly reset is running. Try again later.' >&2; exit 1; }
  HOST="$(grep '^PUBLIC_HOST=' .env | cut -d= -f2-)"
  DOCKER='docker'
  $DOCKER info >/dev/null 2>&1 || DOCKER='sudo docker'
  RELEASE_CHECK="$(<deploy/release-check.js)"
  git diff --quiet HEAD || { echo 'Files on this server were changed by hand. See: git status' >&2; exit 1; }

  previous="$(git rev-parse HEAD)"
  git fetch --quiet origin "$BRANCH"
  new="$(git rev-parse FETCH_HEAD)"
  if [[ "$new" == "$previous" ]]; then say "Already up to date (${new:0:7})."; exit 0; fi
  git merge-base --is-ancestor "$previous" "$new" || { echo "$BRANCH does not continue from the live version ${previous:0:7}." >&2; exit 1; }
  (umask 077 && mkdir -p releases && touch releases/history.jsonl)
  if [[ -z "$again" ]] && grep "\"to\":\"$new\"" releases/history.jsonl | tail -n 1 | grep -q '"result":"undone"'; then
    echo "${new:0:7} was undone before. Push a repaired version, or run again with --again." >&2
    exit 1
  fi
  [[ -n "$(container web)" ]] || { echo 'The app is not running. Start it first: docker compose up -d' >&2; exit 1; }

  say "Updating ${previous:0:7} -> ${new:0:7}"
  git --no-pager log --oneline "$previous..$new" | head -n 20 || true
  trap on_exit EXIT
  trap 'exit 1' INT TERM HUP
  work="$(mktemp -d)"
  git archive "$new" | tar -x -C "$work"
  cp .env "$work/.env"
  trial=($DOCKER compose -p health-centre-trial --project-directory "$work" -f "$work/compose.yaml" -f "$APP_DIR/deploy/trial.yaml")
  "${trial[@]}" build web || refuse 'it could not be built'

  say 'Taking a verified backup'
  local backup_dir
  backup_dir="$(grep '^BACKUP_HOST_DIR=' .env | cut -d= -f2- || true)"
  local as_root=()
  [[ "$DOCKER" == docker ]] || as_root=(sudo)
  "${as_root[@]}" env BACKUP_HOST_DIR="${backup_dir:-/opt/health-centre/backups}" bash scripts/run-host-backup.sh || refuse 'the backup failed'

  try_new_version

  local older
  older="$($DOCKER image inspect -f '{{.Id}}' health-centre:previous 2>/dev/null)" || older=''
  $DOCKER tag "$($DOCKER inspect -f '{{.Image}}' "$(container web)")" health-centre:previous

  say 'The trial went well. Switching over'
  since="$(date -u +%FT%T.%3NZ)"
  switched=yes
  $DOCKER tag health-centre:next health-centre:local
  git checkout --quiet --detach "$new"
  start_containers || undo
  say "Watching ${new:0:7} for $WATCH_SECONDS seconds"
  watch_new_version || undo
  switched=''
  record live
  say "https://$HOST is healthy on ${new:0:7}. The old version is kept as health-centre:previous."
  # Only the image before the previous one is thrown away, and only if nothing else uses its name.
  if [[ -n "$older" && "$($DOCKER image inspect -f '{{len .RepoTags}}' "$older" 2>/dev/null)" == 0 ]]; then
    $DOCKER image rm "$older" >/dev/null 2>&1 || true
  fi
}

main "$@"
