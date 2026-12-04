#!/usr/bin/env bash
# Runs ON THE SERVER, called over SSH by .github/workflows/deploy.yml:
#   bash -s -- <deploy-dir> <phase> [revision] < scripts/deploy-remote.sh
#
# prepare   checks Docker, backs up the running databases and files, and keeps a
#           copy of the current code in .previous/ so a bad release can be undone.
# activate  rebuilds and restarts the stack with the new code, waits for the
#           health check, and rolls back to .previous/ automatically if it fails.
set -euo pipefail

DIR="${1:?deploy directory}"
PHASE="${2:?phase: prepare | activate}"
REVISION="${3:-unknown}"
HEALTH_URL="${HEAVEN_HEALTH_URL:-http://127.0.0.1:8080/healthz}"
HEALTH_TRIES="${HEAVEN_HEALTH_TRIES:-60}" # x 3 s

mkdir -p "$DIR"
cd "$DIR"

log() { echo "[deploy] $*"; }

# Adds an entry to the dashboard's Activity page (best effort).
announce() {
  [ -f scripts/lib/report.sh ] && [ -f .env ] || return 0
  ( set -a; . ./.env; set +a; . scripts/lib/report.sh; report "$@" ) || true
}

# "v0.10.0 “Kite” " from control-panel/release.json (no Node on the server, so sed).
release_label() {
  local f=control-panel/release.json v n
  [ -f "$f" ] || return 0
  v=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$f" | head -n 1)
  n=$(sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$f" | head -n 1)
  [ -n "$v" ] && printf 'v%s “%s” ' "$v" "$n"
  return 0
}

# Builds first, while the old release keeps serving, then restarts what changed. In between, Caddy loads the
# release's Caddyfile, which holds requests while the dashboard restarts instead of failing them.
start_release() {
  docker compose build || return 1
  if [ -n "$(docker compose ps -q caddy 2>/dev/null)" ]; then
    docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
      || log "could not reload Caddy's settings (it keeps the ones it has)"
  fi
  docker compose up -d --remove-orphans
}

healthy() {
  for _ in $(seq 1 "$HEALTH_TRIES"); do
    curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1 && return 0
    sleep 3
  done
  return 1
}

case "$PHASE" in
  prepare)
    command -v docker >/dev/null || { echo "::error::Docker is not installed on the server (curl -fsSL https://get.docker.com | sh)"; exit 1; }
    docker compose version >/dev/null || { echo "::error::'docker compose' is not available for user $(whoami)"; exit 1; }
    command -v rsync >/dev/null || { echo "::error::rsync is not installed on the server (sudo apt-get install -y rsync)"; exit 1; }
    docker info >/dev/null 2>&1 || { echo "::error::User $(whoami) cannot use Docker. Add it to the docker group: sudo usermod -aG docker $(whoami)"; exit 1; }

    if [ -f .env ] && [ -n "$(docker compose ps -q postgres 2>/dev/null)" ]; then
      log "backing up databases and files before deploying"
      ./scripts/backup.sh
    else
      log "no running stack yet: skipping the pre-deploy backup"
    fi

    if [ -f docker-compose.yml ]; then
      log "saving the current release to .previous/ for rollback"
      mkdir -p .previous
      rsync -a --delete --exclude .env --exclude backups --exclude .previous ./ .previous/
    fi
    ;;

  activate)
    if [ ! -f .env ]; then
      echo "::error::No .env on the server yet. One-time setup: ssh in, run 'cd $DIR && ./scripts/init-env.sh', review .env, then run the Deploy workflow again."
      exit 1
    fi

    LABEL="$(release_label)" # read now: a rollback puts the old release.json back
    log "building and starting release ${LABEL}$REVISION"
    if start_release && healthy; then
      echo "$REVISION" > .deployed-revision
      log "release $REVISION is live and healthy"
      announce info deploy.finished "Deployed release ${LABEL}(${REVISION:0:12})"
      docker compose ps
      exit 0
    fi

    echo "::error::Release $REVISION failed its health check"
    docker compose ps || true
    docker compose logs --tail 80 panel || true

    if [ -d .previous ] && [ -f .previous/docker-compose.yml ]; then
      log "rolling back to the previous release ($(cat .deployed-revision 2>/dev/null || echo unknown))"
      rsync -a --delete --exclude .env --exclude backups --exclude .previous .previous/ ./
      if start_release && healthy; then
        log "rollback complete: the previous release is running again"
        announce error deploy.rolled_back "Release ${LABEL}(${REVISION:0:12}) failed its health check, so the previous release was put back"
      else
        echo "::error::Rollback also failed: check the server by hand (docker compose logs)"
      fi
    fi
    exit 1
    ;;

  *)
    echo "unknown phase: $PHASE" >&2
    exit 2
    ;;
esac
