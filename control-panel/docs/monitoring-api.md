# Monitoring API

Read Heaven's status from your own tools: log in with an account that has a read-only role, then read database health and response times, server resources, storage and the activity history.

> [!TIP]
> Use an account made for this, with a role that can only view, instead of the server key. The server key can do everything, including deleting every database. A read-only account can't change anything, and you can deactivate it on its own.

## Set up a read-only account

In the dashboard, as a super admin or admin:

1. **Team → Roles → New role.** Tick only what the tool needs to see:

   | Permission | Lets it read |
   |---|---|
   | Databases → **View** | Databases, their health, response times and connection details (passwords hidden) |
   | Other → **Server page** | CPU, disk, memory, Redis memory, the server's containers and the size of every database and bucket |
   | Other → **Activity** | The activity history, such as outages, logins and backups |
   | Storage → **View & download** | Buckets with their file count and size. **It also allows downloading their files** |
   | Apps → **View apps & users** | App Data apps with their users and usage |

   Leave everything else off, especially Databases → **See passwords**, **Query & browse**, **Create** and **Delete**. Under the permissions, choose **All of them** or **Only these** databases and buckets.

2. **Team → New account** with that role. Heaven shows a temporary password once.
3. **Log in once in the dashboard** with the new account to choose its own password and, when your server requires it, set up two-factor login. Until then the API answers `403` with `"gate": "change_password"` or `"gate": "setup_2fa"`.

## Log in

Logging in has one or two steps, depending on whether the account has two-factor login. Both answer with a session cookie, `heaven_session`, which goes with every later request.

```bash tab="curl"
# Step 1: email and password. -c saves the cookie, -b sends it.
curl -c heaven.cookies -b heaven.cookies -X POST "{{BASE_URL}}/api/login" \
  -H "Content-Type: application/json" \
  -d '{"email": "monitor@example.com", "password": "..."}'

# With two-factor login, step 1 answers {"twoFactor": true, "ticket": "..."}. Step 2: the 6-digit code.
curl -c heaven.cookies -b heaven.cookies -X POST "{{BASE_URL}}/api/login/2fa" \
  -H "Content-Type: application/json" \
  -d '{"ticket": "<ticket from step 1>", "code": "123456"}'

# Logged in: read the status.
curl -b heaven.cookies "{{BASE_URL}}/api/databases"
```

```python tab="Python"
import requests

heaven = "{{BASE_URL}}"
s = requests.Session()  # keeps the session cookie

r = s.post(f"{heaven}/api/login", json={"email": "monitor@example.com", "password": PASSWORD})
r.raise_for_status()
if r.json().get("twoFactor"):
    code = input("Code from the authenticator app: ")
    s.post(f"{heaven}/api/login/2fa", json={"ticket": r.json()["ticket"], "code": code}).raise_for_status()

databases = s.get(f"{heaven}/api/databases").json()
```

| Request | Answer |
|---|---|
| `POST /api/login` `{email, password}` | `{"ok": true}` and the cookie, or `{"twoFactor": true, "ticket": "..."}` for accounts with two-factor login |
| `POST /api/login/2fa` `{ticket, code}` | `{"ok": true}` and the cookie. `code` is the 6-digit code or one of the account's recovery codes |
| `GET /api/session` | `{"loggedIn": true, "user": {...}, "gate": null, ...}`: who is logged in, with `user.permissions`. `{"loggedIn": false}` when not |
| `POST /api/logout` | `{"ok": true}`. Ends the session on the server |

- **The ticket is valid for 5 minutes.** After that, step 2 answers `401` with `"restart": true`: start again at step 1.
- **Sessions end after inactivity.** A session with no requests for longer than the server's **Log out after inactivity** setting (Team → Security, 15 minutes by default) is logged out. Requests then answer `401` with `"reason": "idle"`: log in again. A tool that checks the status less often than that logs in for each check.
- **Sessions last 12 hours** at most, however active. After that, requests answer `401 Not logged in`: log in again.
- **Limits:** 5 wrong passwords or codes from one address, or 10 for one account from anywhere, within 15 minutes, and logins answer `429` for 15 minutes. Don't retry a failed login automatically.
- **Browsers on other sites can't call `/api`:** it sends no CORS headers. Call it from servers, scripts and apps.

## Read the status

| Method | Path | Needs | Returns |
|---|---|---|---|
| `GET` | `/healthz` | nothing | `{"ok": true}` while Heaven and its own database work, `503` otherwise |
| `GET` | `/api/databases` | Databases → View | Every database the role can see, with its [latest check and 24-hour figures](#databases) |
| `GET` | `/api/databases/<id>` | Databases → View | One database with connection details (passwords hidden) and its last 10 failed checks |
| `GET` | `/api/databases/<id>/latency?hours=24` | Databases → View | [Response times over time](#response-times), 1 to 720 hours |
| `GET` | `/api/system` | Server page | [CPU, disk, memory, Redis memory and sizes](#server) |
| `GET` | `/api/system/cpu?hours=24` | Server page | [CPU use over time](#cpu), 1 to 744 hours |
| `GET` | `/api/system/containers` | Server page | [Every container on the server](#containers): state, CPU and memory |
| `GET` | `/api/activity?limit=50&filter=problems` | Activity | [Activity history](#activity), newest first |
| `GET` | `/api/buckets` | Storage → View & download | Buckets with `usage: {files, bytes}` |
| `GET` | `/api/apps` | Apps → View apps & users | App Data apps with `stats: {users, documents, bytes, activeDay}` |

Every database is checked every 30 seconds by default (`CHECK_INTERVAL_SECONDS`). A role limited to some databases and buckets only sees those, here and in sizes and activity.

### Databases

```json
[
  {
    "id": "7f8d079b-…",
    "name": "shop",
    "engine": "postgres",
    "username": "shop_user",
    "createdAt": "2026-11-02T08:15:00.000Z",
    "size": { "bytes": 8421376, "items": 12, "approximate": false },
    "latency": {
      "databaseId": "7f8d079b-…",
      "lastOk": true,
      "lastLatencyMs": 3.2,
      "lastError": null,
      "lastCheckedAt": "2026-12-05T09:41:30.000Z",
      "avgMs": 2.9,
      "p95Ms": 6.1,
      "uptimePct": 100,
      "checks": 2880
    }
  }
]
```

- **`latency.lastOk`** is the latest check: `true` up, `false` failed, with the reason in `lastError`.
- **`avgMs`, `p95Ms` and `uptimePct`** cover the last 24 hours.
- **`latency` and `size` are `null`** before the first check and size measurement. Sizes are measured every few minutes.

### Response times

```json
{ "hours": 24, "points": [ { "t": "2026-12-05T09:00:00.000Z", "avgMs": 2.8, "maxMs": 7.4, "failures": 0, "total": 10 } ] }
```

At most about 240 points, each summarising the checks in its time slot.

### Server

```json
{
  "measuredAt": "2026-12-05T09:40:00.000Z",
  "disk": { "totalBytes": 51835101184, "usedBytes": 12083458048, "freeBytes": 39751643136, "usedPct": 23.3, "level": "ok" },
  "memory": { "totalBytes": 2063597568, "availableBytes": 912261120, "usedPct": 55.8, "swapTotalBytes": 2147479552, "swapUsedBytes": 104857600 },
  "load": [0.12, 0.2, 0.18],
  "cpus": 1,
  "cpu": { "pct": 7.5, "avg5m": 9.2, "steal5m": 0.4, "cores": 1, "load": [0.12, 0.2, 0.18], "level": "ok", "busyMinutes": 0 },
  "uptimeSeconds": 864000,
  "redis": { "usedBytes": 1572864, "maxBytes": 134217728, "usedPct": 1.2, "level": "ok" },
  "databases": [ { "id": "7f8d079b-…", "name": "shop", "engine": "postgres", "bytes": 8421376 } ],
  "buckets": [ { "name": "shop-uploads", "bytes": 4821331, "files": 12 } ],
  "lastBackup": { "id": 880, "at": "2026-12-05T03:00:12.000Z", "level": "info", "kind": "backup.finished", "message": "Backup finished", "target": null, "ip": null, "details": null, "actor": "server key" }
}
```

- **`level`** is `ok`, `warn` (85% or more) or `critical` (95% or more), the same thresholds as the dashboard's banner.
- **Measurements are a few minutes old.** Add `?fresh=1` to measure now; it takes longer.
- **`lastBackup`** is the latest activity entry whose kind starts with `backup.`. It's `null` without the Activity permission, or before the first backup.
- **`cpu`** is measured every 5 seconds, so it's always current: `pct` is the last few seconds and `avg5m` the last 5 minutes, for the whole server (every database, Heaven, and builds during a deploy). `steal5m` is the share the host gave to other machines; on a shared-CPU server, a high value means the host itself is busy. `level` is `warn` from a 70% average over 5 minutes, and `critical` once CPU has stayed at 90% or more for 10 minutes. At that point Heaven also adds a `server.cpu` warning to the activity history, and an all-clear once it has stayed under 70% for 5 minutes. A deploy or a backup is shorter than that, so it doesn't warn.

### CPU

`GET /api/system/cpu?hours=24` returns CPU use over time: each point is the average and peak of its period, at most about 240 points. History is kept as long as response times (`RETENTION_DAYS`, 14 days by default).

```json
{
  "hours": 24,
  "now": { "pct": 7.5, "avg5m": 9.2, "steal5m": 0.4, "cores": 1, "load": [0.12, 0.2, 0.18], "level": "ok", "busyMinutes": 0 },
  "points": [
    { "t": "2026-12-06T11:54:00.000Z", "avgPct": 22.1, "maxPct": 35.6, "stealPct": 1.5 },
    { "t": "2026-12-06T12:00:00.000Z", "avgPct": 96.4, "maxPct": 100, "stealPct": 0.2 }
  ]
}
```

### Containers

`GET /api/system/containers` lists every container on the server, Heaven's first, measured when you ask (it takes a second or two, and the answer is reused for 5 seconds):

```json
{
  "available": true,
  "measuredAt": "2026-12-29T09:40:00.000Z",
  "project": "heaven",
  "containers": [
    {
      "id": "3f2a9c41b7de",
      "name": "heaven-postgres-1",
      "project": "heaven",
      "service": "postgres",
      "image": "postgres:17-alpine",
      "state": "running",
      "status": "Up 3 days (healthy)",
      "health": "healthy",
      "exitCode": null,
      "restarts": 0,
      "createdAt": "2026-12-26T08:00:00.000Z",
      "startedAt": "2026-12-26T08:00:02.000Z",
      "finishedAt": null,
      "cpuPct": 1.4,
      "memory": { "usedBytes": 61865984, "limitBytes": 2063597568 },
      "network": { "rxBytes": 18874368, "txBytes": 25165824 },
      "blockIo": { "readBytes": 4194304, "writeBytes": 104857600 },
      "pids": 9
    }
  ]
}
```

- **`project`** is `"heaven"` for Heaven's own containers. Others on the server, such as your own apps, are listed too.
- **`state`** is `running`, `restarting`, `paused`, `exited`, `created` or `dead`. **`health`** is `healthy`, `unhealthy`, `starting` or `null` for a container without a health check. **`exitCode`** is set once a container has stopped: `certs` runs once at start and then shows `exited` with `0`, which is normal.
- **`restarts`** counts how often Docker restarted the container after it stopped. A number that keeps growing means it keeps crashing.
- **`cpuPct`** is the container's share of the whole server's CPU over about a second, so the containers add up to roughly the server's CPU. **`memory.usedBytes`** leaves out file cache the system can free at any time, like `docker stats`. **`limitBytes`** is the server's memory unless the container has a limit of its own. `network` and `blockIo` count since the container started. All of these are `null` for a container that isn't running.
- **`available` is `false`**, with a `reason`, when the list is turned off (`DOCKER_PROXY_URL=` in `.env`) or the Docker proxy isn't running.

The dashboard never talks to Docker itself. A small `docker-proxy` container holds Docker's socket and answers only this one read-only question, on a network that only the dashboard joins. It can't start, stop or exec anything, and environment variables, commands and mounts never leave it.

### Activity

```json
{
  "items": [
    { "id": 912, "at": "2026-12-05T07:12:44.000Z", "level": "error", "kind": "database.down", "message": "shop (PostgreSQL) is not responding: connection refused", "target": "shop", "ip": null, "details": null, "actor": null }
  ],
  "more": true
}
```

- **`level`** is `info`, `warn` or `error`. `filter=problems` returns only `warn` and `error`.
- **`limit`** is 1 to 200. For older entries, pass the last `id` you have as `before`.

## Errors

| Status | Meaning |
|---|---|
| `401` | Not logged in, or the session has ended (`"reason": "idle"` after inactivity): log in again |
| `403` with `gate` | The account must first choose its own password or set up two-factor login in the dashboard |
| `403` | The role doesn't allow this |
| `404` | The database doesn't exist, or the role can't see it |
| `429` | Too many wrong passwords or codes: wait 15 minutes |

See [Errors and limits](errors-and-limits.md) for the error format, and the [Management API](management-api.md) for creating and changing things.
