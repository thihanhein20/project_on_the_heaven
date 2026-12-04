#!/usr/bin/env bash
# Tests scripts/deploy-remote.sh with a stand-in `docker` command, so no real
# server or Docker daemon is needed. Run: bash scripts/tests/deploy-remote.test.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fails=0
pass() { echo "ok - $1"; }
fail() { echo "not ok - $1"; fails=$((fails + 1)); }

# --- fake docker: logs calls; behaviour controlled by FAKE_* env vars ---
mkdir -p "$WORK/bin"
cat > "$WORK/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_LOG"
case "$*" in
  "info") exit 0 ;;
  "compose version") echo "Docker Compose version v2" ;;
  "compose ps -q postgres"|"compose ps -q caddy") [ "${FAKE_RUNNING:-0}" = 1 ] && echo abc123 ;;
  compose\ up*)
    # The "release" decides if it is healthy: a file named BROKEN in the deploy dir simulates a bad build.
    if [ -f BROKEN ]; then echo down > "$FAKE_HEALTH_FILE"; else echo up > "$FAKE_HEALTH_FILE"; fi ;;
  *) : ;;
esac
FAKE
cat > "$WORK/bin/curl" <<'FAKE'
#!/usr/bin/env bash
[ "$(cat "$FAKE_HEALTH_FILE" 2>/dev/null)" = up ]
FAKE
chmod +x "$WORK/bin/"*
export PATH="$WORK/bin:$PATH" FAKE_LOG="$WORK/docker.log" FAKE_HEALTH_FILE="$WORK/health" HEAVEN_HEALTH_TRIES=2
sleep() { :; }; export -f sleep

SERVER="$WORK/server/heaven"
release() { # copy the repo as a "release", optionally marked broken
  mkdir -p "$SERVER"
  rsync -a --delete --exclude .git --exclude .env --exclude backups --exclude .previous --exclude .deployed-revision \
    --exclude node_modules "$ROOT/" "$SERVER/"
  [ "${1:-}" = broken ] && touch "$SERVER/BROKEN" || rm -f "$SERVER/BROKEN"
}
run() { bash "$ROOT/scripts/deploy-remote.sh" "$SERVER" "$@"; }

# 1. First deploy without .env: clear error, no crash
release
run prepare r1 >/dev/null
if out=$(run activate r1 2>&1); then fail "first deploy without .env should fail"; else
  grep -q "No .env on the server" <<<"$out" && pass "first deploy without .env explains the one-time setup" || fail "missing .env message"; fi

# 2. Healthy deploy goes live and records the revision
cp "$ROOT/.env.example" "$SERVER/.env"
run prepare r1 >/dev/null && run activate r1 >/dev/null && [ "$(cat "$SERVER/.deployed-revision")" = r1 ] \
  && pass "healthy release r1 goes live" || fail "healthy release r1"

# 3. Prepare backs up a running stack and snapshots the release
: > "$FAKE_LOG"
FAKE_RUNNING=1 run prepare r2 >/dev/null
grep -q "exec -T postgres pg_dumpall" "$FAKE_LOG" && pass "running stack is backed up before deploying" || fail "no backup taken"
[ -f "$SERVER/.previous/docker-compose.yml" ] && [ ! -e "$SERVER/.previous/.env" ] \
  && pass "previous release snapshotted (without .env)" || fail "snapshot missing or contains .env"

# 4. Broken release fails the health check and is rolled back
release broken
if run activate r2 >/dev/null 2>&1; then fail "broken release should fail"; else pass "broken release r2 is reported as failed"; fi
[ ! -f "$SERVER/BROKEN" ] && [ "$(cat "$SERVER/.deployed-revision")" = r1 ] && [ "$(cat "$FAKE_HEALTH_FILE")" = up ] \
  && pass "rolled back to r1 and healthy again" || fail "rollback did not restore r1"
[ -f "$SERVER/.env" ] && pass ".env survives deploys and rollbacks" || fail ".env was lost"

release
# 5. With Caddy running, it loads the new settings after the build and before anything restarts
: > "$FAKE_LOG"
FAKE_RUNNING=1 run activate r3 >/dev/null
order=$(grep -n -e "compose build" -e "caddy reload" -e "compose up" "$FAKE_LOG" | cut -d: -f2 | awk '{print $3}' | tr '\n' ' ')
[ "$order" = "build exec up " ] && pass "build, then reload Caddy, then restart" || fail "wrong order: $order"

echo
[ "$fails" -eq 0 ] && echo "all deploy tests passed" || { echo "$fails deploy test(s) failed"; exit 1; }
