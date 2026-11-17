#!/usr/bin/env bash
# Creates .env with strong random secrets. Run once on the server.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f .env ]; then
  echo ".env already exists, not overwriting." >&2
  exit 1
fi

rand() { openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c "$1"; }

public_host="${1:-$(curl -fsS --max-time 3 https://api.ipify.org 2>/dev/null || echo localhost)}"
admin_password="$(rand 24)"
# Your email for the first super admin account:  ADMIN_EMAIL=you@example.com ./scripts/init-env.sh
admin_email="${ADMIN_EMAIL:-admin@heaven.local}"
case "$admin_email" in *[!A-Za-z0-9.@_+-]*|*'|'*) echo "ADMIN_EMAIL contains unexpected characters" >&2; exit 1 ;; esac

sed \
  -e "s|^ADMIN_EMAIL=.*|ADMIN_EMAIL=${admin_email}|" \
  -e "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=${admin_password}|" \
  -e "s|^SECRET_KEY=.*|SECRET_KEY=$(openssl rand -hex 32)|" \
  -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(rand 32)|" \
  -e "s|^MONGO_ROOT_PASSWORD=.*|MONGO_ROOT_PASSWORD=$(rand 32)|" \
  -e "s|^REDIS_PASSWORD=.*|REDIS_PASSWORD=$(rand 32)|" \
  -e "s|^BACKUP_PASSPHRASE=.*|BACKUP_PASSPHRASE=$(rand 40)|" \
  -e "s|^PUBLIC_HOST=.*|PUBLIC_HOST=${public_host}|" \
  .env.example > .env
chmod 600 .env

echo "Created .env (PUBLIC_HOST=${public_host})"
echo "Dashboard login (super admin):  ${admin_email}  /  ${admin_password}"
echo "Save it in your password manager. It is also stored in .env."
echo "Once logged in: turn on two-factor login under your name (bottom left), and add people on the Team page."
echo
echo "Also save a copy of the whole .env file somewhere safe (password manager):"
echo "SECRET_KEY and BACKUP_PASSPHRASE are needed to restore backups on a new server."
