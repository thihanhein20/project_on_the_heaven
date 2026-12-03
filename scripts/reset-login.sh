#!/usr/bin/env bash
# Locked out of the dashboard (forgotten password, lost phone)? Run this on the server:
#   ./scripts/reset-login.sh you@example.com
# It gives the account a new temporary password, turns off its two-factor login and reactivates it.
# You'll be asked to choose a new password at the next login.
set -euo pipefail
cd "$(dirname "$0")/.."
email="${1:?usage: ./scripts/reset-login.sh <email>}"
docker compose exec -T panel node dist/cli.js reset-login "$email"
