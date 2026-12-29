# Releases

Every pull request is one release with a **version** and a **nickname**. The dashboard shows both at the
bottom of the sidebar (and in **Your account** on phones), so you can tell which release a server is running.

## Rules for each pull request

1. Bump `version` in [`control-panel/release.json`](../control-panel/release.json):
   - **minor** (`0.11.0` → `0.12.0`) for new features or visible changes
   - **patch** (`0.11.0` → `0.11.1`) for a fix only
2. Give it a new **nickname**: one word about the sky, flight or weather, following the alphabet
   (after Z, start again at A). A nickname is never reused.
3. Add a section at the **top** of the list below: `## v<version> · <Nickname>`.
4. Start the pull request title with `v<version> “<Nickname>” — `.

CI fails a pull request that doesn't change the version and nickname, or whose notes don't match.

## v0.26.0 · Gale

**The Server page lists every container on the server, with what each one uses.**

- A new **Containers** section: each container's state (running, healthy, restarting, exited…), uptime, restarts,
  CPU share and memory, with network and disk totals on hover. Heaven's own containers come first, then any others
  on the droplet. Also in the API: `GET /api/system/containers` (Server page permission).
- The dashboard never touches Docker itself. A new `docker-proxy` container is the only holder of Docker's socket
  and answers one fixed, read-only question. It can't start, stop or exec anything, and environment variables
  (passwords), commands and mounts never leave it. It sits on its own internal network that only the dashboard
  joins (not `heaven_net`), with a read-only filesystem, no capabilities and a 64 MB memory cap.
- Turn the list off with `DOCKER_PROXY_URL=` in `.env`.

## v0.25.0 · Fog

**Apps can keep their data in PostgreSQL.**

- **New app** asks where the app's data goes: PostgreSQL (the default) or MongoDB. The API and the app's code are
  the same for both. A PostgreSQL app keeps its documents as rows of `documents`, with the JSON in a `jsonb` column,
  so you can query them with SQL.
- Existing apps stay on MongoDB, unchanged: nothing is moved or migrated. Every app is tagged **MongoDB** or
  **PostgreSQL** on the Apps page and its own page.
- **Browse data** shows a PostgreSQL app's collections, fields and users like a MongoDB app's, with the preview as
  SQL rows.
- The Management API takes `"engine": "postgres"` or `"mongo"` when creating an app, and is `mongo` when left out,
  as before. Apps list their `engine`.
- If creating an app fails part way, nothing is left behind (before, a failure while preparing the database could
  leave the app listed).
- Docs: **App Data** has a new section, *PostgreSQL or MongoDB*.

## v0.24.0 · Eddy

**Request limits per address, browser and key, and the client address can't be faked.**

- Every request counts against its IP address (1,200 a minute, or 300 without a login or key), its
  browser login (600) and its key (1,200, from all addresses together). Requests over a limit get `429`
  with `Retry-After`, and the first refusal each minute is listed under Activity. `/healthz` is exempt,
  and App Data keys keep their own per-user limits.
- The limits are set with `RATE_LIMIT_PER_IP`, `RATE_LIMIT_ANONYMOUS`, `RATE_LIMIT_PER_SESSION` and
  `RATE_LIMIT_PER_KEY` in `.env` (`0` turns one off).
- The dashboard trusts `X-Forwarded-For` only from Caddy. Before, a program reaching port 8080 directly
  (an app on the server, or an SSH tunnel) could pick its address, and so dodge the wrong-password limits
  and change what Activity shows.
- Docs: **Errors and limits** has a new **Request limits** section.

## v0.23.0 · Dewpoint

**Databases use the dashboard's Let's Encrypt certificate, so apps can verify them.**

- On a server with a domain (`DASHBOARD_DOMAIN`), PostgreSQL, MongoDB and Redis present the same free certificate
  that Caddy gets for the dashboard. Each renewal reaches them within about ten minutes, without a restart and without
  dropping connections (a new `certs-watch` service copies it; the dashboard has each database load it).
- The "from the internet" connection strings then verify it: `sslmode=verify-full` for PostgreSQL, no
  `tlsAllowInvalidCertificates` for MongoDB, and they use the domain as the host. Strings apps already use keep working.
- The database page says which certificate apps get and until when, and the docs show the settings for this server's
  certificate. Activity notes each switch.
- Servers without a domain keep a self-signed certificate. It now names the server in `subjectAltName` (made again
  once), which clients such as Go require.

## v0.22.1 · Cumulus

**Security fixes from a review of the whole codebase.**

- **PostgreSQL requires TLS from the internet**, like MongoDB and Redis already did. Unencrypted connections from
  outside the server are refused ("no encryption"); apps on the server's own Docker network can still use the
  "same server" string without TLS. The connection strings already ask for TLS, so working apps don't change.
- **Pages on other subdomains can't act as you.** With the dashboard's login cookie, only the dashboard's own pages
  may change things. A form or script on, say, `blog.example.com` next to `heaven.example.com` is refused (`403`).
  Scripts, apps and the server key are not affected.
- **Uploaded files can't run scripts.** Only images, video, audio, fonts, PDF, plain text, CSV, Markdown and JSON
  open in the browser. Everything else, including every XML format (RSS, Atom...), is a sandboxed download.

## v0.22.0 · Barometer

**Pause instead of delete.** A database you created on the Databases page can now be paused and resumed later.
While it is paused nothing is deleted: its user just can't log in, open connections are closed, and Heaven stops
checking it, so it shows as **paused** and never as down. **Resume** lets apps connect again with the same
connection string. Its query console, **Check now** and **Rotate password** wait until it is resumed.

Apps can be paused too, on the app's page: every request to the App Data API then gets `503` with
`"paused": true` until you resume it. Users keep their keys and data. An app's database is paused through the app.
New API endpoints: `POST /api/databases/<id>/pause|resume` and `POST /api/apps/<id>/pause|resume`; databases and
apps now have `paused` and `pausedAt`.

## v0.21.0 · Altitude

**Direct or App, at a glance.** Every database on the Databases page now has a label: **Direct** for one you created
there (apps connect with its connection string) or **App** for one that holds an App Data app's data (apps reach it
with the app's URL and keys). A filter next to "All databases" shows all, only direct or only app databases, with how
many of each; it appears once you have both kinds and remembers your choice. On a database's own page the label
names the app and links to it. The API returns the same as `source` (`"direct"` or `"app"`) and `app`.

## v0.20.0 · Zephyr

**Proofs.** Two of Heaven's rules are now proven in Lean, for every possible input rather than a few test cases:
a storage path Heaven accepts can never leave its bucket (no `..`, however hidden, reaches another bucket or the
server's files), and the CPU alert never fires early, can't flicker on and off, and never stays silent or stuck.
Thousands of cases generated from the proven versions run against the real TypeScript in the unit tests, and a
new **Lean proofs** CI job checks the proofs on every pull request. Nothing new runs on the server. See
`proofs/README.md`.

## v0.19.2 · Yaw

**Server page tiles line up.** Long labels such as "Redis memory" and "Last backup" no longer wrap onto two lines
and push their numbers down, and a tile's state no longer sticks out of narrow tiles: when a tile is too narrow for
the label and the state on one line, the state moves next to the number. The states are now a colored dot and a
word instead of a pill; a warning or a failure shows a warning or error icon instead of the dot, so it stands out.
"Nearly full" is now "Critical", and "Last backup" reads "23h ago" with a smaller "ago". Details under a number
wrap instead of being cut off with "…". The CPU chart shows a dot for a minute with no neighbours, such as the first
minute after a restart, instead of nothing.

## v0.19.1 · Xiphias

**The dashboard no longer goes down when Postgres drops a connection.** When Postgres restarted or closed an idle
connection, the panel stopped with "Connection terminated unexpectedly" and restarted, which dropped requests and
forgot what it keeps in memory, such as login throttles and open encrypted-data viewer links. Heaven's own database
connections, and the ones it uses to create and check your Postgres databases, now log the error, drop the broken
connection and open a new one on the next query.

## v0.19.0 · Whirlwind

**CPU monitoring.** The Server page shows the whole server's CPU, measured every 5 seconds: a tile with the last
5 minutes' average, the cores and what it is right now, and a chart of the last hour, day or week with the average
and peak of each minute. When CPU stays at 90% or more for 10 minutes, the sidebar light turns yellow, the Server
page says so, and the Activity history gets a warning; a deploy or a backup is shorter than that and doesn't warn.
`GET /api/system` includes `cpu`, and `GET /api/system/cpu` returns the history.

## v0.18.0 · Vortex

**New look, part 2: the encrypted data viewer.** The viewer has the new header: the app, a **Read-only** label, who
unlocked it, a **Locks in** countdown with a bar, **Lock now** and a light/dark switch. The unlock screen shows the
numbered steps, the check number, the typed code and how long the request is still valid. **Browse** lists the groups
on the left with their counts, hides empty columns, gives headers readable names, shows colour swatches, and opens a
record's fields in a panel with **Copy JSON**; **Export CSV** works there too. **Query** has an editor with line
numbers and colours, named examples on the right, a results badge, and **Show more** for long results. The viewer
loads its fonts from Heaven only.

## v0.17.0 · Updraft

**New look, part 1: colours, fonts and the sidebar.** The dashboard and the docs use the new Heaven colour codes in
light and dark mode, with Inter for text and JetBrains Mono for code, names and IDs. Both fonts are served by Heaven
itself, so pages still load nothing from other sites. The sidebar shows the server's address under the logo, an
**All systems normal** light that turns yellow or red when a database stops responding or the disk or Redis memory
fills up, how many apps you have, and one card for your account with **Log out**. Stat tiles have icons, and the
Server tiles say **Normal**, **High** or **Nearly full**. The page layouts and the encrypted data viewer follow in
the next releases.

## v0.16.0 · Thermal

**Query encrypted app data like MongoDB.** After the phone approves, the encrypted data viewer has a **Query** tab
next to **Browse**: type `find(...)`, `aggregate([...])`, `countDocuments(...)` or `distinct(...)` as in the MongoDB
shell, with filters (`$gt`, `$in`, `$regex`, `$or`...), sorting, projections and pipeline stages (`$match`, `$group`
with `$sum`, `$avg`, `$min`, `$max`, `$count`, `$unwind`, `$project`...), including totals per month with
`$dateToString`. Example queries are made from the app's own fields. Results show as a table and export as CSV.

Queries run in the page over the records it decrypted, so Heaven still never sees the key or the data. The viewer
stays a single pinned script: the query parser reads values only (no `eval`, no JavaScript in queries), and it can't
change data.

## v0.15.0 · Stratus

**View encrypted app data with your phone's approval.** Apps can encrypt their records on the device, so Heaven
stores only locked blobs. A new **View encrypted data** button on an app's page opens a viewer that links with the
phone, like WhatsApp Web: the page shows a QR code and a check number, the phone approves with Face ID, and sends
its data key sealed for that browser only (P-256 ECDH, HKDF-SHA256, AES-256-GCM). The browser decrypts the records in
the page and shows them grouped and searchable, read-only. Heaven only passes the sealed key along and never sees a key.

Access is for one app user at a time, read-only, for 1 to 60 minutes chosen by the phone, and ends on Lock, closing the
tab, logging out, 15 minutes without activity, or when the phone revokes it. Links live in memory only. A new
permission, **Apps → Unlock encrypted data**, decides who may ask; the phone still decides every time, super admins
included. The viewer page has a strict content security policy and pins its own script. Every request, approval,
refusal, revocation and expiry is in the Activity history, never with a key. New docs page: **Encrypted app data**.

## v0.14.2 · Rainbow

**Log out after inactivity** is now enforced by the server, not only by an open dashboard tab. Before, closing the tab
and opening it again hours later kept you logged in (until the 12-hour limit), because a newly opened page reported no
inactivity, and sessions from apps and the API were never logged out for inactivity. Now the server also checks the
time of each session's last request, so a reopened tab, a laptop that slept, an app and a stolen cookie all end after
the set time. An open tab whose automatic refresh keeps running still logs out as before.

## v0.14.1 · Quasar

New docs page **Monitoring API**: how to read Heaven's status from your own tools with a read-only account instead of
the server key. It covers the role to create, logging in with password and two-factor code, the session and its limits,
and every status endpoint (databases, response times, server, activity, buckets, apps) with example responses and the
permission each needs. The Management API page now explains both ways in and lists `GET /api/system`.

## v0.14.0 · Propeller

The database of an App Data app has an **App view** in the Collections tab: it lists the app's own collections (such
as `jobs` or `expenses`) with their documents, users, size and fields, and previews the documents as the app saved
them, for all users or one. **Raw view** shows how App Data stores them (`documents` and `sequences`), as before.
"Query this collection" opens the App view's query in the console. **Browse data** on an app's page opens the App view.

## v0.13.0 · Overcast

**App Data**: storage for iPhone apps and websites, with no connection string or server key in the app. Create an app
on the new **Apps** page and it gets a private MongoDB database. Each install registers once at
`/data/v1/<app>/register` and gets its own secret key for the Keychain; it can then save, read, list and delete its own
JSON documents, and other devices catch up with a "changes since" sync. Each app has limits for users, storage per
user, document size and requests per minute, and can stop accepting new users once your own devices are in. The Apps
page shows each user's storage and when they were last seen, and can block or delete them. New permissions
`apps.view` and `apps.manage` for roles. The docs have a new App Data page with Swift and JavaScript clients.

The **new logo**: a blue rounded tile with white cloud bars and a gold status light, in the sidebar, login page, docs,
browser tab and home-screen icon. The full logo kit is in `brand/`.

## v0.12.1 · Nimbus

Fixes "log out after inactivity" not logging out: moving the mouse over the dashboard counted as activity, so with
Heaven open beside another app it could stay logged in for hours. Now only clicks, typing, touch and scrolling the
focused window count, as the setting says.

The site no longer shows errors during a deploy. While the dashboard restarts, Caddy holds each request and retries
for up to 30 seconds, so pages load a little slower instead of failing. If it takes longer, a "Heaven is updating" page
reloads itself until the dashboard is back. The new release is built before anything stops.

## v0.12.0 · Monsoon

MongoDB accepts TLS connections only, so its port can be opened to the internet safely. The "from the same server"
connection string now includes the TLS options: apps on `heaven_net` that use the old string need the new one. The
dashboard, health check and backups connect over TLS too. The docs explain how to open one database port and what
`ECONNREFUSED` versus a timeout means. The diagram puts collections or tables that have no links in a grid as wide as the
screen, instead of one tall column that "Fit" shrank until it couldn't be read.

## v0.11.0 · Lark

Public documentation at `/docs`, in the style of a database vendor's docs: guides for PostgreSQL, MongoDB, Redis and file
storage, the storage and management API reference, and a page for AI agents. Agents can read every page as Markdown,
starting from `/llms.txt`. Fixes the README's node-postgres example, which failed with "self-signed certificate".
Also fixes the "you were away" note sometimes disappearing after an idle logout, which made CI fail on `main`.

## v0.10.0 · Kite

Shows the version and nickname at the bottom of the dashboard, in pull requests and in the deploy history.

## v0.9.0 · Jetstream

PR #10 (2026-12-04). Log out after inactivity (15 minutes by default), an easier-to-find 2FA setup and the
account dialog fix.

## v0.8.0 · Iris

PR #9 (2026-12-03). Production basics: log rotation, off-server encrypted backups, server overview and activity
history. Accounts with super admin, admin and custom roles, and two-factor login.

## v0.7.0 · Halo

PR #8 (2026-11-17). Redis as a third database engine.

## v0.6.0 · Gleam

PR #7 (2026-11-14). The Heaven logo.

## v0.5.0 · Firmament

PR #6 (2026-11-14). CI tests and automatic deployment.

## v0.4.0 · Equinox

PR #5 (2026-11-14). Dashboard redesign.

## v0.3.1 · Drift

PR #4 (2026-11-14). Fix dragging tables in the ER diagram.

## v0.3.0 · Cirrus

PR #3 (2026-11-14). Database explorer: tables, ER diagram and query console.

## v0.2.0 · Breeze

PR #2 (2026-11-14). GitHub Codespaces setup for testing Heaven in the cloud.

## v0.1.0 · Aurora

PR #1 (2026-11-14). The first release: self-hosted databases, file storage and latency monitoring.
