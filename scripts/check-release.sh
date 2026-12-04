#!/usr/bin/env bash
# Checks that a pull request is a new release: a higher version and a new nickname in
# control-panel/release.json, and (when given) a PR title that starts with them.
#
#   scripts/check-release.sh <release.json from the base branch> ["PR title"]
set -euo pipefail

base_file="$1"
title="${2:-}"
head_file="control-panel/release.json"

field() { node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(r[process.argv[2]] ?? ""))' "$1" "$2"; }

base_version=$(field "$base_file" version); base_name=$(field "$base_file" name)
version=$(field "$head_file" version); name=$(field "$head_file" name)
fail=0
err() { echo "::error::$*"; fail=1; }

# A higher version: compare as numbers, part by part.
newer=$(node -e '
  const a = process.argv[1].split(".").map(Number), b = process.argv[2].split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) { console.log((a[i] ?? 0) > (b[i] ?? 0) ? "yes" : "no"); process.exit(0); }
  console.log("no");' "$version" "$base_version")
[ "$newer" = yes ] || err "Bump the version in $head_file: it is $version, and the base branch already has $base_version (see docs/RELEASES.md)."
[ "$name" != "$base_name" ] || err "Give this release a new nickname in $head_file: \"$name\" is the current one (see docs/RELEASES.md)."
grep -q "^## v$version · $name\$" docs/RELEASES.md || err "Add '## v$version · $name' to the top of docs/RELEASES.md."

if [ -n "$title" ]; then
  # Quotes around the nickname are optional: v1.2.0 “Name”, v1.2.0 "Name" and v1.2.0 Name all pass.
  case "$title" in
    "v$version “$name”"* | "v$version \"$name\""* | "v$version $name"*) ;;
    *) err "Start the pull request title with: v$version “$name”" ;;
  esac
fi

[ "$fail" = 0 ] && echo "Release v$version “$name” (was v$base_version “$base_name”)"
exit "$fail"
