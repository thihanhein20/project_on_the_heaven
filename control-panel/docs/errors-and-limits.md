# Errors and limits

How the HTTP APIs report problems, and the limits that apply to databases, buckets and files.

The App Data API for iPhone apps and websites has its own limits per app: see [App Data errors and limits](app-data.md#errors-and-limits).

## Error format

Every error from the HTTP APIs is JSON with a message meant for people:

```json
{ "error": "Invalid API key for this bucket" }
```

## Status codes

| Status | Meaning | What to do |
|---|---|---|
| `400` | The request is wrong: a missing field, a bad name or path | Fix the request. Don't retry it as it is |
| `401` | No key or session | Send `Authorization: Bearer <key>` |
| `403` | The key is wrong, the role doesn't allow it, or a signed link expired | Check the key. Make a new signed link |
| `404` | The bucket, file, folder or database doesn't exist, or your role can't see it | Check the name and path |
| `409` | Something is in the way: the name is taken, or a folder isn't empty | Pick another name, or use `overwrite=true` / `recursive=true` |
| `413` | The file is larger than the upload limit | Make the file smaller, or ask the owner to raise the limit |
| `429` | Too many wrong keys or passwords from your IP address | Wait 15 minutes and fix the key |
| `500`, `502`, `503` | Something failed on the server | Retry with backoff: after 1 s, 2 s, 4 s, then give up and report it |

## Limits

| What | Limit |
|---|---|
| Database names | 2 to 40 characters: `a`-`z`, `0`-`9` and `_`, starting with a letter |
| Bucket names | 2 to 40 characters: `a`-`z`, `0`-`9`, `_` and `-`, starting with a letter |
| Reserved database names | `postgres`, `heaven`, `template0`, `template1`, `admin`, `local`, `config`, `public` |
| Reserved bucket names | `api`, `storage`, `admin`, `public`, `static` |
| File size | Set by the owner with `MAX_UPLOAD_MB`, 500 MB by default |
| Files per form upload | 100 |
| File path | 1,024 characters, and 255 for each folder or file name |
| Signed links | 10 seconds to 7 days |
| Wrong bucket keys | 30 per IP address in 15 minutes, then `429` |
| Wrong server keys or passwords | 5 per IP address in 15 minutes, then `429` |
| Requests | See [Request limits](#request-limits) |
| Redis memory | Shared by all Redis databases, 128 MB by default. Writes fail with `OOM` when full |

## Request limits

Every request counts against the IP address it comes from, and also against the browser login or the key it
uses. When one of them is over its limit, the request is refused with `429` and a `Retry-After` header (in
seconds), and nothing is done:

| Counted per | Requests a minute | Error |
|---|---|---|
| IP address | 1,200 | `Too many requests from this address: at most 1200 a minute. Try again in 12 seconds` |
| IP address, without a login or key | 300 | `Too many requests without logging in from this address: …` |
| Browser login (the dashboard's cookie) | 600 | `Too many requests from this browser: …` |
| Key (the server key or a bucket key), from all addresses together | 1,200 | `Too many requests with this key: …` |

- The counts slide over the last minute, so a short burst is fine as long as the minute's total stays below
  the limit. Refused requests don't count.
- [App Data](app-data.md) keys count only against their address here; each app has its own per-user
  limit (see `429` there).
- `GET /healthz` is never limited.
- The first refusal for an address, login or key each minute is listed under **Activity**.
- The address is the one that reached the server. Only the dashboard's own HTTPS proxy may say which
  address a request came from; an `X-Forwarded-For` header sent by anyone else is ignored.
- The server's owner can change each limit, or turn it off with `0`, with `RATE_LIMIT_PER_IP`,
  `RATE_LIMIT_ANONYMOUS`, `RATE_LIMIT_PER_SESSION` and `RATE_LIMIT_PER_KEY` in `.env`. Many people
  behind one address (an office or a mobile network) share its limit.

In a script, wait for `Retry-After` seconds and then send the request again:

```bash
curl -s -o out.json -D headers.txt -w '%{http_code}' https://heaven.example.com/api/databases \
  -H "Authorization: Bearer $HEAVEN_KEY"
# 429 → sleep "$(grep -i '^retry-after:' headers.txt | tr -dc 0-9)" and try again
```

## Query console limits

The dashboard's query console (not your app's own connections) stops statements after 30 seconds, returns at most 1,000 rows per result, and runs each submission in its own session.

## Database errors

Errors from PostgreSQL, MongoDB and Redis come from the database itself, through your driver. The common ones on Heaven:

| Error | Cause |
|---|---|
| `self-signed certificate` | The driver verifies certificates and the server has no verified one yet. Use the setting for your driver in [Databases](databases.md#tls-certificates) |
| `root certificate file ... does not exist` | A libpq client (psql, psycopg) checks the certificate but wasn't told which authorities to trust. Use the setting in [Databases](databases.md#tls-certificates) |
| `Hostname/IP does not match certificate` / `certificate is not valid for` | The app connects with an IP address or another name. Use the host in the connection string from the dashboard |
| `pg_hba.conf rejects connection ... no encryption` | The app connected to PostgreSQL without TLS. Use the connection string as it is, with `{{PG_TLS}}` |
| `password authentication failed` / `Authentication failed` / `WRONGPASS` | The password was rotated. Copy the new connection string from the dashboard |
| `NOPERM No permissions to access a key` | A Redis key without the database's prefix. See [Redis](redis.md#the-key-prefix) |
| `NOPERM ... has no permissions to run the '...' command` | A Redis command that isn't allowed. See [Redis](redis.md#commands-that-are-not-allowed) |
| `ECONNREFUSED` / timeout | The database port isn't open to the internet, or a firewall blocks it. See [Databases](databases.md#opening-database-ports-to-the-internet) |
