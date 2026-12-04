#!/usr/bin/env bash
# Dumps every Postgres, MongoDB and Redis database and all stored files into backups/<timestamp>/,
# then (if BACKUP_S3_BUCKET is set in .env) uploads an encrypted copy off the server.
# The result shows up on the dashboard's Server and Activity pages.
# Run daily with cron, e.g.:  15 3 * * * /root/heaven/scripts/backup.sh >> /var/log/heaven-backup.log 2>&1
set -Eeuo pipefail
umask 077  # backups contain password hashes: owner-only
cd "$(dirname "$0")/.."
set -a; source .env; set +a
source scripts/lib/report.sh
source scripts/lib/offsite.sh

# On failure: remove the half-written backup (so it's never mistaken for a good one) and say so on the dashboard.
trap 'rm -rf "${dir:-/nonexistent}"; report error backup.failed "Backup failed at scripts/backup.sh line $LINENO. See /var/log/heaven-backup.log"' ERR

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dir="backups/${stamp}"
mkdir -p "$dir"

# --clean: a restore replaces each database instead of mixing old and new rows.
docker compose exec -T postgres pg_dumpall -U "$POSTGRES_USER" --clean --if-exists | gzip > "$dir/postgres.sql.gz"
# MongoDB only accepts TLS. The tools connect to their own container, so the certificate is not checked.
docker compose exec -T mongo mongodump \
  --username "$MONGO_ROOT_USER" --password "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin \
  --ssl --tlsInsecure \
  --archive --gzip --quiet > "$dir/mongo.archive.gz"
docker compose exec -T panel tar -C /data -czf - files > "$dir/files.tar.gz"
# Redis: a point-in-time snapshot of all keys, plus the per-app users (their passwords are stored hashed).
docker compose exec -T redis sh -c 'redis-cli --user heaven_admin --pass "$REDIS_PASSWORD" --no-auth-warning --rdb /tmp/heaven-backup.rdb >/dev/null 2>&1 && cat /tmp/heaven-backup.rdb' > "$dir/redis.rdb"
docker compose exec -T redis cat /data/users.acl > "$dir/redis-users.acl"

size="$(du -sh "$dir" | cut -f1)"

where=", kept on this server only"
upload_failed=0
if offsite_enabled; then
  if offsite_setup && offsite_upload "$stamp"; then
    where=", encrypted copy uploaded to ${BACKUP_S3_BUCKET}"
  else
    upload_failed=1
    where=", OFF-SERVER UPLOAD FAILED"
  fi
fi

# Keep the last N days of backups on the server.
find backups -mindepth 1 -maxdepth 1 -type d -mtime "+${BACKUP_KEEP_DAYS:-7}" -exec rm -rf {} +
echo "$(date -u +%FT%TZ) backup written to $dir (${size})${where}"
if [ "$upload_failed" = 1 ]; then
  report warn backup.offsite_failed "Backup ${stamp} (${size}) is saved on the server, but uploading the off-server copy failed. See /var/log/heaven-backup.log"
  exit 1
fi
report info backup.finished "Backup ${stamp} finished: ${size}${where}"
