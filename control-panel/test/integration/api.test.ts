/**
 * Integration tests: run against a live Heaven stack (docker compose).
 *   BASE_URL=http://localhost:8080 ADMIN_PASSWORD=... npm run test:integration
 * Every resource is created with a unique suffix and deleted at the end.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { MongoClient } from "mongodb";
import pg from "pg";
import { createClient } from "redis";

const BASE = process.env.BASE_URL ?? "http://localhost:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
if (!PASSWORD) throw new Error("Set ADMIN_PASSWORD (e.g. source the stack's .env)");
const RUN = Date.now().toString(36);
const ADMIN = { Authorization: `Bearer ${PASSWORD}` };

interface Res<T = any> { status: number; body: T; headers: Headers; text: string }

async function call<T = any>(method: string, path: string, opts: { json?: unknown; headers?: Record<string, string>; raw?: BodyInit } = {}): Promise<Res<T>> {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(opts.json !== undefined ? { "Content-Type": "application/json" } : {}), ...opts.headers },
    body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.raw,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body, headers: res.headers, text };
}
const admin = <T = any>(method: string, path: string, json?: unknown) => call<T>(method, path, { json, headers: ADMIN });
const query = (id: string, q: string) => admin("POST", `/api/databases/${id}/query`, { query: q });

test("health check", async () => {
  const r = await call("GET", "/healthz");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true });
});

test("logo and app icons are served", async () => {
  const svg = await call("GET", "/logo.svg");
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get("content-type") ?? "", /image\/svg\+xml/);
  assert.match(svg.text, /<svg[\s\S]*<title>Heaven<\/title>/);
  const png = await fetch(`${BASE}/apple-touch-icon.png`);
  assert.equal(png.status, 200);
  assert.equal(png.headers.get("content-type"), "image/png");
  const page = await call("GET", "/");
  assert.match(page.text, /rel="icon" href="\/logo.svg"/);
});

describe("authentication", () => {
  test("API requires login", async () => {
    assert.equal((await call("GET", "/api/databases")).status, 401);
    assert.equal((await call("GET", "/api/databases", { headers: { Authorization: "Bearer wrong" } })).status, 401);
  });

  test("wrong password is refused, right password sets a session cookie", async () => {
    assert.equal((await call("POST", "/api/login", { json: { password: "definitely-wrong" } })).status, 401);
    const ok = await call("POST", "/api/login", { json: { password: PASSWORD } });
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get("set-cookie") ?? "";
    assert.match(cookie, /heaven_session=/);
    assert.match(cookie, /HttpOnly/i);
    const session = await call("GET", "/api/session", { headers: { Cookie: cookie.split(";")[0] } });
    assert.equal(session.body.loggedIn, true);
  });

  test("security headers are set", async () => {
    const r = await call("GET", "/");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  });
});

describe("PostgreSQL database lifecycle", () => {
  const name = `ci_pg_${RUN}`;
  let id = "";
  let externalUrl = "";

  before(async () => {
    const r = await admin("POST", "/api/databases", { name, engine: "postgres" });
    assert.equal(r.status, 201, r.text);
    id = r.body.id;
    externalUrl = r.body.connection.external;
  });
  after(async () => {
    if (id) await admin("DELETE", `/api/databases/${id}`, { confirm: name });
  });

  test("validation: bad names and duplicates", async () => {
    assert.equal((await admin("POST", "/api/databases", { name: "Bad-Name", engine: "postgres" })).status, 400);
    assert.equal((await admin("POST", "/api/databases", { name: "postgres", engine: "postgres" })).status, 400);
    assert.equal((await admin("POST", "/api/databases", { name, engine: "postgres" })).status, 409);
  });

  test("an app can connect with the connection string, over TLS", async () => {
    const client = new pg.Client({ connectionString: externalUrl.replace("?sslmode=require", ""), ssl: { rejectUnauthorized: false } });
    await client.connect();
    try {
      await client.query("CREATE TABLE app_notes (id serial PRIMARY KEY, body text)");
      await client.query("INSERT INTO app_notes (body) VALUES ($1)", ["from the app"]);
      const { rows } = await client.query("SELECT body, (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS tls FROM app_notes");
      assert.deepEqual(rows, [{ body: "from the app", tls: true }]);
    } finally {
      await client.end();
    }
  });

  test("isolation: the app user cannot reach other databases", async () => {
    const other = new pg.Client({ connectionString: externalUrl.replace(`/${name}?sslmode=require`, "/heaven"), ssl: { rejectUnauthorized: false } });
    await assert.rejects(other.connect(), /permission denied|CONNECT privilege/i);
    await other.end().catch(() => {});
  });

  test("query console: multi-statement script, then SELECT", async () => {
    const r = await query(id, `CREATE TABLE users (id serial PRIMARY KEY, email text UNIQUE NOT NULL);
      CREATE TABLE posts (id serial PRIMARY KEY, user_id int NOT NULL REFERENCES users(id), title text);
      INSERT INTO users (email) VALUES ('a@x.com'), ('b@x.com');
      INSERT INTO posts (user_id, title) VALUES (1, 'Hello');`);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.results.map((x: any) => x.command), ["CREATE", "CREATE", "INSERT", "INSERT"]);

    const sel = await query(id, "SELECT u.email, p.title FROM posts p JOIN users u ON u.id = p.user_id");
    assert.deepEqual(sel.body.results[0].fields, ["email", "title"]);
    assert.deepEqual(sel.body.results[0].rows, [["a@x.com", "Hello"]]);
  });

  test("query console: large results are capped at 1,000 rows", async () => {
    const r = await query(id, "SELECT g FROM generate_series(1, 25000) g");
    assert.equal(r.body.results[0].rowCount, 1000);
    assert.equal(r.body.results[0].truncated, true);
  });

  test("query console: errors come back with their position", async () => {
    const r = await query(id, "SELECT * FROM missing_table");
    assert.equal(r.status, 400);
    assert.match(r.body.error, /does not exist/);
    assert.equal(r.body.position, 15);
  });

  test("query console runs as the app user: privileged commands are refused", async () => {
    assert.match((await query(id, "CREATE DATABASE sneaky")).body.error, /permission denied/);
    assert.match((await query(id, "SELECT * FROM pg_authid")).body.error, /permission denied/);
  });

  test("schema: tables, keys and relationships", async () => {
    const r = await admin("GET", `/api/databases/${id}/schema`);
    assert.equal(r.status, 200);
    const posts = r.body.tables.find((t: any) => t.name === "posts");
    assert.ok(posts, "posts table listed");
    assert.equal(posts.columns.find((c: any) => c.name === "id").pk, true);
    assert.deepEqual(posts.columns.find((c: any) => c.name === "user_id").fk, { table: "users", column: "id" });
    assert.ok(r.body.relations.some((rel: any) => rel.from.table === "posts" && rel.to.table === "users"));
    assert.equal(r.body.tables.find((t: any) => t.name === "users").columns.find((c: any) => c.name === "email").unique, true);
  });

  test("latency monitor: on-demand check and history", async () => {
    const check = await admin("POST", `/api/databases/${id}/check`);
    assert.equal(check.body.ok, true, check.text);
    assert.ok(check.body.latencyMs >= 0);
    const series = await admin("GET", `/api/databases/${id}/latency?hours=1`);
    assert.ok(series.body.points.length >= 1);
  });

  test("size is measured: bytes on disk and the number of tables", async () => {
    const sys = await admin("GET", "/api/system?fresh=1");
    const me = sys.body.databases.find((d: any) => d.id === id);
    assert.ok(me.bytes > 1_000_000, JSON.stringify(me)); // an empty Postgres database is ~7 MB
    assert.equal(me.items, 3); // app_notes, users, posts
    assert.equal((await admin("GET", `/api/databases/${id}`)).body.size.items, 3);
  });

  test("rotate password: the old one is refused, the new one works, data is kept", async () => {
    const r = await admin("POST", `/api/databases/${id}/rotate-password`);
    assert.equal(r.status, 200, r.text);
    const newUrl: string = r.body.connection.external;
    assert.notEqual(newUrl, externalUrl);
    const open = (url: string) => new pg.Client({ connectionString: url.replace("?sslmode=require", ""), ssl: { rejectUnauthorized: false } });
    const old = open(externalUrl);
    await assert.rejects(old.connect(), /password authentication failed/);
    await old.end().catch(() => {});
    const client = open(newUrl);
    await client.connect();
    try {
      assert.deepEqual((await client.query("SELECT body FROM app_notes")).rows, [{ body: "from the app" }]);
    } finally {
      await client.end();
    }
    externalUrl = newUrl;
    // The latency monitor and the console switch to the new password too.
    assert.equal((await admin("POST", `/api/databases/${id}/check`)).body.ok, true);
    assert.equal((await query(id, "SELECT 1 AS one")).status, 200);
  });

  test("delete needs the exact name", async () => {
    assert.equal((await admin("DELETE", `/api/databases/${id}`, { confirm: "nope" })).status, 400);
  });
});

describe("MongoDB database lifecycle", () => {
  const name = `ci_mongo_${RUN}`;
  let id = "";
  let externalUrl = "";

  before(async () => {
    const r = await admin("POST", "/api/databases", { name, engine: "mongo" });
    assert.equal(r.status, 201, r.text);
    id = r.body.id;
    externalUrl = r.body.connection.external;
  });
  after(async () => {
    if (id) await admin("DELETE", `/api/databases/${id}`, { confirm: name });
  });

  test("an app can connect with the connection string and read/write", async () => {
    const client = new MongoClient(externalUrl, { serverSelectionTimeoutMS: 10_000 });
    await client.connect();
    try {
      await client.db().collection("app_events").insertOne({ kind: "signup" });
      assert.equal(await client.db().collection("app_events").countDocuments(), 1);
      // isolation: this user cannot write into another database
      await assert.rejects(client.db("some_other_db").collection("x").insertOne({ a: 1 }), /not authorized|Unauthorized/i);
    } finally {
      await client.close();
    }
  });

  test("rotate password: the old one is refused, the new one works", async () => {
    const r = await admin("POST", `/api/databases/${id}/rotate-password`);
    assert.equal(r.status, 200, r.text);
    const old = new MongoClient(externalUrl, { serverSelectionTimeoutMS: 10_000 });
    await assert.rejects(old.connect(), /Authentication failed/i);
    await old.close().catch(() => {});
    externalUrl = r.body.connection.external;
    const client = new MongoClient(externalUrl, { serverSelectionTimeoutMS: 10_000 });
    await client.connect();
    try {
      assert.equal(await client.db().collection("app_events").countDocuments(), 1);
    } finally {
      await client.close();
    }
    assert.equal((await admin("POST", `/api/databases/${id}/check`)).body.ok, true);
  });

  test("size is measured: collections", async () => {
    const sys = await admin("GET", "/api/system?fresh=1");
    const me = sys.body.databases.find((d: any) => d.id === id);
    assert.ok(me.bytes > 0, JSON.stringify(me));
    assert.equal(me.items, 1); // app_events
  });

  test("query console: mongosh-style commands", async () => {
    const ins = await query(id, "db.users.insertMany([{ _id: ObjectId('65a000000000000000000001'), name: 'Aye', age: 31 }, { name: 'Bo', age: 25 }])");
    assert.equal(ins.status, 200, ins.text);
    await query(id, "db.posts.insertOne({ title: 'Hi', userId: ObjectId('65a000000000000000000001') })");
    const found = await query(id, "db.users.find({ age: { $gt: 20 } }, { name: 1, _id: 0 }).sort({ age: -1 }).limit(5)");
    assert.deepEqual(found.body.results[0].documents, [{ name: "Aye" }, { name: "Bo" }]);
    const count = await query(id, "db.users.countDocuments({})");
    assert.equal(count.body.results[0].value, 2);
  });

  test("query console: unsupported commands and isolation", async () => {
    assert.match((await query(id, "db.users.mapReduce()")).body.error, /not supported/);
    assert.match((await query(id, "db.runCommand({ listDatabases: 1 })")).body.error, /admin database|not authorized/i);
  });

  test("schema: inferred fields and guessed relationships", async () => {
    const r = await admin("GET", `/api/databases/${id}/schema`);
    const users = r.body.tables.find((t: any) => t.name === "users");
    assert.ok(users.columns.some((c: any) => c.name === "age" && c.type === "int"));
    assert.ok(r.body.relations.some((rel: any) => rel.from.table === "posts" && rel.to.table === "users" && rel.guessed));
  });
});

describe("Redis database lifecycle", () => {
  const name = `ci_redis_${RUN}`;
  const prefix = `${name}:`;
  let id = "";
  let externalUrl = "";

  before(async () => {
    const r = await admin("POST", "/api/databases", { name, engine: "redis" });
    assert.equal(r.status, 201, r.text);
    id = r.body.id;
    externalUrl = r.body.connection.external;
    assert.equal(r.body.connection.keyPrefix, prefix);
    assert.match(externalUrl, /^rediss:\/\//);
  });
  after(async () => {
    if (id) await admin("DELETE", `/api/databases/${id}`, { confirm: name });
  });

  const connect = async () => {
    const c = createClient({ url: externalUrl, socket: { tls: true, rejectUnauthorized: false, reconnectStrategy: false } });
    c.on("error", () => {});
    await c.connect();
    return c;
  };

  test("an app can connect over TLS and use keys under its prefix", async () => {
    const c = await connect();
    try {
      assert.equal(await c.set(`${prefix}greeting`, "hello"), "OK");
      assert.equal(await c.get(`${prefix}greeting`), "hello");
      await c.hSet(`${prefix}user:1`, { name: "Aye" });
      await c.expire(`${prefix}greeting`, 600);
    } finally {
      c.destroy();
    }
  });

  test("isolation: no keys outside the prefix, no server-wide commands", async () => {
    const c = await connect();
    try {
      await assert.rejects(c.set("no_prefix", "x"), /NOPERM/);
      await assert.rejects(c.get("other_app:secret"), /NOPERM/);
      await assert.rejects(c.sendCommand(["FLUSHALL"]), /NOPERM/);
      await assert.rejects(c.sendCommand(["KEYS", "*"]), /NOPERM/);
      await assert.rejects(c.sendCommand(["SCAN", "0"]), /NOPERM/);
      await assert.rejects(c.sendCommand(["CONFIG", "GET", "maxmemory"]), /NOPERM/);
    } finally {
      c.destroy();
    }
  });

  test("query console: one command per line, prefix hint on mistakes", async () => {
    const r = await query(id, `INCR ${prefix}hits\nINCR ${prefix}hits\nGET ${prefix}hits`);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.results.map((x: any) => x.value), [1, 2, "2"]);
    const bad = await query(id, "SET greeting hi");
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, new RegExp(`must start with "${prefix}"`));
  });

  test("keys browser lists the database's keys with type and expiry", async () => {
    const r = await admin("GET", `/api/databases/${id}/schema`);
    assert.equal(r.body.engine, "redis");
    const byKey = Object.fromEntries(r.body.keys.map((k: any) => [k.key, k]));
    assert.equal(byKey[`${prefix}greeting`].type, "string");
    assert.ok(byKey[`${prefix}greeting`].ttl > 0);
    assert.equal(byKey[`${prefix}user:1`].type, "hash");
    assert.ok(r.body.keys.every((k: any) => k.key.startsWith(prefix)));
  });

  test("size is measured: memory of the app's own keys", async () => {
    const sys = await admin("GET", "/api/system?fresh=1");
    const me = sys.body.databases.find((d: any) => d.id === id);
    assert.ok(me.bytes > 0, JSON.stringify(me));
    assert.ok(me.items >= 2, JSON.stringify(me));
    assert.ok(sys.body.redis.maxBytes > 0 && sys.body.redis.usedBytes > 0);
  });

  test("rotate password: the old one is refused and open connections are closed", async () => {
    const before = await connect();
    const r = await admin("POST", `/api/databases/${id}/rotate-password`);
    assert.equal(r.status, 200, r.text);
    await assert.rejects(before.get(`${prefix}greeting`)); // disconnected by the rotation
    before.destroy();
    await assert.rejects(connect(), /WRONGPASS|invalid username-password/i);
    externalUrl = r.body.connection.external;
    const c = await connect();
    try {
      assert.equal(await c.get(`${prefix}greeting`), "hello");
    } finally {
      c.destroy();
    }
  });

  test("latency monitor works for Redis", async () => {
    const r = await admin("POST", `/api/databases/${id}/check`);
    assert.equal(r.body.ok, true, r.text);
  });

  test("deleting removes the keys and the user", async () => {
    const del = await admin("DELETE", `/api/databases/${id}`, { confirm: name });
    assert.equal(del.status, 200, del.text);
    id = "";
    await assert.rejects(connect(), /WRONGPASS|invalid username-password/i);
  });
});

describe("file storage", () => {
  const bucket = `ci-bucket-${RUN}`;
  let key = "";
  const auth = () => ({ Authorization: `Bearer ${key}` });

  before(async () => {
    const r = await admin("POST", "/api/buckets", { name: bucket, public: false });
    assert.equal(r.status, 201, r.text);
    key = r.body.apiKey;
    assert.match(key, /^hvn_/);
  });
  after(async () => {
    await admin("DELETE", `/api/buckets/${bucket}`, { confirm: bucket });
  });

  test("upload with PUT, download with the key", async () => {
    const up = await call("PUT", `/storage/${bucket}/docs/hello%20world.txt`, { headers: auth(), raw: "hello heaven" });
    assert.equal(up.status, 201, up.text);
    assert.equal(up.body.path, "docs/hello world.txt");
    const down = await call("GET", `/storage/${bucket}/docs/hello%20world.txt`, { headers: auth() });
    assert.equal(down.status, 200);
    assert.equal(down.text, "hello heaven");
  });

  test("private bucket: no key is 401, a wrong key is 403", async () => {
    assert.equal((await call("GET", `/storage/${bucket}/docs/hello%20world.txt`)).status, 401);
    assert.equal((await call("GET", `/storage/${bucket}/docs/hello%20world.txt`, { headers: { Authorization: "Bearer hvn_wrong" } })).status, 403);
  });

  test("signed links work until tampered with", async () => {
    const s = await call("POST", `/storage/${bucket}/sign`, { headers: auth(), json: { path: "docs/hello world.txt", expiresIn: 60 } });
    assert.equal(s.status, 200, s.text);
    const url = new URL(s.body.url);
    assert.equal((await call("GET", url.pathname + url.search)).text, "hello heaven");
    assert.equal((await call("GET", `${url.pathname}${url.search}x`)).status, 403);
  });

  test("paths cannot escape the bucket", async () => {
    const r = await call("PUT", `/storage/${bucket}/..%2F..%2Fescape.txt`, { headers: auth(), raw: "x" });
    assert.equal(r.status, 400);
  });

  test("multipart upload keeps existing files (auto-rename)", async () => {
    const form = new FormData();
    form.append("file", new Blob(["one"]), "photo.png");
    form.append("file", new Blob(["two"]), "photo.png");
    const r = await call("POST", `/storage/${bucket}/upload?folder=images`, { headers: auth(), raw: form });
    assert.equal(r.status, 201, r.text);
    assert.deepEqual(r.body.files.map((f: any) => f.path), ["images/photo.png", "images/photo (1).png"]);
  });

  test("list, move and delete", async () => {
    const ls = await call("GET", `/storage/${bucket}?prefix=images`, { headers: auth() });
    assert.equal(ls.body.files.length, 2);
    const mv = await call("POST", `/storage/${bucket}/move`, { headers: auth(), json: { from: "images/photo (1).png", to: "images/renamed.png" } });
    assert.equal(mv.status, 200, mv.text);
    assert.equal((await call("DELETE", `/storage/${bucket}/images`, { headers: auth() })).status, 409);
    assert.equal((await call("DELETE", `/storage/${bucket}/images?recursive=true`, { headers: auth() })).status, 200);
  });

  test("HTML uploads are served as sandboxed downloads", async () => {
    await call("PUT", `/storage/${bucket}/page.html`, { headers: auth(), raw: "<script>alert(1)</script>" });
    const r = await call("GET", `/storage/${bucket}/page.html`, { headers: auth() });
    assert.match(r.headers.get("content-disposition") ?? "", /^attachment/);
    assert.match(r.headers.get("content-security-policy") ?? "", /sandbox/);
  });

  test("rotating the key revokes the old one", async () => {
    const old = key;
    const r = await admin("POST", `/api/buckets/${bucket}/rotate-key`);
    key = r.body.apiKey;
    assert.notEqual(key, old);
    assert.equal((await call("GET", `/storage/${bucket}`, { headers: { Authorization: `Bearer ${old}` } })).status, 403);
    assert.equal((await call("GET", `/storage/${bucket}`, { headers: auth() })).status, 200);
  });
});

describe("activity history", () => {
  test("needs login", async () => {
    assert.equal((await call("GET", "/api/activity")).status, 401);
    assert.equal((await call("POST", "/api/activity", { json: { kind: "backup.finished", message: "x" } })).status, 401);
  });

  test("records what happened above, newest first", async () => {
    const r = await admin("GET", "/api/activity?limit=200");
    assert.equal(r.status, 200);
    const items: any[] = r.body.items;
    const has = (kind: string, target?: string) => items.some((i) => i.kind === kind && (!target || i.target === target));
    assert.ok(has("database.created", `ci_pg_${RUN}`));
    assert.ok(has("database.password_rotated", `ci_pg_${RUN}`));
    assert.ok(has("database.deleted", `ci_redis_${RUN}`));
    assert.ok(has("bucket.created", `ci-bucket-${RUN}`));
    assert.ok(has("bucket.key_rotated", `ci-bucket-${RUN}`));
    assert.ok(has("auth.login_failed"));
    assert.ok(items.every((i, n) => n === 0 || items[n - 1].id > i.id), "newest first");
    // Never store secrets in the history.
    assert.doesNotMatch(JSON.stringify(items), new RegExp(PASSWORD!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  test("filter: problems only, and paging with before", async () => {
    const problems = await admin("GET", "/api/activity?filter=problems&limit=50");
    assert.ok(problems.body.items.length > 0);
    assert.ok(problems.body.items.every((i: any) => i.level === "warn" || i.level === "error"));
    const page1 = await admin("GET", "/api/activity?limit=3");
    assert.equal(page1.body.items.length, 3);
    assert.equal(page1.body.more, true);
    const page2 = await admin("GET", `/api/activity?limit=3&before=${page1.body.items[2].id}`);
    assert.ok(page2.body.items.every((i: any) => i.id < page1.body.items[2].id));
  });

  test("scripts can add entries (backups), Heaven's own kinds are reserved", async () => {
    const ok = await admin("POST", "/api/activity", { kind: "backup.finished", message: `Backup ${RUN} finished: 1 MB` });
    assert.equal(ok.status, 201, ok.text);
    assert.equal((await admin("POST", "/api/activity", { kind: "database.deleted", message: "fake" })).status, 400);
    assert.equal((await admin("POST", "/api/activity", { kind: "no dots", message: "x" })).status, 400);
    assert.equal((await admin("POST", "/api/activity", { kind: "backup.finished", message: "" })).status, 400);
    const sys = await admin("GET", "/api/system");
    assert.equal(sys.body.lastBackup.message, `Backup ${RUN} finished: 1 MB`);
  });
});

describe("server resources", () => {
  test("disk and memory of the server", async () => {
    const r = await admin("GET", "/api/system");
    assert.equal(r.status, 200);
    const { disk, memory } = r.body;
    assert.ok(disk.totalBytes > 0 && disk.freeBytes > 0 && disk.usedPct >= 0 && disk.usedPct <= 100);
    assert.ok(["ok", "warn", "critical"].includes(disk.level));
    assert.ok(memory.totalBytes > 0 && memory.availableBytes > 0);
  });

  test("needs login", async () => {
    assert.equal((await call("GET", "/api/system")).status, 401);
  });
});
