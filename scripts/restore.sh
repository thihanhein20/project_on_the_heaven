#!/usr/bin/env bash
# Restores a backup made by backup.sh:  ./scripts/restore.sh backups/20260101T031500Z
# WARNING: overwrites existing data with the same names. Meant for a new or empty server:
# restoring on top of databases that are in use mixes old and new rows.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; source .env; set +a
dir="${1:?usage: restore.sh backups/<timestamp>}"

read -r -p "Restore $dir into the running databases? [y/N] " ok
[ "$ok" = "y" ] || exit 1

gunzip -c "$dir/postgres.sql.gz" | docker compose exec -T postgres psql -q -U "$POSTGRES_USER" -d postgres
docker compose exec -T mongo mongorestore \
  --username "$MONGO_ROOT_USER" --password "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin \
  --archive --gzip --drop < "$dir/mongo.archive.gz"
if [ -f "$dir/redis.rdb" ]; then
  # Redis loads the snapshot on restart (see infra/redis/start.sh for why it needs special care).
  docker compose cp "$dir/redis.rdb" redis:/data/restore.rdb
  [ -f "$dir/redis-users.acl" ] && docker compose cp "$dir/redis-users.acl" redis:/data/users.acl
  docker compose restart redis
fi
if [ -f "$dir/files.tar.gz" ]; then
  docker compose exec -T panel tar -C /data -xzf - < "$dir/files.tar.gz"
fi
echo "Restore complete."
