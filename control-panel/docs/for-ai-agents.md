# For AI agents

This page is for coding agents (and the people who instruct them) building apps that use Heaven. It lists what to ask for, the rules to follow and the mistakes to avoid.

> [!TIP]
> Point an agent at `{{BASE_URL}}/llms.txt`. It lists every page of these docs as Markdown with this server's addresses filled in. `{{BASE_URL}}/llms-full.txt` has everything in one file.

## What to ask the owner for

An agent cannot create accounts or read secrets by itself. Ask the person who runs Heaven for:

| You need | Ask for | Put it in |
|---|---|---|
| A PostgreSQL, MongoDB or Redis database | Its connection string **from the internet** (or **from the same server** if the app will run on the Heaven server in Docker) | `DATABASE_URL`, `MONGO_URL` or `REDIS_URL` |
| A Redis key prefix | The prefix shown on the Redis database's page, such as `cache:` | Your code or `REDIS_PREFIX` |
| File storage | A bucket name and its API key (`hvn_...`) | `HEAVEN_BUCKET`, `HEAVEN_KEY` |
| The server address | `{{BASE_URL}}` | `HEAVEN_URL` |
| Storage for an iPhone app or a website with no backend | An app on the **Apps** page and its App ID | The app's code (the App ID is not a secret) |

Ask for one database per app and purpose (for example `shop` and `shop_cache`), not one shared database.

## Rules

1. **Secrets live in environment variables.** Read connection strings and bucket keys from the environment. Never write them into source code, tests, logs, commits or client-side code.
2. **The bucket key is server-only.** It allows uploading and deleting. Never send it to a browser or a mobile app. If users upload files, send them to your own backend first, which forwards them to Heaven.
3. **Keep TLS on for databases.** Use the TLS option your driver needs, if any (the driver pages list them). Do not turn TLS off.
4. **Redis keys must start with the prefix.** A Redis user can only touch keys that start with its database name and a colon, for example `cache:`. `SCAN`, `KEYS`, `FLUSHALL`, `INFO`, `SELECT` and admin commands are not allowed. Keep track of your own keys in a set if you need to list them. See [Redis](redis.md).
5. **Store file paths, not URLs.** Save the `path` returned by an upload (`avatars/42.png`). Build a public URL or ask for a temporary link when you need to show the file.
6. **Private by default.** A private bucket needs the key or a signed link to download. Use [signed links](storage-api.md#create-a-temporary-link) to show private files to users.
7. **Create tables and indexes with migrations in your app.** The database user owns its database and can create tables, collections and indexes. It cannot create other databases or users.
8. **Apps without a backend use App Data.** An iOS app or a static website must not contain a connection string, a bucket key or the server key. Use [App Data](app-data.md): each install registers, keeps its own key in the Keychain or `localStorage`, and can only reach its own documents.
9. **Handle errors.** Every error from the HTTP API is JSON: `{"error": "message"}` with a 4xx or 5xx status. Retry `5xx` and network errors with backoff. Don't retry `4xx`. See [Errors and limits](errors-and-limits.md).

## Checklist for a new app

- [ ] Ask for the connection strings and bucket key; put them in `.env` and add `.env` to `.gitignore`.
- [ ] Add a `.env.example` with the variable names and placeholder values only.
- [ ] Connect with the TLS option from the driver page and run a test query on startup.
- [ ] For Redis, put the prefix on every key, or use a client option that adds it (ioredis `keyPrefix`).
- [ ] Upload files from the server with `PUT /storage/<bucket>/<path>`, and save the returned `path`.
- [ ] Show files with a public URL (public bucket) or a signed link (private bucket).

## Copy-paste setup for an agent's instructions

```text
This app uses Heaven ({{BASE_URL}}) for its database and file storage.
Docs: {{BASE_URL}}/llms.txt
<!-- if verified -->
- Database: env DATABASE_URL (PostgreSQL, TLS with a verified certificate, sslmode=verify-full).
  node-postgres/Drizzle/pgx: use as is. psql/psycopg: add sslrootcert=system.
<!-- end -->
<!-- if not verified -->
- Database: env DATABASE_URL (PostgreSQL, TLS with a self-signed certificate).
  node-postgres: replace sslmode=require with sslmode=no-verify. psql/psycopg/Prisma: use as is.
<!-- end -->
- Files: env HEAVEN_URL, HEAVEN_BUCKET, HEAVEN_KEY (server-side only, never in client code).
  Upload: PUT {HEAVEN_URL}/storage/{HEAVEN_BUCKET}/{path} with "Authorization: Bearer {HEAVEN_KEY}".
  Save the returned "path" in the database. Show private files with POST /storage/{bucket}/sign.
- Never print, log or commit these values.
```
