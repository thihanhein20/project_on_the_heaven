#!/usr/bin/env bash
# Runs every time the codespace starts: creates .env once, then starts Heaven.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  command -v openssl >/dev/null || (sudo apt-get update -qq && sudo apt-get install -y -qq openssl)
  ./scripts/init-env.sh localhost >/dev/null
fi

# Docker inside the codespace can take a few seconds to come up.
for _ in $(seq 1 30); do
  docker info >/dev/null 2>&1 && break
  sleep 2
done

# Caddy is not needed here: Codespaces already gives port 8080 an HTTPS address.
docker compose up -d --build postgres mongo panel

cat <<EOF

Heaven is starting (the first build takes a few minutes).
  Open it:  PORTS tab -> port 8080 "Heaven dashboard" -> globe icon
  Login:    $(grep '^ADMIN_EMAIL=' .env | cut -d= -f2- || echo admin@heaven.local)  /  $(grep '^ADMIN_PASSWORD=' .env | cut -d= -f2-)
  (Show them again any time with:  grep -E 'ADMIN_(EMAIL|PASSWORD)' .env)
EOF
