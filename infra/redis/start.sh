#!/bin/sh
# Starts Redis for Heaven.
# - Users live in /data/users.acl so the per-app users created by the panel survive restarts.
# - "default" is disabled; "heaven_admin" (used only by the panel) always matches REDIS_PASSWORD.
# - Port 6379: plain, only inside the Docker network. Port 6380: TLS, for apps outside.
set -eu
ACL=/data/users.acl
touch "$ACL"
OTHERS=$(grep -v -e '^user heaven_admin ' -e '^user default ' "$ACL" || true)
{
  echo "user default off nopass resetkeys resetchannels -@all"
  echo "user heaven_admin on >${REDIS_PASSWORD:?REDIS_PASSWORD is not set} ~* &* +@all"
  [ -n "$OTHERS" ] && printf '%s\n' "$OTHERS"
} > "$ACL"

# The Redis image only fixes file ownership when /data holds nothing but standard Redis files;
# ours also has users.acl (and restored files arrive owned by root), so set ownership ourselves.
fix_owner() {
  chown -R redis:redis /data
  chmod 600 "$ACL"
}
fix_owner

# Restore (scripts/restore.sh puts the backup at /data/restore.rdb and restarts Redis).
# With appendonly=yes Redis would ignore dump.rdb and start EMPTY, so: load the snapshot with
# AOF off, switch AOF on (Redis rewrites it from the loaded data), shut down cleanly, then start normally.
if [ -f /data/restore.rdb ]; then
  echo "[heaven] restoring Redis data from backup"
  mkdir -p /data/before-restore
  [ -d /data/appendonlydir ] && mv /data/appendonlydir "/data/before-restore/appendonlydir-$(date +%s)"
  mv /data/restore.rdb /data/dump.rdb
  fix_owner
  CLI="redis-cli --user heaven_admin --pass $REDIS_PASSWORD --no-auth-warning"
  docker-entrypoint.sh redis-server --aclfile "$ACL" --appendonly no --port 6379 &
  until $CLI ping 2>/dev/null | grep -q PONG; do sleep 0.5; done
  $CLI config set appendonly yes >/dev/null
  until $CLI info persistence | grep -q "aof_rewrite_in_progress:0" &&
        $CLI info persistence | grep -q "aof_rewrite_scheduled:0" &&
        $CLI info persistence | grep -q "aof_enabled:1"; do sleep 0.5; done
  $CLI shutdown >/dev/null 2>&1 || true
  wait
  echo "[heaven] restore complete ($(ls /data/appendonlydir | wc -l) AOF files written)"
fi

exec docker-entrypoint.sh redis-server \
  --aclfile "$ACL" \
  --appendonly yes --appendfsync everysec \
  --maxmemory "${REDIS_MAXMEMORY:-128mb}" --maxmemory-policy noeviction \
  --port 6379 --tls-port 6380 \
  --tls-cert-file /certs/redis/server.crt --tls-key-file /certs/redis/server.key \
  --tls-ca-cert-file /certs/redis/ca.crt --tls-auth-clients no
