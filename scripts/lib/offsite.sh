# Off-server copies of backups, for when the droplet itself is lost.
# Uses rclone (in Docker, nothing to install) with its "crypt" layer: file contents AND names are
# encrypted on this server with BACKUP_PASSPHRASE before upload, so the storage provider only sees noise.
# Works with DigitalOcean Spaces or any other S3-compatible storage. Settings: see .env.example.
RCLONE_IMAGE="rclone/rclone:1.69.1"

offsite_enabled() { [ -n "${BACKUP_S3_BUCKET:-}" ]; }

offsite_need() {
  if [ -z "${!1:-}" ]; then echo "Set $1 in .env${2:+ ($2)}" >&2; return 1; fi
}

# Returns non-zero (with a message) when a setting is missing.
offsite_setup() {
  offsite_need BACKUP_S3_ENDPOINT "e.g. syd1.digitaloceanspaces.com" || return 1
  offsite_need BACKUP_S3_ACCESS_KEY || return 1
  offsite_need BACKUP_S3_SECRET_KEY || return 1
  offsite_need BACKUP_PASSPHRASE "and keep a copy outside the server" || return 1
  export RCLONE_CONFIG_SPACES_TYPE=s3
  export RCLONE_CONFIG_SPACES_PROVIDER="${BACKUP_S3_PROVIDER:-DigitalOcean}"
  export RCLONE_CONFIG_SPACES_ENDPOINT="$BACKUP_S3_ENDPOINT"
  export RCLONE_CONFIG_SPACES_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY"
  export RCLONE_CONFIG_SPACES_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_KEY"
  export RCLONE_CONFIG_SPACES_ACL=private
  export RCLONE_CONFIG_OFFSITE_TYPE=crypt
  export RCLONE_CONFIG_OFFSITE_REMOTE="spaces:${BACKUP_S3_BUCKET}/${BACKUP_S3_PREFIX:-heaven}"
  # rclone wants the passphrase in its "obscured" form; it goes in through stdin, not the command line.
  RCLONE_CONFIG_OFFSITE_PASSWORD="$(printf '%s' "$BACKUP_PASSPHRASE" | docker run --rm -i "$RCLONE_IMAGE" obscure -)" || return 1
  export RCLONE_CONFIG_OFFSITE_PASSWORD
}

rclone() {
  # Settings are passed by name only (-e NAME), so keys never appear in `ps` or the shell history.
  docker run --rm --network host -v "$PWD/backups:/backups" \
    -e RCLONE_CONFIG_SPACES_TYPE -e RCLONE_CONFIG_SPACES_PROVIDER -e RCLONE_CONFIG_SPACES_ENDPOINT \
    -e RCLONE_CONFIG_SPACES_ACCESS_KEY_ID -e RCLONE_CONFIG_SPACES_SECRET_ACCESS_KEY -e RCLONE_CONFIG_SPACES_ACL \
    -e RCLONE_CONFIG_OFFSITE_TYPE -e RCLONE_CONFIG_OFFSITE_REMOTE -e RCLONE_CONFIG_OFFSITE_PASSWORD \
    "$RCLONE_IMAGE" --config /dev/null "$@"
}

# Uploads backups/<stamp>/ and deletes off-server copies older than BACKUP_OFFSITE_KEEP_DAYS.
offsite_upload() {
  local stamp="$1"
  rclone copy "/backups/$stamp" "offsite:$stamp" || return 1
  # Read it back: every file must be there with the right size and checksum.
  rclone cryptcheck "/backups/$stamp" "offsite:$stamp" --one-way || return 1
  rclone delete --min-age "${BACKUP_OFFSITE_KEEP_DAYS:-30}d" "offsite:" || return 1
}
