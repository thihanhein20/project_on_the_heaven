<p align="center"><img src="control-panel/public/logo.svg" width="120" alt="Heaven logo" /></p>

# Heaven: your own database platform

A small self-hosted "database as a service" for your personal apps. It runs on your own
server (e.g. a DigitalOcean droplet), so no third-party database company is involved.

- **PostgreSQL 17**, **MongoDB 8** and **Redis 8** servers
- **Control panel** (web dashboard + API): create a database with one click. Each one gets its
  own user and password and can't see any other app's data.
- **File storage**: a Google-Drive-style file browser plus an upload/download API. Each project
  gets its own **bucket** (folder space) with its own API key. Your apps upload a file and save
  the returned path in their database.
- **App Data**: storage for iPhone apps and websites without a backend. Each install registers,
  gets its own key and can only see its own documents, which sync between devices. No connection
  string or server key ever goes into the app. Guide with Swift and JavaScript at `/docs/app-data`.
- **Database explorer**: for each database, see its tables (or MongoDB collections) with columns,
  types and keys, preview the data, view an **ER diagram** of the relationships, and run queries in a
  built-in **query console** (SQL for PostgreSQL, mongosh-style commands for MongoDB).
- **Latency monitor**: every database is checked every 30s. The dashboard shows current
  response time, 24h average and p95, uptime %, a chart, and recent failures.
- **TLS** on database connections, **HTTPS** dashboard (Caddy + Let's Encrypt)
- **Server page**: CPU (with a chart and a warning when it stays high), disk, memory, swap and Redis memory, every container on the
  server with its state, CPU and memory (through a read-only Docker proxy), plus how much space every database and
  bucket uses. A banner warns on every page when the disk or Redis memory is nearly full.
- **Activity history**: logins and wrong passwords, databases and buckets created or deleted,
  password and key changes, databases going down and coming back, backups and deploys.
  Stored in Heaven's own database, so it survives restarts and deploys.
- **Rotate password**: one click gives a database's user a new password; the old one stops working.
- **Accounts and roles**: super admin, admin and your own roles, limited to chosen databases and
  buckets. Email + password login with optional (or required) Google Authenticator 2FA.
- **Backups**: `scripts/backup.sh` dumps all databases and files and can upload an **encrypted**
  copy to DigitalOcean Spaces (or any S3-compatible storage). `scripts/fetch-backup.sh` and
  `scripts/restore.sh` bring them back on a new server.
- **Logs** of every container are capped (3 × 10 MB), so they can't fill the disk.

```
 your apps ──(connection string)──▶ Postgres / MongoDB / Redis ◀──(ping every 30s)──┐
     │                                                                      control panel ◀── you (browser)
     └──(HTTPS + bucket API key)──▶ /storage/<bucket>/<path>  (files on disk) ┘
 iPhone apps / websites ──(HTTPS + per-install key)──▶ /data/v1/<app>/...  (MongoDB app_<app>)
```

## Try it in GitHub Codespaces (nothing runs on your computer)

1. On the repo page, click **Code → Codespaces → Create codespace on main**.
2. Wait a few minutes. The codespace creates `.env` with random secrets and starts
   PostgreSQL, MongoDB, Redis and the control panel by itself (see `.devcontainer/`).
3. Open the **PORTS** tab, find port **8080 "Heaven dashboard"**, and click the globe icon.
4. Log in with the email and password printed in the terminal (or run `grep -E 'ADMIN_(EMAIL|PASSWORD)' .env`).

The link is private to your GitHub account. Codespaces stops itself when idle and keeps
your data until you delete the codespace. Only the dashboard and the storage API (HTTPS)
are reachable from outside. Database ports are not, so test apps from inside the codespace.

## Quick start (local)

```bash
./scripts/init-env.sh localhost    # creates .env with random secrets, prints the admin password
# for plain-http local testing, set COOKIE_SECURE=false in .env
docker compose up -d --build
```

Open http://localhost:8080, log in, and create a database.

To put it on DigitalOcean, follow **[docs/DEPLOY_DIGITALOCEAN.md](docs/DEPLOY_DIGITALOCEAN.md)**.

## Using a database from your app

The full guide for apps and AI agents is served by Heaven itself at **`/docs`** (for example
`https://heaven.example.com/docs`), with an index for agents at **`/llms.txt`**. Its source is in
[`control-panel/docs/`](control-panel/docs/).

Each database's page shows two connection strings:

| String | Use it when |
|---|---|
| **From the internet** | Your app runs somewhere else (another droplet, Vercel, your laptop). Needs `POSTGRES_BIND`/`MONGO_BIND=0.0.0.0` and a firewall. |
| **From the same server** | Your app runs on the same droplet in Docker and joins the `heaven_net` network. Fastest and nothing is exposed. |

Put the string in your app's `.env` and use any normal driver. With a domain (`DASHBOARD_DOMAIN`), the databases use
the dashboard's Let's Encrypt certificate and the strings verify it (`sslmode=verify-full`), so drivers need no TLS
options:

```js
// PostgreSQL (node-postgres). psql/psycopg: add sslrootcert=system to check against the system's authorities.
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await pool.query("select now()");
```

```js
// Redis (node-redis). Every key must start with the database's prefix, e.g. "app_cache:"
import { createClient } from "redis";
const redis = createClient({ url: process.env.REDIS_URL });
await redis.connect();
await redis.set("app_cache:session:42", "token", { EX: 3600 });
// ioredis can add the prefix for you: new Redis(process.env.REDIS_URL, { keyPrefix: "app_cache:" })
```

```js
// MongoDB (official driver or mongoose)
import { MongoClient } from "mongodb";
const client = await MongoClient.connect(process.env.MONGO_URL);
await client.db().collection("posts").insertOne({ title: "hello" });
```

Without a domain the certificate is self-signed: connections are encrypted but drivers can't verify them, so
node-postgres needs `sslmode=no-verify` and Redis clients `rejectUnauthorized: false`. The docs at `/docs` show the
settings for your server's certificate.

An app on the same droplet joins the network in its own `docker-compose.yml`:

```yaml
services:
  myapp:
    build: .
    environment:
      DATABASE_URL: postgresql://blog_user:...@postgres:5432/blog
    networks: [heaven_net]
networks:
  heaven_net:
    external: true
```

## File storage

In the dashboard's **Storage** tab, create a bucket per project (for example `blog-uploads`).
Inside it you can make folders, upload by button or drag and drop, download, rename, delete,
and copy a file's path or link. Each bucket has:

- an **API key** (`hvn_...`) that your app's server sends as `Authorization: Bearer <key>`.
  One key only works for its own bucket.
- a visibility setting:
  - **Private** (default): downloading needs the key, or a **temporary signed link** you create
    for a set time (for example 1 hour).
  - **Public**: anyone with a file's URL can download it, which suits images on a website.
    Listing and uploading still need the key.

**The pattern for your apps:** upload, then store the returned `path` in your database.

```js
const BUCKET = "blog-uploads";
const auth = { Authorization: `Bearer ${process.env.HEAVEN_KEY}` };

// Upload (PUT the raw bytes to the path you want)
const res = await fetch(`${process.env.HEAVEN_URL}/storage/${BUCKET}/${encodeURI(`avatars/${user.id}.png`)}`, {
  method: "PUT", headers: auth, body: fileBuffer,
});
const { path } = await res.json();                       // "avatars/42.png"
await db.query("update users set avatar_path = $1 where id = $2", [path, user.id]);

// Show it later. Public bucket: build the URL. Private bucket: get a temporary link.
const { url } = await fetch(`${process.env.HEAVEN_URL}/storage/${BUCKET}/sign`, {
  method: "POST", headers: { ...auth, "Content-Type": "application/json" },
  body: JSON.stringify({ path: user.avatar_path, expiresIn: 3600 }),
}).then((r) => r.json());
```

Keep the API key on your server. Never put it in browser or mobile app code. If a browser needs
to upload, send the file to your own backend first, which then forwards it to Heaven.

Files are stored on the droplet's disk in the `heaven_files` Docker volume. Uploads are written
to a temporary file and then moved into place, so a failed upload never leaves half a file.
The maximum size per file is `MAX_UPLOAD_MB` (default 500).

## Database explorer

Click a database on the dashboard to open its page:

| Tab | What you get |
|---|---|
| **Overview** | Latency stats and chart, connection strings, delete |
| **Tables** / **Collections** / **Keys** | Every table with columns, types, nullability, defaults, primary/foreign/unique keys, what it references and what references it, plus a 50-row data preview. For MongoDB, fields are inferred from a sample of 50 documents. For Redis: up to 500 keys with type, expiry and memory size, and the value of the selected key. |
| **Diagram** | ER diagram: foreign keys drawn with crow's-foot (many) and bar (one) ends. Drag tables to arrange (remembered per browser), zoom, auto-layout, download as SVG. MongoDB links are guessed from names like `userId` → `users` and drawn dashed. |
| **Query** | Console with history, `Ctrl/⌘ + Enter` to run (or run just the selected text), results grid with CSV download, errors pointing at the exact line and column |

The console and explorer always connect as **that database's own user**, so they can only see and
change that one database. Each run is its own session (a `BEGIN` in one run doesn't carry over to
the next), statements time out after 30 seconds, and at most 1,000 rows are returned per result.
Redis commands work like `redis-cli`: one per line, with "quotes" for values containing spaces. If a
line fails, the lines before it have already run, and their results are shown with the error.
MongoDB commands are read as data, never executed as JavaScript on Heaven's server. Supported:
`find` (with `sort`, `skip`, `limit`, `project`), `findOne`, `aggregate`, `insertOne/Many`,
`updateOne/Many`, `replaceOne`, `deleteOne/Many`, `countDocuments`, `distinct`, `createIndex`,
`getIndexes`, `drop`, `db.createCollection(...)`, `db.runCommand(...)` and `show collections`.

## Accounts, roles and two-factor login

Everyone logs in with their own **email and password**, plus a 6-digit code from
**Google Authenticator** (or 1Password, Apple Passwords, Authy) if two-factor login is on.

- **Super admin**: everything, including other super admin accounts and security settings.
  The first one is created on first start from `ADMIN_EMAIL` / `ADMIN_PASSWORD` in `.env`.
- **Admin**: everything except super admin accounts and security settings.
- **Custom roles** (Team page → New role): pick what the role may do and on which databases and
  buckets. For example, a "Blog developer" role that can query `blog_postgres` and upload to
  `blog-uploads`, without seeing database passwords or any other project.

| Permission | Allows |
|---|---|
| Databases: View / See passwords / Query & browse / Create / Rotate passwords / Delete | What it says. Without "See passwords", connection strings come back as `user:********@host` |
| Storage: View & download / Upload & change files / Create / API keys & settings | Buckets and their files; only "API keys & settings" sees a bucket's key |
| Server page, Activity | Those pages. Limited roles only see activity about their own databases and buckets |
| Accounts & roles | Built-in roles only |

Databases and buckets outside someone's role answer "not found", as if they didn't exist.

**New accounts** get a temporary password (shown once) and must choose their own at first login.
**Two-factor login** is turned on under your name (bottom left of the dashboard): scan the QR code,
type a code, and save the 10 one-time **recovery codes** for when you lose your phone. A super admin
can make it required for everyone (Team → Security), and can turn it off for someone who lost their phone.

**Locked out?** On the server: `./scripts/reset-login.sh you@example.com` gives that account a new
temporary password and turns off its two-factor login.

**Scripts** (backup.sh, deploys, your own automation) use the server key:
`Authorization: Bearer <ADMIN_PASSWORD>`. It acts as a super admin, so keep `.env` private.

Everything is recorded on the Activity page with who did it: logins, wrong passwords and codes,
accounts and roles created or changed, 2FA turned on or off, recovery codes used.

## Tests and automatic deployment

Every push to `claude/dev` and every pull request into `main` runs CI: type-checks, unit tests,
integration tests against a real Docker stack, and browser tests of the dashboard. When CI passes
on `main` (after a merge), the **Deploy** workflow backs up the server, uploads the new version,
rebuilds it and checks its health, rolling back automatically if something is wrong.
Setup and details: **[docs/CI_CD.md](docs/CI_CD.md)**.

Two rules are also **proven** in [Lean](https://lean-lang.org), for every possible input rather than a few
test cases: a storage path that Heaven accepts can never leave its bucket, and the CPU alert never fires
early, never flickers and never stays silent. CI checks the proofs and runs the real TypeScript against
thousands of cases generated from the proven versions. See **[proofs/README.md](proofs/README.md)**.

Each pull request is a release with a version and a nickname, like **v0.26.0 · Gale**. The dashboard shows
the running release at the bottom of the sidebar. The list and the rules are in **[docs/RELEASES.md](docs/RELEASES.md)**.

## How it's put together

| Path | What |
|---|---|
| `docker-compose.yml` | All services: `certs` and `certs-watch` (the databases' TLS certificate), `postgres`, `mongo`, `redis`, `panel`, `docker-proxy`, `caddy` |
| `infra/docker-proxy/proxy.mjs` | The only holder of Docker's socket: answers one read-only question (which containers, and what they use) for the Server page |
| `control-panel/src/` | TypeScript (Fastify) API + latency monitor |
| `infra/certs/generate.sh` | Gives the databases Caddy's Let's Encrypt certificate (or a self-signed one) and copies each renewal |
| `control-panel/src/engines/` | How databases/users are created, dropped and pinged for each engine |
| `control-panel/src/storage*.ts` | File storage: safe path handling, upload/download, signed links, bucket API |
| `control-panel/src/explorer.ts`, `mongo-shell.ts`, `redis-shell.ts` | Schema reading, query console, mongosh-style and redis-cli-style parsers |
| `control-panel/src/activity.ts`, `system.ts` | Activity history; disk, memory and size measurements |
| `control-panel/public/` | Dashboard (plain HTML/CSS/JS, no build step) |
| `scripts/` | `init-env.sh`, `backup.sh`, `fetch-backup.sh`, `restore.sh`, `deploy-remote.sh` |

**Isolation.** For Postgres, each database gets an owner role and `CONNECT` is revoked from
everyone else. For MongoDB, each database gets a user with `dbOwner` on that database only.
For Redis, which has no separate databases, each database is an ACL user that may only touch keys
and pub/sub channels starting with `<name>:`. Commands that act on the whole server or reveal other
apps' key names are removed: `FLUSHALL`, `KEYS`, `SCAN`, `CONFIG`, `INFO`, `SELECT`, search indexes and similar.
Each rule was checked against a running Redis 8. Redis has one shared memory limit
(`REDIS_MAXMEMORY`, default 128 MB). When it's full, writes fail instead of evicting another
app's keys.
I tested this: an app's user can't connect to or write into another app's database.

**Passwords.** App passwords are generated randomly and stored encrypted (AES-256-GCM, key
derived from `SECRET_KEY`) so the dashboard can show the connection string again later.
**Don't change `SECRET_KEY` after creating databases.**

**Latency.** The monitor connects as each app's own user and times `SELECT 1` (Postgres) or
`ping` (MongoDB and Redis). That covers "is the server up", "do the credentials still work" and "is it
responding slowly". The checks run on the server itself, so they don't include network
travel time to your apps. Results are kept for `RETENTION_DAYS` (default 14).

## API

Everything the dashboard does is available over HTTP. Admin endpoints (`/api/...`) accept a
dashboard login (cookie) or the server key `Authorization: Bearer <ADMIN_PASSWORD>`, and each
one checks the caller's role.

**Databases**

| Method | Path | |
|---|---|---|
| `GET` | `/api/databases` | List with latest latency + 24h stats |
| `POST` | `/api/databases` | `{"name": "blog", "engine": "postgres" \| "mongo" \| "redis"}`; returns connection strings |
| `GET` | `/api/databases/:id` | Details, connection strings, recent failures |
| `GET` | `/api/databases/:id/latency?hours=24` | Time series for charts |
| `POST` | `/api/databases/:id/check` | Run a check now |
| `GET` | `/api/databases/:id/schema` | Tables/collections, columns, keys and relationships |
| `POST` | `/api/databases/:id/query` | `{"query": "SELECT ..."}` or `{"query": "db.users.find({})"}`; runs as that database's own user |
| `DELETE` | `/api/databases/:id` | Body `{"confirm": "<name>"}`; drops the database and its user |
| `POST` | `/api/databases/:id/rotate-password` | New password for the database's user; returns the new connection strings |
| `GET` | `/healthz` | Liveness |

**Server and activity**

| Method | Path | |
|---|---|---|
| `GET` | `/api/system` | Disk, memory, Redis memory, size of each database and bucket, last backup (`?fresh=1` measures now) |
| `GET` | `/api/activity?limit=50&filter=problems&before=<id>` | Activity history, newest first |
| `POST` | `/api/activity` | `{"kind": "backup.finished", "level": "info", "message": "..."}`; for your own scripts (super admin / server key) |

**Login and your account**

| Method | Path | |
|---|---|---|
| `POST` | `/api/login` | `{"email", "password"}`; sets the session cookie, or returns `{"twoFactor": true, "ticket"}` |
| `POST` | `/api/login/2fa` | `{"ticket", "code"}`; the 6-digit code or a recovery code |
| `GET` | `/api/session` | Who is logged in, their role and permissions |
| `POST` | `/api/me/password` | `{"current", "next"}`; logs out your other devices |
| `POST` | `/api/me/2fa/setup` → `/api/me/2fa/enable` | Secret + QR code, then `{"code"}` turns it on and returns recovery codes |
| `POST` | `/api/me/2fa/disable`, `/api/me/2fa/recovery-codes` | `{"password"}` |

**Team** (Accounts & roles permission)

| Method | Path | |
|---|---|---|
| `GET` | `/api/team` | Accounts, roles, permissions, databases and buckets to choose from, settings |
| `POST` | `/api/users` | `{"email", "name", "roleId"}`; returns a temporary password |
| `PATCH` | `/api/users/:id` | `{"name", "email", "roleId", "active"}` |
| `POST` | `/api/users/:id/reset-password`, `/api/users/:id/reset-2fa` | New temporary password / turn off 2FA |
| `DELETE` | `/api/users/:id` | Delete an account (never the last super admin) |
| `POST`, `PUT`, `DELETE` | `/api/roles`, `/api/roles/:id` | `{"name", "description", "permissions": [...], "scopeAll", "databases": [ids], "buckets": [ids]}` |
| `PATCH` | `/api/settings` | `{"require2fa": true}` (super admin) |

**Buckets (admin)**

| Method | Path | |
|---|---|---|
| `GET` | `/api/buckets` | List with file count and size |
| `POST` | `/api/buckets` | `{"name": "blog-uploads", "public": false}`; returns the API key |
| `GET` | `/api/buckets/:name` | Details including API key |
| `PATCH` | `/api/buckets/:name` | `{"public": true}` |
| `POST` | `/api/buckets/:name/rotate-key` | New API key (old one stops working) |
| `DELETE` | `/api/buckets/:name` | Body `{"confirm": "<name>"}`; deletes the bucket and **all its files** |

**Files** (use the bucket's API key)

| Method | Path | |
|---|---|---|
| `PUT` | `/storage/:bucket/<path>` | Upload raw bytes to that exact path (replaces; `?overwrite=false` to refuse) |
| `POST` | `/storage/:bucket/upload?folder=<path>` | Multipart upload (field `file`, several allowed); existing names become `name (1).ext` |
| `GET` | `/storage/:bucket/<path>` | Download (`?download=1` forces "save as"); supports `Range` |
| `GET` | `/storage/:bucket?prefix=<folder>` | List a folder: `folders` and `files` with size, type, date, URL |
| `POST` | `/storage/:bucket/folders` | `{"path": "images/2026"}` |
| `POST` | `/storage/:bucket/move` | `{"from": "a.png", "to": "images/a.png"}`; rename or move |
| `POST` | `/storage/:bucket/sign` | `{"path": "...", "expiresIn": 3600}`; returns a temporary download URL |
| `DELETE` | `/storage/:bucket/<path>` | Delete a file or empty folder (`?recursive=true` for a full folder) |

## Development

```bash
cd control-panel
npm install
npm run typecheck
# run against the dockerized databases:
docker compose up -d postgres mongo
POSTGRES_HOST=localhost MONGO_HOST=localhost MONGO_TLS=true COOKIE_SECURE=false \
  ADMIN_PASSWORD=... SECRET_KEY=... POSTGRES_USER=... POSTGRES_PASSWORD=... \
  MONGO_ROOT_USER=... MONGO_ROOT_PASSWORD=... npm run dev
```

## Author

Built and maintained by [thihanhein20](https://github.com/thihanhein20).
