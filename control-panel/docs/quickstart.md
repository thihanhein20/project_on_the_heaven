# Quickstart

Connect an app to a Heaven database and store a file, in five minutes. You need an account on the dashboard at `{{BASE_URL}}`, or a connection string and bucket key from the person who runs it.

## 1. Create a database

1. Open the dashboard and click **New database**.
2. Choose a name, for example `blog`, and an engine: **PostgreSQL**, **MongoDB** or **Redis**.
3. Open the new database. Its **Overview** tab shows two connection strings:
   - **From the internet**: use this when your app runs anywhere else, such as another server, your laptop or a hosting platform.
   - **From the same server**: use this only when your app runs in Docker on the Heaven server itself. See [Databases](databases.md#from-the-same-server).

## 2. Put the connection string in your app's environment

```bash
# .env (never commit this file)
DATABASE_URL="postgresql://blog_user:PASSWORD@{{DB_HOST}}:{{PG_PORT}}/blog?{{PG_TLS}}"
```

## 3. Connect

<!-- if verified -->
```js tab="Node.js"
import pg from "pg";

// The database has a verified certificate, and sslmode=verify-full checks it.
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const { rows } = await pool.query("select now() as time");
console.log(rows[0].time);
```

```python tab="Python"
import os
import psycopg  # pip install "psycopg[binary]"

# libpq clients check the certificate against the system's trusted authorities with sslrootcert=system.
with psycopg.connect(os.environ["DATABASE_URL"], sslrootcert="system") as conn:
    print(conn.execute("select now()").fetchone()[0])
```

```bash tab="psql"
psql "$DATABASE_URL&sslrootcert=system" -c "select now()"
```
<!-- end -->
<!-- if not verified -->
```js tab="Node.js"
import pg from "pg";

// node-postgres treats sslmode=require as "verify the certificate", and Heaven's is self-signed.
const url = process.env.DATABASE_URL.replace("sslmode=require", "sslmode=no-verify");
const pool = new pg.Pool({ connectionString: url });

const { rows } = await pool.query("select now() as time");
console.log(rows[0].time);
```

```python tab="Python"
import os
import psycopg  # pip install "psycopg[binary]"

with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
    print(conn.execute("select now()").fetchone()[0])
```

```bash tab="psql"
psql "$DATABASE_URL" -c "select now()"
```
<!-- end -->

MongoDB and Redis work the same way. See [MongoDB](mongodb.md) and [Redis](redis.md).

## 4. Create a bucket and upload a file

1. In the dashboard, open **Storage** and click **New bucket**, for example `blog-uploads`.
2. Copy the bucket's **API key** (`hvn_...`) into your app's environment as `HEAVEN_KEY`, and set `HEAVEN_URL={{BASE_URL}}`.
3. Upload from your app's server:

```bash tab="curl"
curl -X PUT "{{BASE_URL}}/storage/blog-uploads/avatars/42.png" \
  -H "Authorization: Bearer $HEAVEN_KEY" \
  --data-binary @avatar.png
```

```js tab="Node.js"
import { readFile } from "node:fs/promises";

const res = await fetch(`${process.env.HEAVEN_URL}/storage/blog-uploads/avatars/42.png`, {
  method: "PUT",
  headers: { Authorization: `Bearer ${process.env.HEAVEN_KEY}` },
  body: await readFile("avatar.png"),
});
const file = await res.json(); // { path: "avatars/42.png", size, contentType, url, ... }
```

```python tab="Python"
import os, requests

with open("avatar.png", "rb") as f:
    res = requests.put(
        f"{os.environ['HEAVEN_URL']}/storage/blog-uploads/avatars/42.png",
        headers={"Authorization": f"Bearer {os.environ['HEAVEN_KEY']}"},
        data=f,
    )
file = res.json()  # {"path": "avatars/42.png", "size": ..., "url": ...}
```

4. Save `file.path` in your database, for example in `users.avatar_path`. To show the file later, see [File storage](storage.md#showing-files-to-users).

## Next steps

- [For AI agents](for-ai-agents.md): a checklist to hand to a coding agent.
- [Storage API](storage-api.md): every endpoint, with examples.
- [Errors and limits](errors-and-limits.md): what can go wrong and the size limits.
