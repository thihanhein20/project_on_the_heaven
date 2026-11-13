#!/usr/bin/env bash
# Restores a backup made by backup.sh:  ./scripts/restore.sh backups/20260101T031500Z
# WARNING: overwrites existing data with the same names.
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
if [ -f "$dir/files.tar.gz" ]; then
  docker compose exec -T panel tar -C /data -xzf - < "$dir/files.tar.gz"
fi
echo "Restore complete."
