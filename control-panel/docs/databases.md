# Databases

Heaven creates PostgreSQL, MongoDB and Redis databases on demand. Each one has its own user and password, can only be reached with them, and is checked every 30 seconds for response time and uptime.

## What a database is in Heaven

| Engine | You get | The user can |
|---|---|---|
| **PostgreSQL 17** | A database named after it (`blog`) and a user `blog_user` that owns it | Create schemas, tables, indexes, views and trusted extensions such as `pgcrypto` and `citext`, inside its own database only |
| **MongoDB 8** | A database `blog` and a user `blog_user` with the `dbOwner` role on it | Create collections and indexes, read and write, inside its own database only |
| **Redis 8** | A user `blog_user` that can only use keys starting with `blog:` | Use almost every data command on its own keys. See [Redis](redis.md) for what is not allowed |

Names are 2 to 40 characters: lowercase letters, digits and `_`, starting with a letter. The user name is always the database name plus `_user`.

## Connection strings

Every database has two connection strings. Both are shown on its page in the dashboard, with the password filled in.

| String | Use it when | Format |
|---|---|---|
| **From the internet** | Your app runs anywhere other than the Heaven server | Uses `{{DB_HOST}}` and TLS |
| **From the same server** | Your app runs in Docker on the Heaven server, on the `heaven_net` network | Uses the service names `postgres`, `mongo` and `redis`. Only MongoDB uses TLS here |

From the internet:

```text
postgresql://blog_user:PASSWORD@{{DB_HOST}}:{{PG_PORT}}/blog?{{PG_TLS}}
mongodb://blog_user:PASSWORD@{{DB_HOST}}:{{MONGO_PORT}}/blog?authSource=blog&{{MONGO_TLS}}
rediss://blog_user:PASSWORD@{{DB_HOST}}:{{REDIS_PORT}}
```

From the same server:

```text
postgresql://blog_user:PASSWORD@postgres:5432/blog
mongodb://blog_user:PASSWORD@mongo:27017/blog?authSource=blog&tls=true&tlsAllowInvalidCertificates=true
redis://blog_user:PASSWORD@redis:6379
```

> [!NOTE]
> Passwords are random and safe in URLs. If you build a connection string by hand, URL-encode the user and password.

## TLS certificates

Connections from the internet must use TLS: PostgreSQL, MongoDB and Redis all refuse unencrypted ones. The
"from the internet" connection strings already ask for it (`{{PG_TLS}}`, `tls=true`, `rediss://`). Apps on the
Heaven server itself can use the "from the same server" strings without TLS, because that traffic never leaves the
machine.

Which certificate the databases present depends on the server, and the dashboard shows it under the connection strings:

| Server | Certificate | Apps can verify it |
|---|---|---|
| Has a domain (`DASHBOARD_DOMAIN` in `.env`) | The dashboard's free Let's Encrypt certificate, renewed automatically | Yes, like any website |
| No domain | Self-signed, made by the server | No, they can only encrypt |

The databases use the dashboard's certificate as soon as Caddy has one: a renewal reaches PostgreSQL, MongoDB and
Redis within about ten minutes, without a restart and without dropping connections. The domain must point straight
at the server (a DNS-only record, not through a proxy such as Cloudflare's), because apps connect to the databases
with that name.

<!-- if verified -->
This server's databases use a verified certificate for `{{DB_HOST}}`. Connect with that name, not the IP address:
the certificate names the domain. Most drivers verify it with the connection string as it is:

| Driver | Setting |
|---|---|
| node-postgres (`pg`), Drizzle, Prisma with `@prisma/adapter-pg`, Go pgx | Nothing |
| psql, psycopg, SQLAlchemy and other libpq clients | Add `&sslrootcert=system` (libpq 16 or newer), so they check against the system's trusted authorities |
| MongoDB drivers, Mongoose, mongosh | Nothing |
| node-redis, ioredis, redis-py | Nothing |
| redis-cli | `--tls` |

> [!NOTE]
> The "from the same server" MongoDB string keeps `tlsAllowInvalidCertificates=true`: inside the server the
> database is called `mongo`, a name the certificate doesn't have.
<!-- end -->
<!-- if not verified -->
This server's databases use a self-signed certificate, so drivers that verify certificates by default need one
setting to accept it:

| Driver | Setting |
|---|---|
| node-postgres (`pg`), Drizzle, Prisma with `@prisma/adapter-pg` | Use `sslmode=no-verify` instead of `sslmode=require` |
| psql, psycopg, SQLAlchemy, Go pgx | Nothing: `sslmode=require` already encrypts without verifying |
| MongoDB drivers, Mongoose, mongosh | Nothing: the string already has `tlsAllowInvalidCertificates=true` |
| node-redis | `socket: { rejectUnauthorized: false }` |
| ioredis | `tls: { rejectUnauthorized: false }` |
| redis-py | `ssl_cert_reqs=None` |
| redis-cli | `--tls --insecure` |

To get a verified certificate: point a domain's DNS A record at the server, set `DASHBOARD_DOMAIN` to it in `.env`
and deploy. Caddy gets the certificate, the databases switch to it, and the connection strings change to verify it.
Apps already connected keep working.
<!-- end -->

## From the same server

An app that runs in Docker on the Heaven server can join Heaven's private network. That is the fastest option, and nothing has to be open to the internet.

```yaml
# your app's docker-compose.yml
services:
  web:
    build: .
    environment:
      DATABASE_URL: ${DATABASE_URL} # the "from the same server" string
    networks: [heaven_net]

networks:
  heaven_net:
    external: true
```

## Opening database ports to the internet

By default the database ports only listen on the server itself. To let apps on other machines connect, the owner of the server:

1. Sets `POSTGRES_BIND`, `MONGO_BIND` and `REDIS_BIND` to `0.0.0.0` in Heaven's `.env`, then runs `docker compose up -d`.
2. Opens ports {{PG_PORT}}, {{MONGO_PORT}} and {{REDIS_PORT}} in the server's firewall, ideally only to the IP addresses of the app servers.

Only open the engines your apps need. Each `*_BIND` setting is separate, so you can open MongoDB and keep PostgreSQL and Redis private.

> [!NOTE]
> `ECONNREFUSED` means nothing listens on the public address: the `*_BIND` setting is still `127.0.0.1`. A timeout means a firewall drops the connection. Docker publishes ports past `ufw`, so a timeout usually comes from a cloud firewall such as DigitalOcean's.

## Changing a password

**Rotate password** on a database's page makes a new password and disconnects every session that used the old one. Update the connection string in every app that uses the database, then restart them.

## Pausing a database

**Pause** on a database's page stops it without deleting anything. Its user can't log in, sessions that are open
are closed, and Heaven stops checking it, so it isn't counted as down. Apps get an error such as *not permitted to log
in* (PostgreSQL), *Authentication failed* (MongoDB) or *WRONGPASS* (Redis).

**Resume** lets apps connect again with the same connection string: there is nothing to change in them. The query
console, **Check now** and **Rotate password** wait until the database is resumed. A database that holds an App Data
app's data is paused from the app's page instead.

## Monitoring

Heaven connects as each database's own user every 30 seconds and runs a ping. The dashboard shows the response time, uptime and recent failures. A database that fails two checks in a row is marked as down, and that is recorded on the Activity page.
