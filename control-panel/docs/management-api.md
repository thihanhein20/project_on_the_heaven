# Management API

The dashboard's own API, for scripts that create databases and buckets. Most apps never need it: they only use a connection string and a bucket key.

> [!WARNING]
> The **server key** is the `ADMIN_PASSWORD` from Heaven's `.env`, and it can do everything a super admin can, including deleting every database. Use it only in the owner's own scripts. Don't give it to an AI agent or put it in an app. Give them a database's connection string or a bucket key, or for reading status, an account with a read-only role.

## Authentication

There are two ways in:

| Way | For | How |
|---|---|---|
| **Server key** | The owner's own scripts: backups, deploys | `Authorization: Bearer <ADMIN_PASSWORD>` on every request |
| **An account** | Tools that should only do what a role allows, such as a status monitor | Log in with email, password and two-factor code, then send the session cookie. See [Monitoring API](monitoring-api.md#log-in) |

An account can only use the endpoints its role allows; others answer `403`. After 5 wrong keys, passwords or codes from one IP address in 15 minutes, requests from it get `429` for 15 minutes. Each key also has a [request limit](errors-and-limits.md#request-limits) of 1,200 a minute. Requests with a JSON body need `Content-Type: application/json`.

With an account's session cookie, requests that change something (anything but `GET`) are refused with `403` when
a browser says they came from another page (its `Origin` or `Sec-Fetch-Site` header). Only the dashboard itself
can use the cookie that way. Scripts and apps don't send those headers and are not affected, and neither is the
server key.

## Databases

| Method | Path | Does |
|---|---|---|
| `GET` | `/api/databases` | List databases with their latest response times |
| `POST` | `/api/databases` | Create one: `{"name": "blog", "engine": "postgres"}`. Engines: `postgres`, `mongo`, `redis` |
| `GET` | `/api/databases/<id>` | One database, with its connection strings |
| `POST` | `/api/databases/<id>/rotate-password` | New password. Disconnects everything using the old one |
| `GET` | `/api/databases/<id>/latency?hours=24` | Response times over time (1 to 720 hours) |
| `POST` | `/api/databases/<id>/check` | Check it now |
| `POST` | `/api/databases/<id>/pause` | Pause it: its user can't log in and open connections are closed. Nothing is deleted |
| `POST` | `/api/databases/<id>/resume` | Let its user log in again, with the same password |
| `DELETE` | `/api/databases/<id>` | Delete it and all its data: `{"confirm": "<name>"}` |

### Create a database

```bash tab="curl"
curl -X POST "{{BASE_URL}}/api/databases" \
  -H "Authorization: Bearer $HEAVEN_ADMIN" -H "Content-Type: application/json" \
  -d '{"name": "blog", "engine": "postgres"}'
```

```js tab="Node.js"
const res = await fetch(`${process.env.HEAVEN_URL}/api/databases`, {
  method: "POST",
  headers: { Authorization: `Bearer ${process.env.HEAVEN_ADMIN}`, "Content-Type": "application/json" },
  body: JSON.stringify({ name: "blog", engine: "postgres" }),
});
const db = await res.json();
```

```python tab="Python"
HEAVEN = os.environ["HEAVEN_URL"]
db = requests.post(f"{HEAVEN}/api/databases",
                   headers={"Authorization": f"Bearer {os.environ['HEAVEN_ADMIN']}"},
                   json={"name": "blog", "engine": "postgres"}).json()
```

Response `201`:

```json
{
  "id": "6f1c2a7e-...",
  "name": "blog",
  "engine": "postgres",
  "username": "blog_user",
  "createdAt": "2026-12-04T09:30:00.000Z",
  "size": null,
  "source": "direct",
  "app": null,
  "paused": false,
  "pausedAt": null,
  "connection": {
    "external": "postgresql://blog_user:...@{{DB_HOST}}:{{PG_PORT}}/blog?{{PG_TLS}}",
    "internal": "postgresql://blog_user:...@postgres:5432/blog",
    "passwordHidden": false,
    "certificate": { "kind": "public", "issuer": "Let's Encrypt", "host": "{{DB_HOST}}", "expires": "2027-03-01T08:00:00Z" }
  }
}
```

`source` says how the database is used: `"direct"` for one created here (apps connect with its connection
string) or `"app"` for one that holds an [App Data](app-data.md) app's data (apps reach it with the app's URL and
keys). For `"app"`, `app` is `{"id": "...", "name": "expenses"}`; otherwise it is `null`. The dashboard shows this as
a **Direct** or **App** label on each database.

`connection.certificate` is the TLS certificate the database presents to apps on the internet: `kind` is
`"public"` (a verified certificate, which `external` asks drivers to check), `"self-signed"`, or `"local"` (Caddy's
own authority, on a server without a domain); `host` is the name on it and `expires` when it ends. It is `null`
while Heaven doesn't know yet. See [Databases](databases.md#tls-certificates).

`paused` is `true` while the database is paused, and `pausedAt` says since when. While it is paused, its query
console, `check` and `rotate-password` answer `409`, and Heaven doesn't check it, so it never shows as down. Pausing
and resuming need the **Pause, resume and delete databases** permission and are safe to repeat. A database that holds an App Data app's
data can't be paused here (`409`): pause the app instead.

Redis databases also have `connection.keyPrefix`, for example `"blog:"`. `409` means a database of that engine and name exists already.

## Buckets

| Method | Path | Does |
|---|---|---|
| `GET` | `/api/buckets` | List buckets with file count and size |
| `POST` | `/api/buckets` | Create one: `{"name": "blog-uploads", "public": false}` |
| `GET` | `/api/buckets/<name>` | One bucket, with its API key |
| `PATCH` | `/api/buckets/<name>` | Make it public or private: `{"public": true}` |
| `POST` | `/api/buckets/<name>/rotate-key` | New API key. The old key and all signed links stop working |
| `DELETE` | `/api/buckets/<name>` | Delete it and all its files: `{"confirm": "<name>"}` |

A bucket looks like this:

```json
{
  "name": "blog-uploads",
  "public": false,
  "createdAt": "2026-12-04T09:30:00.000Z",
  "usage": { "files": 12, "bytes": 4821331 },
  "apiKey": "hvn_..."
}
```

## Apps

Apps for [App Data](app-data.md). Each app's data is in its own database, `app_<name>` (PostgreSQL or MongoDB), which appears on the Databases page but can only be deleted here. Each app's `engine` says which.

| Method | Path | Does |
|---|---|---|
| `GET` | `/api/apps` | List apps with their users, documents and storage |
| `POST` | `/api/apps` | Create one: `{"name": "expenses", "engine": "postgres"}`. The name has 2 to 30 characters: `a`-`z`, `0`-`9` and `_`, starting with a letter. `engine` is `postgres` or `mongo`, and `mongo` when left out |
| `GET` | `/api/apps/<id>` | One app, with its API URL, limits, defaults and highest allowed limits |
| `PATCH` | `/api/apps/<id>` | `{"registrationOpen": false}` and/or `{"limits": {"maxUsers": 5, "maxBytesPerUser": 52428800, "maxDocBytes": 262144, "requestsPerMinute": 120}}` |
| `GET` | `/api/apps/<id>/users?limit=50&offset=0` | Users, most recently active first: `{"users": [...], "total": 3}` |
| `PATCH` | `/api/apps/<id>/users/<userId>` | Block or unblock: `{"blocked": true}` |
| `POST` | `/api/apps/<id>/pause` | Pause the app: every request to its API gets `503`. Nothing is deleted |
| `POST` | `/api/apps/<id>/resume` | Let the app's API answer again |
| `DELETE` | `/api/apps/<id>/users/<userId>` | Delete a user and everything they stored |
| `DELETE` | `/api/apps/<id>` | Delete the app, its users and its database: `{"confirm": "<name>"}` |

```bash tab="curl"
curl -X POST "{{BASE_URL}}/api/apps" \
  -H "Authorization: Bearer $HEAVEN_ADMIN" -H "Content-Type: application/json" \
  -d '{"name": "expenses"}'
```

## Server

`GET /api/system` returns CPU, disk, memory, load, Redis memory and the size of every database and bucket, measured every few minutes (`?fresh=1` measures now), and the last backup. See [the example response](monitoring-api.md#server).

## Activity

`POST /api/activity` adds an entry to the dashboard's Activity page, for your own scripts (backups, cron jobs):

```bash
curl -X POST "{{BASE_URL}}/api/activity" \
  -H "Authorization: Bearer $HEAVEN_ADMIN" -H "Content-Type: application/json" \
  -d '{"kind": "report.finished", "level": "info", "message": "Nightly report sent"}'
```

`kind` looks like `name.event` in lowercase. `level` is `info`, `warn` or `error`. Kinds that start with `auth`, `database`, `bucket`, `app`, `server`, `account`, `role` or `settings` are reserved for Heaven.

`GET /api/activity?limit=50&filter=problems` reads the history: see [the example response](monitoring-api.md#activity).

## Health

`GET {{BASE_URL}}/healthz` needs no key. It returns `{"ok": true}` with `200` while Heaven and its own database are working, and `503` otherwise. Use it for uptime monitors.
