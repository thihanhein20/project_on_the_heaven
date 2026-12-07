# Redis

A Heaven Redis database is a private key space on a shared Redis 8 server. Its user can only use keys that start with the database name and a colon, called the **key prefix**. For a database named `cache`, every key must start with `cache:`.

```text
rediss://cache_user:PASSWORD@{{DB_HOST}}:{{REDIS_PORT}}
```

`rediss://` (two s) means TLS.
<!-- if verified -->
The server's certificate is a verified one for `{{DB_HOST}}`, so clients check it with no extra settings.
<!-- end -->
<!-- if not verified -->
Heaven's certificate is self-signed, so tell the client not to verify it.
<!-- end -->

## Connect

<!-- if verified -->
```js tab="node-redis"
// npm install redis
import { createClient } from "redis";

const redis = createClient({ url: process.env.REDIS_URL });
redis.on("error", (err) => console.error("Redis error", err));
await redis.connect();

await redis.set("cache:session:42", "token", { EX: 3600 }); // the prefix is part of the key
const token = await redis.get("cache:session:42");
```

```js tab="ioredis"
// npm install ioredis
import Redis from "ioredis";

const redis = new Redis(process.env.REDIS_URL, {
  keyPrefix: "cache:",          // added to every key for you
  enableReadyCheck: false,      // the ready check runs INFO, which is not allowed
});

await redis.set("session:42", "token", "EX", 3600); // stored as "cache:session:42"
```

```python tab="Python"
# pip install redis
import os
import redis

r = redis.from_url(os.environ["REDIS_URL"], decode_responses=True)

r.set("cache:session:42", "token", ex=3600)
token = r.get("cache:session:42")
```

```bash tab="redis-cli"
redis-cli --tls -u "$REDIS_URL" SET cache:hello world
```
<!-- end -->
<!-- if not verified -->
```js tab="node-redis"
// npm install redis
import { createClient } from "redis";

const redis = createClient({
  url: process.env.REDIS_URL,
  socket: { rejectUnauthorized: false },
});
redis.on("error", (err) => console.error("Redis error", err));
await redis.connect();

await redis.set("cache:session:42", "token", { EX: 3600 }); // the prefix is part of the key
const token = await redis.get("cache:session:42");
```

```js tab="ioredis"
// npm install ioredis
import Redis from "ioredis";

const redis = new Redis(process.env.REDIS_URL, {
  keyPrefix: "cache:",          // added to every key for you
  tls: { rejectUnauthorized: false },
  enableReadyCheck: false,      // the ready check runs INFO, which is not allowed
});

await redis.set("session:42", "token", "EX", 3600); // stored as "cache:session:42"
```

```python tab="Python"
# pip install redis
import os
import redis

r = redis.from_url(os.environ["REDIS_URL"], ssl_cert_reqs=None, decode_responses=True)

r.set("cache:session:42", "token", ex=3600)
token = r.get("cache:session:42")
```

```bash tab="redis-cli"
redis-cli --tls --insecure -u "$REDIS_URL" SET cache:hello world
```
<!-- end -->

## The key prefix

- Every key your app reads or writes must start with the prefix. Anything else fails with `NOPERM No permissions to access a key`.
- Pub/sub channels must start with the prefix too, for example `cache:events`.
- With ioredis, set `keyPrefix` and write keys without it. Note that ioredis does not add the prefix to `KEYS` or `SCAN` patterns, which are not allowed anyway.

## Commands that are not allowed

| Not allowed | Why | Do this instead |
|---|---|---|
| `SCAN`, `KEYS`, `RANDOMKEY`, `DBSIZE` | They would show other apps' keys | Keep a set of your own keys (`SADD cache:index key`) and read it with `SMEMBERS` or `SSCAN` |
| `FLUSHALL`, `FLUSHDB`, `CONFIG`, `INFO`, `MONITOR`, `CLIENT LIST`, `DEBUG` and other admin commands | They affect the whole server | Delete your own keys with `DEL` / `UNLINK` |
| `SELECT`, `SWAPDB`, `MOVE`, `COPY`, `MIGRATE` | Everything stays in database 0 | Use different key names |
| `FUNCTION`, search indexes (`FT.*`) | Server-wide | Not available |

Data commands for strings, hashes, lists, sets, sorted sets, streams, bitmaps, HyperLogLog, geo, JSON, time series and Bloom filters all work on your own keys, as do `MULTI`/`EXEC`, `EVAL` with your own keys, expiry and pub/sub.

## Memory

All Redis databases share one server with a memory limit (128 MB by default). When it is full, writes fail with an `OOM` error instead of removing old keys. Give cache keys an expiry (`EX`), and keep large data in PostgreSQL, MongoDB or a bucket.

Data is saved to disk every second, so it survives a restart.

## Explorer and console

The database's page has **Keys** (up to 500 keys with type, expiry, memory and value) and **Query**, which works like `redis-cli`: one command per line, with "quotes" around values that contain spaces.
