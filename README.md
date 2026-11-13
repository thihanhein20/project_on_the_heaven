# Heaven: your own database platform

A small self-hosted "database as a service" for your personal apps. It runs on your own
server (e.g. a DigitalOcean droplet), so no third-party database company is involved.

- **PostgreSQL 17** and **MongoDB 8** servers
- **Control panel** (web dashboard + API): create a database with one click. Each one gets its
  own user and password and can't see any other app's data.
- **Latency monitor**: every database is checked every 30s. The dashboard shows current
  response time, 24h average and p95, uptime %, a chart, and recent failures.
- **TLS** on database connections, **HTTPS** dashboard (Caddy + Let's Encrypt)
- **Backups**: `scripts/backup.sh` dumps everything; `scripts/restore.sh` restores it

```
 your apps ──(connection string)──▶ Postgres / MongoDB ◀──(ping every 30s)── control panel ◀── you (browser)
```

## Quick start (local)

```bash
./scripts/init-env.sh localhost    # creates .env with random secrets, prints the admin password
# for plain-http local testing, set COOKIE_SECURE=false in .env
docker compose up -d --build
```

Open http://localhost:8080, log in, and create a database.

To put it on DigitalOcean, follow **[docs/DEPLOY_DIGITALOCEAN.md](docs/DEPLOY_DIGITALOCEAN.md)**.

## Using a database from your app

Each database's page shows two connection strings:

| String | Use it when |
|---|---|
| **From the internet** | Your app runs somewhere else (another droplet, Vercel, your laptop). Needs `POSTGRES_BIND`/`MONGO_BIND=0.0.0.0` and a firewall. |
| **From the same server** | Your app runs on the same droplet in Docker and joins the `heaven_net` network. Fastest and nothing is exposed. |

Put the string in your app's `.env` and use any normal driver:

```js
// PostgreSQL (node-postgres)
import pg from "pg";
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  // The server uses a self-signed certificate (encrypted, but not CA-verified).
  ssl: { rejectUnauthorized: false },
});
await pool.query("select now()");
```

```js
// MongoDB (official driver or mongoose)
import { MongoClient } from "mongodb";
const client = await MongoClient.connect(process.env.MONGO_URL);
await client.db().collection("posts").insertOne({ title: "hello" });
```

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

## How it's put together

| Path | What |
|---|---|
| `docker-compose.yml` | All services: `certs` (one-time TLS cert), `postgres`, `mongo`, `panel`, `caddy` |
| `control-panel/src/` | TypeScript (Fastify) API + latency monitor |
| `control-panel/src/engines/` | How databases/users are created, dropped and pinged for each engine |
| `control-panel/public/` | Dashboard (plain HTML/CSS/JS, no build step) |
| `scripts/` | `init-env.sh`, `backup.sh`, `restore.sh` |

**Isolation.** For Postgres, each database gets an owner role and `CONNECT` is revoked from
everyone else. For MongoDB, each database gets a user with `dbOwner` on that database only.
I tested this: an app's user can't connect to or write into another app's database.

**Passwords.** App passwords are generated randomly and stored encrypted (AES-256-GCM, key
derived from `SECRET_KEY`) so the dashboard can show the connection string again later.
**Don't change `SECRET_KEY` after creating databases.**

**Latency.** The monitor connects as each app's own user and times `SELECT 1` (Postgres) or
`ping` (MongoDB). That covers "is the server up", "do the credentials still work" and "is it
responding slowly". The checks run on the server itself, so they don't include network
travel time to your apps. Results are kept for `RETENTION_DAYS` (default 14).

## API

Everything the dashboard does is available over HTTP. Scripts can authenticate with
`Authorization: Bearer <ADMIN_PASSWORD>`.

| Method | Path | |
|---|---|---|
| `GET` | `/api/databases` | List with latest latency + 24h stats |
| `POST` | `/api/databases` | `{"name": "blog", "engine": "postgres" \| "mongo"}`; returns connection strings |
| `GET` | `/api/databases/:id` | Details, connection strings, recent failures |
| `GET` | `/api/databases/:id/latency?hours=24` | Time series for charts |
| `POST` | `/api/databases/:id/check` | Run a check now |
| `DELETE` | `/api/databases/:id` | Body `{"confirm": "<name>"}`; drops the database and its user |
| `GET` | `/healthz` | Liveness |

## Development

```bash
cd control-panel
npm install
npm run typecheck
# run against the dockerized databases:
docker compose up -d postgres mongo
POSTGRES_HOST=localhost MONGO_HOST=localhost COOKIE_SECURE=false \
  ADMIN_PASSWORD=... SECRET_KEY=... POSTGRES_USER=... POSTGRES_PASSWORD=... \
  MONGO_ROOT_USER=... MONGO_ROOT_PASSWORD=... npm run dev
```
