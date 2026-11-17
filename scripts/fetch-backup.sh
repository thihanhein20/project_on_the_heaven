#!/usr/bin/env bash
# Lists or downloads the encrypted off-server backups made by backup.sh, e.g. on a new droplet.
#   ./scripts/fetch-backup.sh                      list them
#   ./scripts/fetch-backup.sh 20260101T031500Z     download + decrypt into backups/20260101T031500Z/
# Then restore with:  ./scripts/restore.sh backups/20260101T031500Z
# Needs the same BACKUP_S3_* settings and BACKUP_PASSPHRASE in .env as the old server.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
set -a; source .env; set +a
source scripts/lib/offsite.sh

offsite_enabled || { echo "Set BACKUP_S3_BUCKET (and the other BACKUP_S3_* settings) in .env first." >&2; exit 1; }
offsite_setup
mkdir -p backups

if [ $# -eq 0 ]; then
  echo "Off-server backups (newest last):"
  rclone lsf --dirs-only "offsite:" | sed 's|/$||' | sort
  exit 0
fi

stamp="$1"
[[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || { echo "Expected a name like 20260101T031500Z" >&2; exit 1; }
[ -e "backups/$stamp" ] && { echo "backups/$stamp already exists here." >&2; exit 1; }
rclone copy "offsite:$stamp" "/backups/$stamp"
rclone cryptcheck "/backups/$stamp" "offsite:$stamp"
echo "Downloaded and decrypted into backups/$stamp ($(du -sh "backups/$stamp" | cut -f1))."
echo "Restore it with: ./scripts/restore.sh backups/$stamp"
