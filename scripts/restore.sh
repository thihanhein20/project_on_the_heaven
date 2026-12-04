#!/usr/bin/env bash
# Restores a backup made by backup.sh:  ./scripts/restore.sh backups/20260101T031500Z
# WARNING: replaces every database with the backup's version (databases created after the backup
# are kept). Meant for a new server, e.g. after the old droplet is lost.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; source .env; set +a
dir="${1:?usage: restore.sh backups/<timestamp>}"

read -r -p "Restore $dir into the running databases? [y/N] " ok
[ "$ok" = "y" ] || exit 1

# The control panel keeps its own database open: stop it while that database is replaced.
docker compose stop panel
gunzip -c "$dir/postgres.sql.gz" | docker compose exec -T postgres psql -q -U "$POSTGRES_USER" -d postgres 2>&1 \
  | grep -v -e 'role "'"$POSTGRES_USER"'" already exists' -e 'current user cannot be dropped' || true
# MongoDB only accepts TLS (see backup.sh).
docker compose exec -T mongo mongorestore \
  --username "$MONGO_ROOT_USER" --password "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin \
  --ssl --tlsInsecure \
  --archive --gzip --drop < "$dir/mongo.archive.gz"
if [ -f "$dir/redis.rdb" ]; then
  # Redis loads the snapshot on restart (see infra/redis/start.sh for why it needs special care).
  docker compose cp "$dir/redis.rdb" redis:/data/restore.rdb
  [ -f "$dir/redis-users.acl" ] && docker compose cp "$dir/redis-users.acl" redis:/data/users.acl
  docker compose restart redis
fi
docker compose start panel
if [ -f "$dir/files.tar.gz" ]; then
  docker compose exec -T panel tar -C /data -xzf - < "$dir/files.tar.gz"
fi
echo "Restore complete."
