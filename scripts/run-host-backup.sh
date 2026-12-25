#!/usr/bin/env bash
# Makes one verified backup through the running app. The backup folder is private to the app's
# user, so everything is checked and read through the container, not directly on the host.
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_dir"

newest_backup() {
  docker compose exec -T web sh -c 'ls -1 /var/lib/health/backups/health-centre-*.sqlite 2>/dev/null | sort | tail -n 1'
}

before="$(newest_backup)"
docker compose exec -T web bash /app/scripts/daily-backup.sh
backup="$(newest_backup)"
if [[ -z "$backup" || "$backup" == "$before" ]]; then
  echo 'Backup failed: no new backup file was found.' >&2
  exit 1
fi
echo "$(date -u +%FT%TZ) backup ready: $(basename "$backup")"

if [[ -n "${OCI_BACKUP_BUCKET:-}" ]]; then
  command -v oci >/dev/null || { echo 'OCI upload failed: install and configure OCI CLI first.' >&2; exit 1; }
  copy="$(mktemp)"
  trap 'rm -f "$copy"' EXIT
  docker compose exec -T web cat "$backup" > "$copy"
  oci os object put --bucket-name "$OCI_BACKUP_BUCKET" --name "$(basename "$backup")" --file "$copy" --force >/dev/null
  echo 'Off-VM Object Storage upload completed.'
else
  echo 'No OCI_BACKUP_BUCKET configured; this backup is stored on the VM only.' >&2
fi
