#!/usr/bin/env bash
# Dumps every Postgres, MongoDB and Redis database and all stored files into backups/<timestamp>/.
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
# Redis: a point-in-time snapshot of all keys, plus the per-app users (their passwords are stored hashed).
docker compose exec -T redis sh -c 'redis-cli --user heaven_admin --pass "$REDIS_PASSWORD" --no-auth-warning --rdb /tmp/heaven-backup.rdb >/dev/null 2>&1 && cat /tmp/heaven-backup.rdb' > "$dir/redis.rdb"
docker compose exec -T redis cat /data/users.acl > "$dir/redis-users.acl"

# Keep the last N days of backups.
find backups -mindepth 1 -maxdepth 1 -type d -mtime "+${BACKUP_KEEP_DAYS:-7}" -exec rm -rf {} +
echo "$(date -u +%FT%TZ) backup written to $dir ($(du -sh "$dir" | cut -f1))"
