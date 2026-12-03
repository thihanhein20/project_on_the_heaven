# Adds an entry to the dashboard's Activity page. Best effort: never fails the calling script.
#   report <info|warn|error> <kind like backup.finished> <message>
report() {
  local level="$1" kind="$2" message="$3" body
  message="$(printf '%s' "$message" | tr '\n' ' ' | sed 's/\\/\\\\/g; s/"/\\"/g')"
  body="$(printf '{"level":"%s","kind":"%s","message":"%s"}' "$level" "$kind" "$message")"
  # The password goes in through a file descriptor so it never shows up in `ps`.
  curl -fsS -m 10 -o /dev/null \
    -H @<(printf 'Authorization: Bearer %s\n' "$ADMIN_PASSWORD") -H "Content-Type: application/json" \
    -d "$body" "${HEAVEN_URL:-http://127.0.0.1:8080}/api/activity" 2>/dev/null \
    || echo "(could not add this to the dashboard's Activity page)" >&2
}
