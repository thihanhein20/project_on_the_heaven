#!/usr/bin/env bash
# Dumps every Postgres and MongoDB database and all stored files into backups/<timestamp>/.
# Run daily with cron, e.g.:  15 3 * * * /root/heaven/scripts/backup.sh >> /var/log/heaven-backup.log 2>&1
set -euo pipefail
umask 077  # backups contain password hashes: owner-only
cd "$(dirname "$0")/.."
set -a; source .env; set +a

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dir="backups/${stamp}"
mkdir -p "$dir"

docker compose exec -T postgres pg_dumpall -U "$POSTGRES_USER" | gzip > "$dir/postgres.sql.gz"
docker compose exec -T mongo mongodump \
  --username "$MONGO_ROOT_USER" --password "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin \
  --archive --gzip --quiet > "$dir/mongo.archive.gz"
docker compose exec -T panel tar -C /data -czf - files > "$dir/files.tar.gz"

# Keep the last N days of backups.
find backups -mindepth 1 -maxdepth 1 -type d -mtime "+${BACKUP_KEEP_DAYS:-7}" -exec rm -rf {} +
echo "$(date -u +%FT%TZ) backup written to $dir ($(du -sh "$dir" | cut -f1))"
