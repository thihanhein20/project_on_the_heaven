# Working on Heaven

## Git and pull requests
- Work on `claude/dev` and open pull requests into `main`. The owner merges them (squash merge).
- Commits are authored by `Thi Han Hein <39163166+thihanhein20@users.noreply.github.com>`.
- Do not add Claude as a contributor: no `Co-Authored-By` or `Claude-Session` trailers in commits, and no
  "Generated with Claude Code" footer or session link in pull request descriptions.

## Every pull request is a release
- Bump `version` in `control-panel/release.json` (minor for features, patch for fixes) and give it a new
  one-word nickname about the sky, flight or weather, next in the alphabet. Never reuse a nickname.
- Add `## v<version> · <Nickname>` with a short summary at the top of the list in `docs/RELEASES.md`.
- Start the PR title with `v<version> “<Nickname>” — ` and say the version and nickname in the PR description.
- CI (`scripts/check-release.sh`) fails a pull request that skips any of this.
- In chat, end each reply about a change with the version and nickname it goes into, for example:
  `Release: v0.10.0 “Kite”`.

## Public documentation
- The docs served at `/docs` (and `/llms.txt` for agents) are the Markdown files in `control-panel/docs/`, listed in
  `NAV` in `control-panel/src/docs.ts`. When an API, limit or connection detail changes, update the page in the same PR.
- Test code examples against a running stack before documenting them.
