#!/bin/sh
# The TLS certificate of PostgreSQL, MongoDB and Redis.
#
#   generate.sh           pick the certificate and give each database its copy (before they start)
#   generate.sh --watch   keep checking for a renewed certificate (the certs-watch service)
#
# Which certificate:
#   1. Caddy's certificate for DASHBOARD_DOMAIN, when Caddy has one (Let's Encrypt). Apps verify it like any
#      website. Caddy renews it; --watch copies each renewal here and the dashboard tells the databases to
#      load it (no restart, no dropped connections).
#   2. Otherwise a self-signed certificate for PUBLIC_HOST, made here. Encrypts, but apps can't verify it.
#
# /status/info says which one is in use, for the dashboard (connection strings, docs, reloading the databases).
# The dashboard only sees /status: the private keys stay in the certs volume.
set -eu
umask 077

CADDY_CERTS=/caddy-data/caddy/certificates   # Caddy keeps them under caddy/ in its /data volume
DOMAIN=$(printf '%s' "${DASHBOARD_DOMAIN:-localhost}" | tr '[:upper:]' '[:lower:]')
HOST=${PUBLIC_HOST:-localhost}
INFO=/status/info

log() { echo "[certs] $*"; }

# The self-signed certificate: made once, again only when it doesn't name PUBLIC_HOST (or predates subjectAltName).
self_signed() {
  case "$HOST" in
    *:*) check=-checkip; san="IP:$HOST" ;;                  # IPv6
    *[!0-9.]*) check=-checkhost; san="DNS:$HOST" ;;
    *) check=-checkip; san="IP:$HOST" ;;
  esac
  if [ -f /certs/ca.crt ] && openssl x509 -in /certs/ca.crt -noout "$check" "$HOST" 2>/dev/null | grep -q "does match" \
     && openssl x509 -in /certs/ca.crt -noout -ext subjectAltName 2>/dev/null | grep -q .; then
    return 0
  fi
  log "making a self-signed certificate for $HOST"
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=$HOST" -addext "subjectAltName=$san" \
    -keyout /certs/ca.key.new -out /certs/ca.crt.new 2>/dev/null
  mv -f /certs/ca.key.new /certs/ca.key
  mv -f /certs/ca.crt.new /certs/ca.crt
}

# Prints "<issuer folder> <certificate file>" for the newest usable certificate Caddy holds for DOMAIN:
# a public authority's first, Caddy's own local one (localhost installs) otherwise.
from_caddy() {
  for want in public local; do
    for crt in $(ls -t "$CADDY_CERTS"/*/"$DOMAIN"/"$DOMAIN".crt 2>/dev/null); do
      issuer=$(basename "$(dirname "$(dirname "$crt")")")
      if [ "$issuer" = local ]; then [ "$want" = local ] || continue; else [ "$want" = public ] || continue; fi
      key=${crt%.crt}.key
      [ -f "$key" ] || continue
      openssl x509 -in "$crt" -noout -checkend 0 >/dev/null 2>&1 || continue                  # expired
      [ "$(openssl x509 -in "$crt" -noout -pubkey 2>/dev/null)" = "$(openssl pkey -in "$key" -pubout 2>/dev/null)" ] || continue
      echo "$issuer $crt"
      return 0
    done
  done
  return 1
}

fingerprint() { openssl x509 -in "$1" -noout -fingerprint -sha256 | cut -d= -f2; }

# put <source> <destination> <owner>: replaces the file in one step, so a database never reads half of it.
put() {
  cp "$1" "$2.new"
  chown "$3" "$2.new"
  chmod 600 "$2.new"
  mv -f "$2.new" "$2"
}

# install <certificate chain> <key> <kind> <issuer name> <host>
install_cert() {
  # Postgres (alpine image) runs as uid 70, MongoDB and Redis as uid 999; each needs its own copy of the key,
  # in a folder only that database can open.
  mkdir -p /certs/pg /certs/mongo /certs/redis
  chown 70:70 /certs/pg
  chown 999:999 /certs/mongo
  chown 999:1000 /certs/redis
  chmod 700 /certs/pg /certs/mongo /certs/redis
  put "$1" /certs/pg/server.crt 70:70
  put "$2" /certs/pg/server.key 70:70
  cat "$2" "$1" > /certs/mongo/mongo.pem.tmp
  put /certs/mongo/mongo.pem.tmp /certs/mongo/mongo.pem 999:999
  rm -f /certs/mongo/mongo.pem.tmp
  put "$1" /certs/mongo/ca.crt 999:999
  put "$1" /certs/redis/server.crt 999:1000
  put "$2" /certs/redis/server.key 999:1000
  put "$1" /certs/redis/ca.crt 999:1000

  expires=$(date -u -d "$(openssl x509 -in "$1" -noout -enddate | cut -d= -f2)" +%Y-%m-%dT%H:%M:%SZ)
  mkdir -p /status
  chmod 755 /status
  printf 'kind=%s\nissuer=%s\nhost=%s\nexpires=%s\nfingerprint=%s\n' "$3" "$4" "$5" "$expires" "$(fingerprint "$1")" > "$INFO.new"
  chmod 644 "$INFO.new"
  mv -f "$INFO.new" "$INFO"
  log "databases use the $4 certificate for $5 (valid until $expires)"
}

# Installs the certificate that should be in use, unless it already is (or always, with "force").
refresh() {
  if found=$(from_caddy); then
    issuer=${found%% *}
    crt=${found#* }
    case "$issuer" in
      local) kind=local; name="Caddy local" ;;
      *letsencrypt*) kind=public; name="Let's Encrypt" ;;
      *zerossl*) kind=public; name="ZeroSSL" ;;
      *) kind=public; name=$issuer ;;
    esac
    key=${crt%.crt}.key
    host=$DOMAIN
  else
    self_signed
    crt=/certs/ca.crt key=/certs/ca.key kind=self-signed name=self-signed host=$HOST
  fi
  if [ "${1:-}" != force ] && [ -f "$INFO" ] && grep -qx "fingerprint=$(fingerprint "$crt")" "$INFO"; then
    return 0
  fi
  # Copy Caddy's files first: it may replace them while we read.
  cp "$crt" /certs/candidate.crt
  cp "$key" /certs/candidate.key
  install_cert /certs/candidate.crt /certs/candidate.key "$kind" "$name" "$host"
  rm -f /certs/candidate.crt /certs/candidate.key
}

chmod 600 /certs/ca.key 2>/dev/null || true
case "${1:-}" in
  --watch)
    trap 'exit 0' TERM INT
    log "checking for a renewed certificate every ${CERT_CHECK_SECONDS:-600} seconds"
    while :; do
      # A separate process, so any failed step stops that check (set -e) instead of half-installing.
      sh "$0" --check || log "could not check the certificate (will try again)"
      sleep "${CERT_CHECK_SECONDS:-600}" &
      wait $!
    done
    ;;
  --check) refresh ;;
  *) refresh force ;;
esac
