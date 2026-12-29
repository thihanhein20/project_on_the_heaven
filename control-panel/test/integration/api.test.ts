/**
 * Integration tests: run against a live Heaven stack (docker compose).
 *   BASE_URL=http://localhost:8080 ADMIN_PASSWORD=... npm run test:integration
 * Every resource is created with a unique suffix and deleted at the end.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { MongoClient } from "mongodb";
import pg from "pg";
import { createClient } from "redis";
import { currentStep, totpAt } from "../../src/totp.js";
import { checkCode, newBrowserKey, openRecord, openSealedKey, toBase64Url } from "../../public/viewer/viewer.js";
import { encryptRecord, parseLinkUri, sealForBrowser } from "../link-phone.js";

const BASE = process.env.BASE_URL ?? "http://localhost:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
if (!PASSWORD) throw new Error("Set ADMIN_PASSWORD (e.g. source the stack's .env)");
const RUN = Date.now().toString(36);
const ADMIN = { Authorization: `Bearer ${PASSWORD}` };
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "admin@heaven.local";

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

/** While paused, the explorer, checks and new passwords are refused with a clear 409. */
async function assertPausedRefusals(id: string) {
  for (const r of [await query(id, "SELECT 1"), await admin("POST", `/api/databases/${id}/check`), await admin("POST", `/api/databases/${id}/rotate-password`)]) {
    assert.equal(r.status, 409, r.text);
    assert.match(r.body.error, /paused/);
  }
  const listed = (await admin("GET", "/api/databases")).body.find((d: any) => d.id === id);
  assert.equal(listed.paused, true);
  assert.ok(listed.pausedAt);
}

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
  const favicon = await call("GET", "/favicon.svg");
  assert.equal(favicon.status, 200);
  assert.match(favicon.text, /fill="#2F6FED"/); // the brand's sky blue
  const ico = await fetch(`${BASE}/favicon.ico`);
  assert.equal(ico.status, 200);
  const page = await call("GET", "/");
  assert.match(page.text, /rel="icon" href="\/favicon.svg"/);
});

describe("authentication", () => {
  test("API requires login", async () => {
    assert.equal((await call("GET", "/api/databases")).status, 401);
    assert.equal((await call("GET", "/api/databases", { headers: { Authorization: "Bearer wrong" } })).status, 401);
  });

  test("wrong password is refused, right password sets a session cookie", async () => {
    assert.equal((await call("POST", "/api/login", { json: { email: ADMIN_EMAIL, password: "definitely-wrong" } })).status, 401);
    // Unknown emails get the same answer, so they can't be used to find out which accounts exist.
    const unknown = await call("POST", "/api/login", { json: { email: `nobody-${RUN}@example.com`, password: PASSWORD } });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error, "Wrong email or password");
    const ok = await call("POST", "/api/login", { json: { email: ADMIN_EMAIL, password: PASSWORD } });
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get("set-cookie") ?? "";
    assert.match(cookie, /heaven_session=/);
    assert.match(cookie, /HttpOnly/i);
    const session = await call("GET", "/api/session", { headers: { Cookie: cookie.split(";")[0] } });
    assert.equal(session.body.loggedIn, true);
    // The running build reports the release from release.json; logged-out visitors don't see it.
    const release = JSON.parse(readFileSync(new URL("../../release.json", import.meta.url), "utf8"));
    assert.deepEqual(session.body.release, release);
    assert.equal((await call("GET", "/api/session")).body.release, undefined);
  });

  test("security headers are set", async () => {
    const r = await call("GET", "/");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  });

  test("a client reaching the dashboard directly can't choose its address with X-Forwarded-For", async () => {
    // Only Caddy may say who the client is. This request comes straight to the dashboard, so the header is
    // ignored, and Activity (like the login and request limits) sees the real address.
    const fake = `203.0.113.${Math.floor(Math.random() * 200) + 20}`;
    const r = await call("POST", "/api/buckets", {
      json: { name: "x" }, headers: { Cookie: "heaven_session=none", Origin: "null", "X-Forwarded-For": fake },
    });
    assert.equal(r.status, 403);
    const items: any[] = (await admin("GET", "/api/activity?limit=50")).body.items;
    const blocked = items.find((i) => i.kind === "auth.cross_site_blocked");
    assert.ok(blocked, "the blocked request is in Activity");
    assert.ok(blocked.ip && blocked.ip !== fake, `recorded ${blocked.ip}, not the address the client made up`);
  });

  test("only the dashboard's own pages can change things with the login cookie", async () => {
    const ok = await call("POST", "/api/login", { json: { email: ADMIN_EMAIL, password: PASSWORD } });
    const Cookie = (ok.headers.get("set-cookie") ?? "").split(";")[0];
    const b = `ci-csrf-${RUN}`;
    const make = (headers: Record<string, string>) =>
      call("POST", "/api/buckets", { json: { name: b, public: false }, headers: { Cookie, ...headers } });
    // A page on a sibling subdomain (blog.example.com next to heaven.example.com) gets the cookie sent along.
    for (const headers of [{ "Sec-Fetch-Site": "same-site" }, { "Sec-Fetch-Site": "cross-site" }, { Origin: "https://blog.example.com" }, { Origin: "null" }]) {
      const r = await make(headers);
      assert.equal(r.status, 403, JSON.stringify(headers));
      assert.match(r.body.error, /another page/);
    }
    // Reading is unaffected, and so are the dashboard itself, scripts and apps (no browser headers), and keys.
    assert.equal((await call("GET", "/api/buckets", { headers: { Cookie, "Sec-Fetch-Site": "cross-site" } })).status, 200);
    assert.equal((await make({ "Sec-Fetch-Site": "same-origin", Origin: BASE })).status, 201);
    assert.equal((await call("POST", `/api/buckets/${b}/rotate-key`, { headers: { Cookie } })).status, 200);
    assert.equal((await call("DELETE", `/api/buckets/${b}`, { json: { confirm: b }, headers: { ...ADMIN, Origin: "https://elsewhere.example" } })).status, 200);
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

  test("pause: open connections end, nobody can log in, the data stays; resume lets the same string in", async () => {
    const open = (url: string) => new pg.Client({ connectionString: url.replace("?sslmode=require", ""), ssl: { rejectUnauthorized: false } });
    const live = open(externalUrl);
    live.on("error", () => {});
    await live.connect();
    const p = await admin("POST", `/api/databases/${id}/pause`);
    assert.equal(p.status, 200, p.text);
    assert.equal(p.body.paused, true);
    await assert.rejects(live.query("SELECT 1")); // its session was ended
    await live.end().catch(() => {});
    const refused = open(externalUrl);
    await assert.rejects(refused.connect(), /not permitted to log in/);
    await refused.end().catch(() => {});
    await assertPausedRefusals(id);
    assert.equal((await admin("POST", `/api/databases/${id}/pause`)).status, 200); // repeating is harmless

    const r = await admin("POST", `/api/databases/${id}/resume`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.paused, false);
    assert.equal(r.body.pausedAt, null);
    const client = open(externalUrl);
    await client.connect();
    try {
      assert.deepEqual((await client.query("SELECT body FROM app_notes")).rows, [{ body: "from the app" }]);
    } finally {
      await client.end();
    }
    assert.equal((await admin("POST", `/api/databases/${id}/check`)).body.ok, true);
    assert.equal((await admin("POST", `/api/databases/${id}/resume`)).status, 200); // repeating is harmless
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

  test("TLS is required: a client without it is refused, and both strings ask for it", async () => {
    const plain = new MongoClient(externalUrl.replace(/&tls=true&tlsAllowInvalidCertificates=true/, ""), { serverSelectionTimeoutMS: 3_000 });
    await assert.rejects(plain.connect(), /closed|Server selection timed out|ECONNRESET/i);
    await plain.close().catch(() => {});
    const r = await admin("GET", `/api/databases/${id}`);
    for (const url of [r.body.connection.external, r.body.connection.internal]) assert.match(url, /[?&]tls=true(&|$)/);
  });

  test("rotate password: the old one is refused, the new one works", async () => {
    const r = await admin("POST", `/api/databases/${id}/rotate-password`);
    assert.equal(r.status, 200, r.text);
    const old = new MongoClient(externalUrl,{ serverSelectionTimeoutMS: 10_000 });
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

  test("pause: nobody can log in, the data stays; resume lets the same string in", async () => {
    const p = await admin("POST", `/api/databases/${id}/pause`);
    assert.equal(p.status, 200, p.text);
    const refused = new MongoClient(externalUrl, { serverSelectionTimeoutMS: 10_000 });
    await assert.rejects(refused.connect(), /Authentication failed/i);
    await refused.close().catch(() => {});
    await assertPausedRefusals(id);
    assert.equal((await admin("POST", `/api/databases/${id}/pause`)).status, 200);

    assert.equal((await admin("POST", `/api/databases/${id}/resume`)).status, 200);
    const client = new MongoClient(externalUrl, { serverSelectionTimeoutMS: 10_000 });
    await client.connect();
    try {
      assert.equal(await client.db().collection("app_events").countDocuments(), 1);
      // Still only its own database after coming back.
      await assert.rejects(client.db("some_other_db").collection("x").insertOne({ a: 1 }), /not authorized|Unauthorized/i);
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
    assert.equal(r.body.app, undefined, "only App Data databases have an App view");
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

  test("pause: open connections end, nobody can log in, the keys stay; resume lets the same string in", async () => {
    const live = await connect();
    const p = await admin("POST", `/api/databases/${id}/pause`);
    assert.equal(p.status, 200, p.text);
    await assert.rejects(live.get(`${prefix}greeting`)); // disconnected
    live.destroy();
    await assert.rejects(connect(), /WRONGPASS|invalid username-password/i);
    await assertPausedRefusals(id);

    assert.equal((await admin("POST", `/api/databases/${id}/resume`)).status, 200);
    const c = await connect();
    try {
      assert.equal(await c.get(`${prefix}greeting`), "hello");
      await assert.rejects(c.set("no_prefix", "x"), /NOPERM/); // same limits as before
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

  test("only safe types open in the browser; HTML, SVG, every XML format and scripts are sandboxed downloads", async () => {
    const xml = `<?xml version="1.0"?><x xmlns:h="http://www.w3.org/1999/xhtml"><h:script>alert(1)</h:script></x>`;
    const served = async (file: string, body: string) => {
      await call("PUT", `/storage/${bucket}/${file}`, { headers: auth(), raw: body });
      const r = await call("GET", `/storage/${bucket}/${file}`, { headers: auth() });
      return { disposition: (r.headers.get("content-disposition") ?? "").split(";")[0], sandbox: /sandbox/.test(r.headers.get("content-security-policy") ?? "") };
    };
    for (const file of ["page.html", "page.xhtml", "logo.svg", "feed.rss", "feed.atom", "data.rdf", "style.xslt", "app.js", "unknown.bin"]) {
      assert.deepEqual(await served(file, file.endsWith(".html") ? "<script>alert(1)</script>" : xml), { disposition: "attachment", sandbox: true }, file);
    }
    for (const file of ["photo.png", "notes.txt", "data.json"]) assert.deepEqual(await served(file, "x"), { disposition: "inline", sandbox: true }, file);
    assert.deepEqual(await served("doc.pdf", "%PDF-1.4"), { disposition: "inline", sandbox: false }); // browsers can't show a sandboxed PDF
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

describe("accounts, roles and permissions", () => {
  const dbName = `ci_scope_${RUN}`;
  const otherDbName = `ci_other_${RUN}`;
  const bucket = `ci-scope-${RUN}`;
  const otherBucket = `ci-noaccess-${RUN}`;
  const devEmail = `dev-${RUN}@example.com`;
  const adminEmail = `admin-${RUN}@example.com`;
  let dbId = "", otherDbId = "", bucketId = "", roleId = "", devId = "", adminId = "";
  let dev = ""; // the limited account's session cookie
  let devPassword = "dev-own-password-123";

  const as = (cookie: string) => <T = any>(method: string, path: string, json?: unknown) =>
    call<T>(method, path, { json, headers: { Cookie: cookie } });
  const login = async (email: string, password: string) => {
    const r = await call("POST", "/api/login", { json: { email, password } });
    return { ...r, cookie: (r.headers.get("set-cookie") ?? "").split(";")[0] };
  };
  /** Logs in with a temporary password and replaces it, as a new person would. */
  const firstLogin = async (email: string, temp: string, own: string) => {
    const l = await login(email, temp);
    assert.equal(l.status, 200, l.text);
    assert.equal((await as(l.cookie)("POST", "/api/me/password", { current: temp, next: own })).status, 200);
    return l.cookie;
  };

  before(async () => {
    dbId = (await admin("POST", "/api/databases", { name: dbName, engine: "postgres" })).body.id;
    otherDbId = (await admin("POST", "/api/databases", { name: otherDbName, engine: "postgres" })).body.id;
    await admin("POST", "/api/buckets", { name: bucket });
    await admin("POST", "/api/buckets", { name: otherBucket });
    const team = await admin("GET", "/api/team");
    bucketId = team.body.resources.buckets.find((b: any) => b.name === bucket).id;
    const role = await admin("POST", "/api/roles", {
      name: `CI dev ${RUN}`, permissions: ["databases.query", "buckets.write"], scopeAll: false, databases: [dbId], buckets: [bucketId],
    });
    assert.equal(role.status, 201, role.text);
    roleId = role.body.id;
    // "Query" and "upload" need "view": the server adds it.
    assert.deepEqual(role.body.permissions, ["databases.view", "databases.query", "buckets.view", "buckets.write"]);
  });
  after(async () => {
    await admin("PATCH", "/api/settings", { require2fa: false });
    for (const id of [devId, adminId]) if (id) await admin("DELETE", `/api/users/${id}`);
    if (roleId) await admin("DELETE", `/api/roles/${roleId}`);
    await admin("DELETE", `/api/databases/${dbId}`, { confirm: dbName });
    await admin("DELETE", `/api/databases/${otherDbId}`, { confirm: otherDbName });
    await admin("DELETE", `/api/buckets/${bucket}`, { confirm: bucket });
    await admin("DELETE", `/api/buckets/${otherBucket}`, { confirm: otherBucket });
  });

  test("a new account gets a temporary password and must choose its own first", async () => {
    const created = await admin("POST", "/api/users", { email: devEmail.toUpperCase(), name: "CI Dev", roleId });
    assert.equal(created.status, 201, created.text);
    devId = created.body.user.id;
    assert.equal(created.body.user.email, devEmail); // stored lowercase
    assert.equal((await admin("POST", "/api/users", { email: devEmail, name: "Again", roleId })).status, 409);

    const l = await login(devEmail, created.body.temporaryPassword);
    assert.equal(l.status, 200);
    const gated = await as(l.cookie)("GET", "/api/databases");
    assert.equal(gated.status, 403);
    assert.equal(gated.body.gate, "change_password");
    assert.equal((await as(l.cookie)("POST", "/api/me/password", { current: created.body.temporaryPassword, next: "short" })).status, 400);
    assert.equal((await as(l.cookie)("POST", "/api/me/password", { current: created.body.temporaryPassword, next: devPassword })).status, 200);
    dev = l.cookie;
    assert.equal((await as(dev)("GET", "/api/databases")).status, 200);
  });

  test("a limited role sees only its databases, with passwords left out", async () => {
    const d = as(dev);
    const list = await d("GET", "/api/databases");
    assert.deepEqual(list.body.map((x: any) => x.name), [dbName]);
    const detail = await d("GET", `/api/databases/${dbId}`);
    assert.equal(detail.body.connection.passwordHidden, true);
    assert.match(detail.body.connection.external, /:\*{8}@/);
    assert.equal((await d("GET", `/api/databases/${otherDbId}`)).status, 404); // outside the role: as if it didn't exist
    assert.equal((await d("POST", `/api/databases/${otherDbId}/query`, { query: "SELECT 1" })).status, 404);
    assert.equal((await d("POST", `/api/databases/${dbId}/query`, { query: "SELECT 1 AS one" })).status, 200);
    assert.equal((await d("DELETE", `/api/databases/${dbId}`, { confirm: dbName })).status, 403);
    assert.equal((await d("POST", `/api/databases/${dbId}/rotate-password`)).status, 403);
    assert.equal((await d("POST", "/api/databases", { name: `ci_nope_${RUN}`, engine: "postgres" })).status, 403);
    for (const path of ["/api/team", "/api/system", "/api/system/containers", "/api/activity"]) assert.equal((await d("GET", path)).status, 403, path);
  });

  test("storage follows the role too", async () => {
    const d = as(dev);
    assert.deepEqual((await d("GET", "/api/buckets")).body.map((b: any) => b.name), [bucket]);
    const info = await d("GET", `/api/buckets/${bucket}`);
    assert.equal(info.body.apiKey, undefined); // only "API keys & settings" may see it
    const up = await call("PUT", `/storage/${bucket}/notes.txt`, { raw: "hi", headers: { Cookie: dev } });
    assert.equal(up.status, 201, up.text);
    assert.equal((await d("GET", `/storage/${otherBucket}`)).status, 404);
    assert.equal((await d("DELETE", `/api/buckets/${bucket}`, { confirm: bucket })).status, 403);
  });

  test("changing a role applies straight away", async () => {
    const r = await admin("PUT", `/api/roles/${roleId}`, {
      name: `CI dev ${RUN}`, permissions: ["databases.query", "databases.credentials", "buckets.write"], scopeAll: false, databases: [dbId], buckets: [bucketId],
    });
    assert.equal(r.status, 200, r.text);
    const detail = await as(dev)("GET", `/api/databases/${dbId}`);
    assert.equal(detail.body.connection.passwordHidden, false);
    assert.doesNotMatch(detail.body.connection.external, /\*{8}/);
  });

  test("two-factor login with an authenticator app, and one-time recovery codes", async () => {
    const d = as(dev);
    const setup = await d("POST", "/api/me/2fa/setup");
    assert.equal(setup.status, 200);
    assert.match(setup.body.qr, /^<svg/);
    assert.match(setup.body.uri, /^otpauth:\/\/totp\/Heaven/);
    assert.equal((await d("POST", "/api/me/2fa/enable", { code: "000000" })).status, 400);
    const enable = await d("POST", "/api/me/2fa/enable", { code: totpAt(setup.body.secret, currentStep()) });
    assert.equal(enable.status, 200, enable.text);
    const codes: string[] = enable.body.recoveryCodes;
    assert.equal(codes.length, 10);

    // The password alone is no longer enough.
    const step1 = await login(devEmail, devPassword);
    assert.equal(step1.body.twoFactor, true);
    assert.equal(step1.cookie, "");
    assert.equal((await call("POST", "/api/login/2fa", { json: { ticket: step1.body.ticket, code: "123456" } })).status, 401);
    assert.equal((await call("POST", "/api/login/2fa", { json: { ticket: "forged", code: codes[0] } })).status, 401);
    const ok = await call("POST", "/api/login/2fa", { json: { ticket: step1.body.ticket, code: codes[0] } });
    assert.equal(ok.status, 200, ok.text);
    assert.match(ok.headers.get("set-cookie") ?? "", /heaven_session=/);
    assert.equal((await call("POST", "/api/login/2fa", { json: { ticket: step1.body.ticket, code: codes[0] } })).status, 401); // used up

    const team = await admin("GET", "/api/team");
    assert.equal(team.body.users.find((u: any) => u.id === devId).totpEnabled, true);
  });

  test("an admin can't touch super admins; the last super admin can't be removed", async () => {
    const team = await admin("GET", "/api/team");
    const adminRole = team.body.roles.find((r: any) => r.builtin === "admin");
    const superRole = team.body.roles.find((r: any) => r.builtin === "super_admin");
    const superUser = team.body.users.find((u: any) => u.role.builtin === "super_admin" && u.active);
    const created = await admin("POST", "/api/users", { email: adminEmail, name: "CI Admin", roleId: adminRole.id });
    adminId = created.body.user.id;
    const a = as(await firstLogin(adminEmail, created.body.temporaryPassword, "admin-own-password-123"));

    assert.equal((await a("GET", "/api/team")).status, 200);
    assert.equal((await a("PATCH", `/api/users/${superUser.id}`, { active: false })).status, 403);
    assert.equal((await a("POST", `/api/users/${superUser.id}/reset-password`)).status, 403);
    assert.equal((await a("POST", "/api/users", { email: `x-${RUN}@example.com`, name: "X", roleId: superRole.id })).status, 403);
    assert.equal((await a("PATCH", `/api/users/${adminId}`, { roleId: superRole.id })).status, 400); // not your own role
    assert.equal((await a("PATCH", "/api/settings", { require2fa: true })).status, 403);
    assert.equal((await a("PUT", `/api/roles/${adminRole.id}`, { name: "Hacked", permissions: [], scopeAll: true })).status, 400);
    // A custom role can't include "manage accounts".
    assert.equal((await a("POST", "/api/roles", { name: `Bad ${RUN}`, permissions: ["users.manage"], scopeAll: true })).status, 400);
    // But an admin can manage a developer account.
    assert.equal((await a("PATCH", `/api/users/${devId}`, { name: "CI Developer" })).status, 200);

    const supers = team.body.users.filter((u: any) => u.role.builtin === "super_admin" && u.active);
    if (supers.length === 1) {
      assert.equal((await admin("PATCH", `/api/users/${superUser.id}`, { active: false })).status, 400);
      assert.equal((await admin("DELETE", `/api/users/${superUser.id}`)).status, 400);
    }
  });

  test("when 2FA is required, accounts without it must set it up first", async () => {
    const a = as((await login(adminEmail, "admin-own-password-123")).cookie);
    assert.equal((await admin("PATCH", "/api/settings", { require2fa: true })).status, 200);
    try {
      const gated = await a("GET", "/api/databases");
      assert.equal(gated.status, 403);
      assert.equal(gated.body.gate, "setup_2fa");
      assert.equal((await a("POST", "/api/me/2fa/setup")).status, 200); // the setup itself stays allowed
      assert.equal((await as(dev)("GET", "/api/databases")).status, 200); // dev has 2FA: not affected
    } finally {
      assert.equal((await admin("PATCH", "/api/settings", { require2fa: false })).status, 200);
    }
    assert.equal((await a("GET", "/api/databases")).status, 200);
  });

  test("inactive sessions are logged out; the automatic refresh doesn't keep them alive", async () => {
    assert.equal((await admin("PATCH", "/api/settings", { idleMinutes: 7 })).status, 400); // only the listed choices
    assert.equal((await admin("PATCH", "/api/settings", { idleMinutes: 5 })).status, 200);
    try {
      const cookie = (await login(adminEmail, "admin-own-password-123")).cookie;
      const withIdle = (ms: number) => call("GET", "/api/databases", { headers: { Cookie: cookie, "X-Heaven-Idle": String(ms) } });
      assert.equal((await withIdle(4 * 60_000)).status, 200); // away 4 minutes: still in
      assert.equal((await as(cookie)("GET", "/api/session")).body.idleMinutes, 5);
      const ended = await withIdle(6 * 60_000); // away 6 minutes: logged out
      assert.equal(ended.status, 401);
      assert.equal(ended.body.reason, "idle");
      assert.equal((await withIdle(0)).status, 401); // and the session is gone for good
      const items: any[] = (await admin("GET", "/api/activity?limit=20")).body.items;
      assert.ok(items.some((i) => i.kind === "auth.idle_logout" && i.actor === adminEmail));
    } finally {
      assert.equal((await admin("PATCH", "/api/settings", { idleMinutes: 15 })).status, 200);
    }
  });

  test("the server keeps its own inactivity clock, for apps and for a tab opened again later", { skip: !process.env.POSTGRES_PASSWORD && "needs POSTGRES_USER and POSTGRES_PASSWORD from the stack's .env" }, async () => {
    assert.equal((await admin("PATCH", "/api/settings", { idleMinutes: 5 })).status, 200);
    const db = new pg.Client({
      host: new URL(BASE).hostname, port: Number(process.env.PUBLIC_POSTGRES_PORT || 5432), database: "heaven",
      user: process.env.POSTGRES_USER, password: process.env.POSTGRES_PASSWORD, ssl: { rejectUnauthorized: false },
    });
    await db.connect();
    /** Pretends the session's last request was `minutes` ago. */
    const lastSeen = (cookie: string, minutes: number) => db.query(
      "UPDATE sessions SET last_seen_at = now() - make_interval(mins => $2) WHERE id_hash = $1",
      [createHash("sha256").update(cookie.slice(cookie.indexOf("=") + 1)).digest("hex"), minutes],
    );
    try {
      // Like an app: requests without the dashboard's idle report.
      const app = (await login(adminEmail, "admin-own-password-123")).cookie;
      assert.equal((await as(app)("GET", "/api/databases")).status, 200);
      await lastSeen(app, 4);
      assert.equal((await as(app)("GET", "/api/databases")).status, 200); // 4 minutes: still in
      await lastSeen(app, 6);
      const ended = await as(app)("GET", "/api/databases"); // 6 minutes: logged out
      assert.equal(ended.status, 401);
      assert.equal(ended.body.reason, "idle");

      // Like a dashboard tab closed in the evening and opened again: it starts counting afresh and reports 0.
      const tab = (await login(adminEmail, "admin-own-password-123")).cookie;
      await lastSeen(tab, 8 * 60);
      const reopened = await call("GET", "/api/session", { headers: { Cookie: tab, "X-Heaven-Idle": "0" } });
      assert.deepEqual([reopened.body.loggedIn, reopened.body.reason], [false, "idle"]);
    } finally {
      await db.end();
      assert.equal((await admin("PATCH", "/api/settings", { idleMinutes: 15 })).status, 200);
    }
  });

  test("deactivating an account logs it out; a role in use can't be deleted", async () => {
    const a = as((await login(adminEmail, "admin-own-password-123")).cookie);
    assert.equal((await a("GET", "/api/databases")).status, 200);
    assert.equal((await admin("PATCH", `/api/users/${adminId}`, { active: false })).status, 200);
    assert.equal((await a("GET", "/api/databases")).status, 401);
    assert.equal((await login(adminEmail, "admin-own-password-123")).status, 401);
    assert.equal((await admin("DELETE", `/api/roles/${roleId}`)).status, 409);
  });

  test("the activity history says who did what", async () => {
    const items: any[] = (await admin("GET", "/api/activity?limit=200")).body.items;
    const created = items.find((i) => i.kind === "account.created" && i.target === devEmail);
    assert.equal(created.actor, "server key");
    assert.ok(items.some((i) => i.kind === "account.2fa_enabled" && i.actor === devEmail));
    assert.ok(items.some((i) => i.kind === "account.recovery_code_used" && i.actor === devEmail));
    assert.ok(items.some((i) => i.kind === "account.updated" && i.actor === adminEmail));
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
    assert.ok(has("database.paused", `ci_pg_${RUN}`));
    assert.ok(has("database.resumed", `ci_redis_${RUN}`));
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

  test("the containers that run Heaven, from the read-only Docker proxy", async () => {
    const r = await admin("GET", "/api/system/containers");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.available, true, r.body.reason);
    const panel = r.body.containers.find((c: any) => c.project === "heaven" && c.service === "panel");
    assert.ok(panel, `no panel in ${r.text.slice(0, 300)}`);
    assert.equal(panel.state, "running");
    assert.ok(panel.memory.usedBytes > 0 && panel.memory.limitBytes > 0);
    assert.ok(typeof panel.cpuPct === "number" && panel.cpuPct >= 0 && panel.cpuPct <= 100);
    assert.ok(r.body.containers.some((c: any) => c.service === "postgres" && c.state === "running"));
    // Only Heaven's summary fields: none of Docker's environment variables (passwords), commands or mounts.
    for (const secret of ["Env", "ADMIN_PASSWORD", "POSTGRES_PASSWORD", "Mounts", "Cmd"]) assert.ok(!r.text.includes(secret), secret);
  });

  test("needs login", async () => {
    assert.equal((await call("GET", "/api/system")).status, 401);
    assert.equal((await call("GET", "/api/system/containers")).status, 401);
  });
});

describe("public documentation", () => {
  test("pages, Markdown, llms.txt and search need no login", async () => {
    const redirect = await fetch(`${BASE}/docs`, { redirect: "manual" });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), "/docs/overview");

    const page = await call("GET", "/docs/postgresql");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.match(page.text, /<h1>PostgreSQL<\/h1>/);
    assert.match(page.text, /sslmode=no-verify/);
    assert.doesNotMatch(page.text, /\{\{[A-Z_]+\}\}/, "placeholders are filled in");

    const md = await call("GET", "/docs/storage-api.md");
    assert.equal(md.status, 200);
    assert.match(md.headers.get("content-type") ?? "", /text\/markdown/);
    assert.match(md.text, new RegExp(`${BASE}/storage/blog-uploads/covers/hello-world\\.jpg`), "uses this server's address");

    const llms = await call("GET", "/llms.txt");
    assert.match(llms.text, /^# Heaven/);
    for (const slug of ["overview", "for-ai-agents", "redis", "storage-api"]) assert.match(llms.text, new RegExp(`/docs/${slug}\\.md`));
    const full = await call("GET", "/llms-full.txt");
    assert.ok(full.text.length > llms.text.length * 5);

    const search = await call("GET", "/docs/search.json");
    assert.ok(Array.isArray(search.body) && search.body.some((p: { slug: string }) => p.slug === "mongodb"));

    assert.equal((await call("GET", "/docs/nope")).status, 404);
    assert.equal((await call("GET", "/docs/..%2Fpackage.json.md")).status, 404);
  });

  test("the docs never contain secrets from this server", async () => {
    const full = await call("GET", "/llms-full.txt");
    for (const secret of [process.env.ADMIN_PASSWORD, process.env.SECRET_KEY, process.env.POSTGRES_PASSWORD, process.env.MONGO_ROOT_PASSWORD, process.env.REDIS_PASSWORD]) {
      if (secret) assert.ok(!full.text.includes(secret));
    }
  });
});

const ENGINE_LABEL = { mongo: "MongoDB", postgres: "PostgreSQL" } as const;

describe("App Data: choosing where an app keeps its data", () => {
  test("an unknown engine is refused", async () => {
    const r = await admin("POST", "/api/apps", { name: `x${RUN}`.replace(/[^a-z0-9_]/g, "").slice(0, 30), engine: "redis" });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /mongo.*postgres/);
  });
});

for (const engine of ["mongo", "postgres"] as const) {
  describe(`App Data API (${ENGINE_LABEL[engine]})`, () => {
    // Every test runs for both engines: an app's API must behave the same whatever stores its data.
    const name = `${engine === "mongo" ? "t" : "p"}${RUN}`.replace(/[^a-z0-9_]/g, "").slice(0, 30);
    // MongoDB is what you get when the request doesn't say (as before PostgreSQL was offered).
    const createBody = (n: string) => (engine === "mongo" ? { name: n } : { name: n, engine });
    let appId = "";
    let databaseId = "";
    const data = (path: string, method = "GET", opts: { json?: unknown; key?: string; headers?: Record<string, string> } = {}) =>
      call(method, `/data/v1/${name}${path}`, { json: opts.json, headers: { ...(opts.key ? { Authorization: `Bearer ${opts.key}` } : {}), ...opts.headers } });
    const register = async (label?: string) => {
      const r = await data("/register", "POST", { json: label ? { label } : {} });
      assert.equal(r.status, 201, r.text);
      assert.match(r.body.secret, /^hv_[A-Za-z0-9_-]{40,}$/);
      return r.body as { userId: string; secret: string };
    };

    before(async () => {
      const r = await admin("POST", "/api/apps", createBody(name));
      assert.equal(r.status, 201, r.text);
      assert.equal(r.body.engine, engine);
      appId = r.body.id;
      databaseId = r.body.databaseId;
      assert.equal(r.body.apiUrl, `${BASE}/data/v1/${name}`);
    });
    after(async () => {
      if (appId) await admin("DELETE", `/api/apps/${appId}`, { confirm: name });
    });

    test(`the app has its own ${ENGINE_LABEL[engine]} database, which can't be deleted from the Databases page`, async () => {
      const db = await admin("GET", `/api/databases/${databaseId}`);
      assert.equal(db.status, 200);
      assert.equal(db.body.name, `app_${name}`);
      assert.equal(db.body.engine, engine);
      assert.equal((await admin("GET", `/api/apps/${appId}`)).body.engine, engine);
      const del = await admin("DELETE", `/api/databases/${databaseId}`, { confirm: `app_${name}` });
      assert.equal(del.status, 409);
      assert.match(del.body.error, /Apps page/);
    });

    test("requests need a key from register", async () => {
      assert.equal((await data("/me")).status, 401);
      assert.equal((await data("/me", "GET", { key: "hv_not-a-real-key-at-all-0000000000000000000000" })).status, 401);
      assert.equal((await call("GET", "/data/v1/no_such_app_here/me")).status, 404);
    });

    test("a user stores, reads, lists and deletes their own documents", async () => {
      const { secret, userId } = await register("Test iPhone");
      const me = await data("/me", "GET", { key: secret });
      assert.equal(me.status, 200, me.text);
      assert.equal(me.body.userId, userId);
      assert.equal(me.body.label, "Test iPhone");

      const put = await data("/collections/expenses/e1", "PUT", { key: secret, json: { amount: 12.5, category: "food", tags: ["lunch"], at: "2026-12-04" } });
      assert.equal(put.status, 200, put.text);
      assert.equal(put.body.id, "e1");
      assert.deepEqual(put.body.data, { amount: 12.5, category: "food", tags: ["lunch"], at: "2026-12-04" });
      await data("/collections/expenses/e2", "PUT", { key: secret, json: { amount: 3 } });
      // Replacing a document keeps one copy.
      await data("/collections/expenses/e1", "PUT", { key: secret, json: { amount: 13 } });

      const got = await data("/collections/expenses/e1", "GET", { key: secret });
      assert.deepEqual(got.body.data, { amount: 13 });
      const list = await data("/collections/expenses?limit=1", "GET", { key: secret });
      assert.deepEqual(list.body.documents.map((d: any) => d.id), ["e1"]);
      assert.equal(list.body.next, "e1");
      const page2 = await data("/collections/expenses?limit=1&after=e1", "GET", { key: secret });
      assert.deepEqual(page2.body.documents.map((d: any) => d.id), ["e2"]);
      assert.equal(page2.body.next, null);

      assert.equal((await data("/collections/expenses/e2", "DELETE", { key: secret })).status, 200);
      assert.equal((await data("/collections/expenses/e2", "GET", { key: secret })).status, 404);
      assert.equal((await data("/collections/expenses/nope", "DELETE", { key: secret })).status, 404);
      const usage = await data("/me", "GET", { key: secret });
      assert.equal(usage.body.usage.documents, 1);
      assert.ok(usage.body.usage.bytes > 0);
    });

    test("users can't see each other's documents", async () => {
      const a = await register();
      const b = await register();
      await data("/collections/notes/shared-id", "PUT", { key: a.secret, json: { text: "A's secret" } });
      assert.equal((await data("/collections/notes/shared-id", "GET", { key: b.secret })).status, 404);
      assert.deepEqual((await data("/collections/notes", "GET", { key: b.secret })).body.documents, []);
      // B writing the same id makes B's own document; A's is untouched.
      await data("/collections/notes/shared-id", "PUT", { key: b.secret, json: { text: "B" } });
      assert.deepEqual((await data("/collections/notes/shared-id", "GET", { key: a.secret })).body.data, { text: "A's secret" });
      assert.deepEqual((await data("/changes", "GET", { key: b.secret })).body.changes.map((c: any) => c.data), [{ text: "B" }]);
    });

    test("changes since a cursor include updates and deletions, in order", async () => {
      const { secret } = await register();
      const k = { key: secret };
      await data("/collections/expenses/x1", "PUT", { ...k, json: { n: 1 } });
      await data("/collections/categories/c1", "PUT", { ...k, json: { name: "Food" } });
      const first = await data("/changes?since=0", "GET", k);
      assert.deepEqual(first.body.changes.map((c: any) => `${c.collection}/${c.id}`), ["expenses/x1", "categories/c1"]);
      assert.equal(first.body.more, false);
      const cursor = first.body.cursor;

      await data("/collections/expenses/x1", "PUT", { ...k, json: { n: 2 } });
      await data("/collections/categories/c1", "DELETE", k);
      const next = await data(`/changes?since=${cursor}`, "GET", k);
      assert.deepEqual(next.body.changes.map((c: any) => [c.id, c.deleted, c.data]), [["x1", false, { n: 2 }], ["c1", true, null]]);
      const none = await data(`/changes?since=${next.body.cursor}`, "GET", k);
      assert.deepEqual(none.body.changes, []);
      assert.equal(none.body.cursor, next.body.cursor);
      const paged = await data("/changes?since=0&limit=1", "GET", k);
      assert.equal(paged.body.changes.length, 1);
      assert.equal(paged.body.more, true);
    });

    test("bad input is refused with a clear error", async () => {
      const { secret } = await register();
      const k = { key: secret };
      assert.equal((await data("/collections/expenses/e1", "PUT", { ...k, json: [1, 2] })).status, 400);
      const op = await data("/collections/expenses/e1", "PUT", { ...k, json: { a: { $where: "1" } } });
      assert.equal(op.status, 400);
      assert.match(op.body.error, /\$/);
      assert.equal((await data("/collections/expenses/e1", "PUT", { ...k, json: { "a.b": 1 } })).status, 400);
      assert.equal((await data("/collections/9bad/e1", "PUT", { ...k, json: {} })).status, 400);
      assert.equal((await data("/collections/expenses/bad%20id", "PUT", { ...k, json: {} })).status, 400);
      // PostgreSQL can't store the character U+0000; MongoDB apps keep accepting it as before.
      const nul = await data("/collections/expenses/nul", "PUT", { ...k, json: { note: "a\u0000b" } });
      if (engine === "postgres") {
        assert.equal(nul.status, 400);
        assert.match(nul.body.error, /u0000/);
      } else {
        assert.equal(nul.status, 200, nul.text);
      }
    });

    test("ids and pages come in the same order on both engines (byte order)", async () => {
      const { secret } = await register();
      const k = { key: secret };
      for (const id of ["b", "a", "B", "_z", "Z", "a1"]) await data(`/collections/order/${id}`, "PUT", { ...k, json: { id } });
      const ids: string[] = [];
      let after = "";
      for (;;) {
        const page = await data(`/collections/order?limit=4${after ? `&after=${after}` : ""}`, "GET", k);
        ids.push(...page.body.documents.map((d: any) => d.id));
        if (!page.body.next) break;
        after = page.body.next;
      }
      assert.deepEqual(ids, ["B", "Z", "_z", "a", "a1", "b"]);
      // JSON comes back as it was sent: numbers, nesting, null, Unicode.
      const doc = { n: 1.5, big: 12345678901234, neg: -0.25, nested: { list: [1, { y: null }], ok: true }, "ünï": "✓ 你好" };
      await data("/collections/order/json", "PUT", { ...k, json: doc });
      assert.deepEqual((await data("/collections/order/json", "GET", k)).body.data, doc);
      await data("/me", "DELETE", k);
    });

    test("limits: document size, storage per user, requests per minute", async () => {
      const set = await admin("PATCH", `/api/apps/${appId}`, { limits: { maxDocBytes: 2048, maxBytesPerUser: 5000, requestsPerMinute: 1000 } });
      assert.equal(set.status, 200, set.text);
      const { secret } = await register();
      const k = { key: secret };
      const big = await data("/collections/files/f1", "PUT", { ...k, json: { blob: "x".repeat(3000) } });
      assert.equal(big.status, 413);
      for (let i = 0; i < 3; i++) {
        assert.equal((await data(`/collections/files/f${i}`, "PUT", { ...k, json: { blob: "x".repeat(1500) } })).status, 200);
      }
      const full = await data("/collections/files/f9", "PUT", { ...k, json: { blob: "x".repeat(1500) } });
      assert.equal(full.status, 413);
      assert.match(full.body.error, /Storage limit/);
      // Replacing a document counts its new size, not both.
      assert.equal((await data("/collections/files/f0", "PUT", { ...k, json: { blob: "y".repeat(1500) } })).status, 200);
      // Deleting frees the space.
      await data("/collections/files/f1", "DELETE", k);
      assert.equal((await data("/collections/files/f9", "PUT", { ...k, json: { blob: "x".repeat(1500) } })).status, 200);

      await admin("PATCH", `/api/apps/${appId}`, { limits: { requestsPerMinute: 3 } });
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) statuses.push((await data("/me", "GET", k)).status);
      assert.ok(statuses.includes(429), `no 429 in ${statuses}`);
      await admin("PATCH", `/api/apps/${appId}`, { limits: { maxDocBytes: 262144, maxBytesPerUser: 10485760, requestsPerMinute: 1000 } });
    });

    test("the owner can close registration, block a user and delete one", async () => {
      const { secret, userId } = await register("To block");
      await admin("PATCH", `/api/apps/${appId}`, { registrationOpen: false });
      const closed = await data("/register", "POST", { json: {} });
      assert.equal(closed.status, 403);
      assert.equal((await data("/me", "GET", { key: secret })).status, 200); // existing users keep working
      await admin("PATCH", `/api/apps/${appId}`, { registrationOpen: true });

      assert.equal((await admin("PATCH", `/api/apps/${appId}/users/${userId}`, { blocked: true })).status, 200);
      assert.equal((await data("/me", "GET", { key: secret })).status, 403);
      await admin("PATCH", `/api/apps/${appId}/users/${userId}`, { blocked: false });
      assert.equal((await data("/me", "GET", { key: secret })).status, 200);

      const users = await admin("GET", `/api/apps/${appId}/users`);
      assert.ok(users.body.users.some((u: any) => u.id === userId && u.label === "To block"));
      assert.equal((await admin("DELETE", `/api/apps/${appId}/users/${userId}`)).status, 200);
      assert.equal((await data("/me", "GET", { key: secret })).status, 401);
    });

    test("pausing the app: every request gets 503 \"paused\", nothing is lost, resume brings it back", async () => {
      const { secret } = await register("Pause test");
      await data("/collections/notes/n1", "PUT", { key: secret, json: { text: "kept" } });
      // Its database is paused through the app, not on the Databases page.
      const viaDb = await admin("POST", `/api/databases/${databaseId}/pause`);
      assert.equal(viaDb.status, 409);
      assert.match(viaDb.body.error, /Apps page/);

      const p = await admin("POST", `/api/apps/${appId}/pause`);
      assert.equal(p.status, 200, p.text);
      assert.equal(p.body.paused, true);
      for (const r of [await data("/me", "GET", { key: secret }), await data("/register", "POST", { json: {} }), await data("/collections/notes/n1", "GET", { key: secret })]) {
        assert.equal(r.status, 503, r.text);
        assert.equal(r.body.paused, true);
        assert.match(r.body.error, /paused/);
      }
      assert.equal((await admin("GET", `/api/apps/${appId}`)).body.paused, true);

      const r = await admin("POST", `/api/apps/${appId}/resume`);
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.paused, false);
      const doc = await data("/collections/notes/n1", "GET", { key: secret });
      assert.equal(doc.status, 200, doc.text);
      assert.equal(doc.body.data.text, "kept");
      await data("/me", "DELETE", { key: secret });
    });

    test("a user can delete themselves and all their data", async () => {
      const { secret } = await register();
      await data("/collections/expenses/e1", "PUT", { key: secret, json: { amount: 1 } });
      assert.equal((await data("/me", "DELETE", { key: secret })).status, 200);
      assert.equal((await data("/me", "GET", { key: secret })).status, 401);
    });

    test("websites can call it: CORS without cookies", async () => {
      const pre = await call("OPTIONS", `/data/v1/${name}/collections/expenses/e1`, {
        headers: { Origin: "https://example.com", "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "authorization,content-type" },
      });
      assert.equal(pre.status, 204);
      assert.equal(pre.headers.get("access-control-allow-origin"), "*");
      assert.match(pre.headers.get("access-control-allow-headers") ?? "", /Authorization/);
      const reg = await data("/register", "POST", { json: {}, headers: { Origin: "https://example.com" } });
      assert.equal(reg.headers.get("access-control-allow-origin"), "*");
      assert.equal(reg.headers.get("set-cookie"), null);
    });

    test("the dashboard lists the app with its usage", async () => {
      const list = await admin("GET", "/api/apps");
      const mine = list.body.find((a: any) => a.id === appId);
      assert.ok(mine.stats.users >= 1);
      assert.ok(mine.stats.documents >= 1);
      const one = await admin("GET", `/api/apps/${appId}`);
      assert.equal(one.body.name, name);
      assert.ok(one.body.defaults && one.body.ceilings);
      const bad = await admin("PATCH", `/api/apps/${appId}`, { limits: { maxDocBytes: 50 * 1024 * 1024 } });
      assert.equal(bad.status, 400);
    });

    test("the explorer shows the app's own collections (App view) next to how they are stored", async () => {
      // Its own app, so the registrations here don't count towards the main app's 10 an hour.
      const tmp = `${name.slice(0, 26)}_exp`;
      const created = await admin("POST", "/api/apps", createBody(tmp));
      assert.equal(created.status, 201, created.text);
      try {
        const reg = await call("POST", `/data/v1/${tmp}/register`, { json: { label: "Explorer test" } });
        const auth = { Authorization: `Bearer ${reg.body.secret}` };
        const put = (path: string, json: unknown) => call("PUT", `/data/v1/${tmp}/collections/${path}`, { json, headers: auth });
        assert.equal((await put("notes/n1", { title: "Hello", pinned: true })).status, 200);
        assert.equal((await put("notes/n2", { title: "World", _owner: "not me" })).status, 200);
        assert.equal((await put("jobs/j1", { status: "done" })).status, 200);
        assert.equal((await put("jobs/gone", { status: "x" })).status, 200);
        assert.equal((await call("DELETE", `/data/v1/${tmp}/collections/jobs/gone`, { headers: auth })).status, 200);

        const schema = await admin("GET", `/api/databases/${created.body.databaseId}/schema`);
        assert.equal(schema.status, 200, schema.text);
        // Raw view: how App Data stores them.
        assert.deepEqual(schema.body.tables.map((t: any) => t.name).sort(), ["documents", "sequences"]);
        // App view: the app's own names, without deleted documents.
        const app = schema.body.app;
        assert.equal(app.name, tmp);
        assert.deepEqual(app.tables.map((t: any) => [t.name, t.rows, t.users]), [["jobs", 1, 1], ["notes", 2, 1]]);
        const notes = app.tables.find((t: any) => t.name === "notes");
        assert.deepEqual(notes.columns.map((c: any) => c.name), ["_id", "_owner", "title", "pinned"]);
        assert.equal(notes.columns.find((c: any) => c.name === "pinned").presence, 50);
        assert.deepEqual(app.users.map((u: any) => [u.id, u.label, u.documents]), [[reg.body.userId, "Explorer test", 3]]);

        // The App view's preview query, as the dashboard sends it.
        if (engine === "mongo") {
          const q = await admin("POST", `/api/databases/${created.body.databaseId}/query`, {
            query: `db.documents.aggregate([
    { $match: { collection: "notes", deleted: false, owner: ${JSON.stringify(reg.body.userId)} } },
    { $sort: { updatedAt: -1 } },
    { $replaceWith: { $mergeObjects: [{ _id: "$key", _owner: "$owner" }, "$data", { _id: "$key", _owner: "$owner" }] } }
  ]).limit(50)`,
          });
          assert.equal(q.status, 200, q.text);
          assert.deepEqual(q.body.results[0].documents, [
            { _id: "n2", _owner: reg.body.userId, title: "World" },
            { _id: "n1", _owner: reg.body.userId, title: "Hello", pinned: true },
          ]);
        } else {
          const q = await admin("POST", `/api/databases/${created.body.databaseId}/query`, {
            query: `SELECT key AS _id,
         owner AS _owner,
         data -> 'title' AS title,
         data -> 'pinned' AS pinned
  FROM documents
  WHERE collection = 'notes' AND NOT deleted AND owner = '${reg.body.userId}'
  ORDER BY updated_at DESC
  LIMIT 50;`,
          });
          assert.equal(q.status, 200, q.text);
          assert.deepEqual(q.body.results[0].fields, ["_id", "_owner", "title", "pinned"]);
          assert.deepEqual(q.body.results[0].rows, [["n2", reg.body.userId, "World", null], ["n1", reg.body.userId, "Hello", true]]);
        }

      } finally {
        await admin("DELETE", `/api/apps/${created.body.id}`, { confirm: tmp });
      }
    });

    test("deleting the app removes its database and users", async () => {
      const tmp = `${name.slice(0, 26)}_del`;
      const created = await admin("POST", "/api/apps", createBody(tmp));
      assert.equal(created.status, 201, created.text);
      const reg = await call("POST", `/data/v1/${tmp}/register`, { json: {} });
      assert.equal(reg.status, 201);
      assert.equal((await admin("DELETE", `/api/apps/${created.body.id}`, { confirm: "wrong" })).status, 400);
      assert.equal((await admin("DELETE", `/api/apps/${created.body.id}`, { confirm: tmp })).status, 200);
      assert.equal((await admin("GET", `/api/databases/${created.body.databaseId}`)).status, 404);
      assert.equal((await call("GET", `/data/v1/${tmp}/me`, { headers: { Authorization: `Bearer ${reg.body.secret}` } })).status, 404);
    });
  });
}

// What docs/monitoring-api.md describes, step by step: a read-only account reading Heaven's status.
describe("Monitoring API with a read-only account", () => {
  const email = `monitor-${RUN}@example.com`;
  const password = "monitor-own-password-123";
  const dbName = `ci_mon_${RUN}`;
  let roleId = "", userId = "", dbId = "", secret = "";
  const as = (cookie: string) => <T = any>(method: string, path: string, json?: unknown) =>
    call<T>(method, path, { json, headers: { Cookie: cookie } });
  const cookieOf = (r: { headers: Headers }) => (r.headers.get("set-cookie") ?? "").split(";")[0];

  before(async () => {
    dbId = (await admin("POST", "/api/databases", { name: dbName, engine: "postgres" })).body.id;
    await admin("POST", `/api/databases/${dbId}/check`);
    const role = await admin("POST", "/api/roles", {
      name: `CI monitor ${RUN}`, permissions: ["databases.view", "server.view", "activity.view", "buckets.view", "apps.view"], scopeAll: true,
    });
    assert.equal(role.status, 201, role.text);
    roleId = role.body.id;
    const created = await admin("POST", "/api/users", { email, name: "CI Monitor", roleId });
    assert.equal(created.status, 201, created.text);
    userId = created.body.user.id;

    // "Log in once in the dashboard": choose a password, then set up two-factor login.
    const first = await call("POST", "/api/login", { json: { email, password: created.body.temporaryPassword } });
    const c = as(cookieOf(first));
    assert.equal((await c("GET", "/api/databases")).body.gate, "change_password");
    assert.equal((await c("POST", "/api/me/password", { current: created.body.temporaryPassword, next: password })).status, 200);
    const setup = await c("POST", "/api/me/2fa/setup");
    secret = setup.body.secret;
    assert.equal((await c("POST", "/api/me/2fa/enable", { code: totpAt(secret, currentStep()) })).status, 200);
    await c("POST", "/api/logout");
  });
  after(async () => {
    if (userId) await admin("DELETE", `/api/users/${userId}`);
    if (roleId) await admin("DELETE", `/api/roles/${roleId}`);
    if (dbId) await admin("DELETE", `/api/databases/${dbId}`, { confirm: dbName });
  });

  test("logs in with password and two-factor code, reads the status, can't change anything, logs out", async () => {
    const step1 = await call("POST", "/api/login", { json: { email, password } });
    assert.equal(step1.status, 200, step1.text);
    assert.equal(step1.body.twoFactor, true);
    assert.equal(cookieOf(step1), "");
    // The next 30-second code: the one used to enable 2FA can't be used twice.
    const step2 = await call("POST", "/api/login/2fa", { json: { ticket: step1.body.ticket, code: totpAt(secret, currentStep() + 1) } });
    assert.equal(step2.status, 200, step2.text);
    assert.deepEqual(step2.body, { ok: true });
    const m = as(cookieOf(step2));

    const session = await m("GET", "/api/session");
    assert.equal(session.body.loggedIn, true);
    assert.equal(session.body.gate, null);
    assert.deepEqual([...session.body.user.permissions].sort(), ["activity.view", "apps.view", "buckets.view", "databases.view", "server.view"]);

    const dbs = await m("GET", "/api/databases");
    assert.equal(dbs.status, 200);
    const mine = dbs.body.find((d: any) => d.id === dbId);
    assert.equal(mine.name, dbName);
    assert.equal(mine.latency.databaseId, dbId);
    assert.equal(mine.latency.lastOk, true);
    for (const k of ["lastLatencyMs", "lastCheckedAt", "avgMs", "p95Ms", "uptimePct", "checks"]) assert.ok(k in mine.latency, k);

    const one = await m("GET", `/api/databases/${dbId}`);
    assert.equal(one.body.connection.passwordHidden, true);
    assert.ok(Array.isArray(one.body.recentFailures));
    const lat = await m("GET", `/api/databases/${dbId}/latency?hours=1`);
    assert.equal(lat.body.hours, 1);
    assert.ok(lat.body.points.length >= 1);
    for (const k of ["t", "avgMs", "maxMs", "failures", "total"]) assert.ok(k in lat.body.points[0], k);

    const sys = await m("GET", "/api/system");
    assert.equal(sys.status, 200, sys.text);
    assert.ok(sys.body.memory.totalBytes > 0);
    for (const k of ["measuredAt", "disk", "load", "cpus", "uptimeSeconds", "redis", "databases", "buckets", "lastBackup"]) assert.ok(k in sys.body, k);
    assert.equal((await m("GET", "/api/system/containers")).status, 200);

    const act = await m("GET", "/api/activity?limit=5&filter=problems");
    assert.ok(Array.isArray(act.body.items));
    assert.equal(typeof act.body.more, "boolean");
    assert.ok(act.body.items.every((i: any) => i.level === "warn" || i.level === "error"));
    assert.equal((await m("GET", "/api/buckets")).status, 200);
    assert.equal((await m("GET", "/api/apps")).status, 200);

    // Read-only: nothing can be changed, queried or revealed.
    assert.equal((await m("POST", "/api/databases", { name: `ci_no_${RUN}`, engine: "postgres" })).status, 403);
    assert.equal((await m("POST", `/api/databases/${dbId}/query`, { query: "SELECT 1" })).status, 403);
    assert.equal((await m("DELETE", `/api/databases/${dbId}`, { confirm: dbName })).status, 403);
    assert.equal((await m("GET", "/api/team")).status, 403);
    assert.equal((await m("POST", "/api/activity", { kind: "x.y", message: "no" })).status, 403);

    assert.deepEqual((await m("POST", "/api/logout")).body, { ok: true });
    assert.deepEqual((await m("GET", "/api/session")).body, { loggedIn: false });
    assert.equal((await m("GET", "/api/databases")).status, 401);
  });
});

describe("Link with phone: viewing an app's encrypted data", () => {
  const appName = `ci_link_${RUN}`;
  const email = `viewer-${RUN}@example.com`;
  const password = "viewer-own-password-123";
  const aadPrefix = "ci-notes-v1:";
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  let appId = "", roleId = "", userId = "", phoneKey = "", otherPhoneKey = "", cookie = "";
  const as = (c: string) => <T = any>(method: string, path: string, json?: unknown) => call<T>(method, path, { json, headers: { Cookie: c } });
  const cookieOf = (r: { headers: Headers }) => (r.headers.get("set-cookie") ?? "").split(";")[0];
  const phone = (key: string) => <T = any>(method: string, path: string, json?: unknown) =>
    call<T>(method, `/data/v1/${appName}${path}`, { json, headers: { Authorization: `Bearer ${key}` } });

  before(async () => {
    const created = await admin("POST", "/api/apps", { name: appName });
    assert.equal(created.status, 201, created.text);
    appId = created.body.id;
    // The phone app: registers, then saves records it encrypted itself.
    phoneKey = (await call("POST", `/data/v1/${appName}/register`, { json: { label: "CI phone" } })).body.secret;
    otherPhoneKey = (await call("POST", `/data/v1/${appName}/register`, { json: { label: "Someone else" } })).body.secret;
    for (const [id, value] of [["n1", { k: "note", f: { text: "first" } }], ["n2", { k: "note", f: { text: "second" } }], ["t1", { k: "todo", f: { done: false } }]] as const) {
      const put = await phone(phoneKey)("PUT", `/collections/records/${id}`, await encryptRecord(rawKey, aadPrefix, id, { ...value, id }));
      assert.equal(put.status, 200, put.text);
    }
    await phone(phoneKey)("DELETE", "/collections/records/t1");
    await phone(otherPhoneKey)("PUT", "/collections/records/x1", await encryptRecord(rawKey, aadPrefix, "x1", { k: "note", f: { text: "not yours" } }));

    // An account that may only view and unlock this one app.
    const role = await admin("POST", "/api/roles", { name: `CI viewer ${RUN}`, permissions: ["apps.unlock"], scopeAll: false, databases: [created.body.databaseId] });
    assert.equal(role.status, 201, role.text);
    assert.deepEqual([...role.body.permissions].sort(), ["apps.unlock", "apps.view"]); // unlocking needs seeing the app
    roleId = role.body.id;
    const user = await admin("POST", "/api/users", { email, name: "CI Viewer", roleId });
    userId = user.body.user.id;
    const first = await call("POST", "/api/login", { json: { email, password: user.body.temporaryPassword } });
    assert.equal((await as(cookieOf(first))("POST", "/api/me/password", { current: user.body.temporaryPassword, next: password })).status, 200);
    cookie = cookieOf(await call("POST", "/api/login", { json: { email, password } }));
  });
  after(async () => {
    if (userId) await admin("DELETE", `/api/users/${userId}`);
    if (roleId) await admin("DELETE", `/api/roles/${roleId}`);
    if (appId) await admin("DELETE", `/api/apps/${appId}`, { confirm: appName });
  });

  test("the browser asks, the phone approves, the browser decrypts; then the phone revokes it", async () => {
    const v = as(cookie);
    const browser = await newBrowserKey();
    const asked = await v("POST", `/api/apps/${appId}/links`, { publicKey: toBase64Url(browser.publicRaw) });
    assert.equal(asked.status, 201, asked.text);
    const { linkId } = asked.body;
    assert.match(linkId, /^[0-9A-HJKMNP-TV-Z]{10}$/);
    assert.equal(asked.body.display, `${linkId.slice(0, 5)}-${linkId.slice(5)}`);
    assert.match(asked.body.qr, /^<svg/);
    assert.equal(asked.body.checkCode, await checkCode(browser.publicRaw));
    const qr = parseLinkUri(asked.body.uri);
    assert.deepEqual([qr.app, qr.link, qr.scope, qr.key], [appName, linkId, "read", toBase64Url(browser.publicRaw)]);
    assert.equal((await v("GET", `/api/apps/${appId}/links/${linkId}`)).body.status, "waiting");
    assert.equal((await v("GET", `/api/apps/${appId}/links/${linkId}/documents`)).status, 403); // not approved yet

    // The phone looks the request up (by the QR code, or typed by hand) and sees who asks.
    const seen = await phone(phoneKey)("GET", `/links/${linkId.slice(0, 5).toLowerCase()}-${linkId.slice(5)}`);
    assert.equal(seen.status, 200, seen.text);
    assert.equal(seen.body.publicKey, qr.key);
    assert.equal(seen.body.checkCode, asked.body.checkCode);
    assert.equal(seen.body.requestedBy.email, email);
    assert.equal((await phone(phoneKey)("GET", "/links/ZZZZZZZZZZ")).status, 404);

    const sealed = await sealForBrowser({ browserPublicKey: qr.key, linkId, app: appName, scope: "read", rawKey, aadPrefix });
    assert.equal((await phone(phoneKey)("POST", `/links/${linkId}/approve`, { ...sealed, scope: "write" })).status, 400); // read-only
    assert.equal((await phone(phoneKey)("POST", `/links/${linkId}/approve`, { ...sealed, expiresIn: 7200 })).status, 400); // at most an hour
    const ok = await phone(phoneKey)("POST", `/links/${linkId}/approve`, { ...sealed, expiresIn: 600 });
    assert.equal(ok.status, 200, ok.text);
    assert.equal((await phone(phoneKey)("POST", `/links/${linkId}/approve`, sealed)).status, 409); // used once
    assert.equal((await phone(otherPhoneKey)("POST", `/links/${linkId}/deny`)).status, 409);

    // The browser gets the sealed key, opens it, and reads only the approving user's records.
    const status = await v("GET", `/api/apps/${appId}/links/${linkId}`);
    assert.equal(status.body.status, "approved");
    assert.equal(status.body.grant.appUser.label, "CI phone");
    const opened = await openSealedKey({ privateKey: browser.privateKey, linkId, app: appName, scope: "read", ...status.body.grant });
    const docs = await v("GET", `/api/apps/${appId}/links/${linkId}/documents`);
    assert.equal(docs.status, 200, docs.text);
    const live = docs.body.changes.filter((d: any) => !d.deleted);
    assert.deepEqual(live.map((d: any) => d.id).sort(), ["n1", "n2"]);
    assert.deepEqual(await openRecord(opened.dataKey, opened.aadPrefix, "n2", live.find((d: any) => d.id === "n2").data), { k: "note", f: { text: "second" }, id: "n2" });

    // Only the browser session that asked can use the link.
    const sameAccountElsewhere = cookieOf(await call("POST", "/api/login", { json: { email, password } }));
    assert.equal((await as(sameAccountElsewhere)("GET", `/api/apps/${appId}/links/${linkId}/documents`)).status, 404);
    assert.equal((await admin("GET", `/api/apps/${appId}/links/${linkId}`)).status, 400); // the server key can't link a phone

    // The phone lists and revokes it; reading stops at once.
    const listed = await phone(phoneKey)("GET", "/links");
    assert.deepEqual(listed.body.links.map((l: any) => l.linkId), [linkId]);
    assert.ok(listed.body.links[0].lastReadAt);
    assert.equal((await phone(otherPhoneKey)("GET", "/links")).body.links.length, 0);
    assert.equal((await phone(otherPhoneKey)("DELETE", `/links/${linkId}`)).status, 404); // not theirs
    assert.equal((await phone(phoneKey)("DELETE", `/links/${linkId}`)).status, 200);
    assert.equal((await v("GET", `/api/apps/${appId}/links/${linkId}/documents`)).status, 403);
    const after = await v("GET", `/api/apps/${appId}/links/${linkId}`);
    assert.equal(after.body.status, "revoked");
    assert.equal(after.body.grant.sealedKey, undefined); // forgotten

    // The Activity history has the whole story, and never a key.
    const items: any[] = (await admin("GET", "/api/activity?limit=50")).body.items.filter((i: any) => i.target === appName);
    for (const kind of ["app.link_requested", "app.link_approved", "app.link_revoked"]) assert.ok(items.some((i) => i.kind === kind), kind);
    const all = JSON.stringify(items);
    assert.ok(!all.includes(sealed.sealedKey) && !all.includes(sealed.ephemeralPublicKey) && !all.includes(qr.key));
  });

  test("declined requests, logging out, and who may ask", async () => {
    const v = as(cookie);
    const browser = await newBrowserKey();
    const publicKey = toBase64Url(browser.publicRaw);
    const first = (await v("POST", `/api/apps/${appId}/links`, { publicKey })).body.linkId;
    assert.equal((await phone(phoneKey)("POST", `/links/${first}/deny`)).status, 200);
    assert.equal((await v("GET", `/api/apps/${appId}/links/${first}`)).body.status, "denied");
    assert.equal((await v("POST", `/api/apps/${appId}/links`, { publicKey: "AAAA" })).status, 400);

    // The JavaScript example from the docs approves, and the browser can open what it sealed.
    const linkId = (await v("POST", `/api/apps/${appId}/links`, { publicKey })).body.linkId;
    const md = readFileSync(new URL("../../docs/encrypted-data.md", import.meta.url), "utf8");
    const example = md.match(/```js tab="JavaScript"\n([\s\S]*?)```/)![1];
    const { approveLink } = await import(`data:text/javascript,${encodeURIComponent(`${example}\nexport { approveLink };`)}`);
    const approved = await approveLink({ heaven: BASE, app: appName, appKey: phoneKey, linkId, browserPublicKey: publicKey, dataKey: rawKey, aadPrefix, minutes: 5 });
    assert.equal(approved.scope, "read");
    const grant = (await v("GET", `/api/apps/${appId}/links/${linkId}`)).body.grant;
    assert.ok(Math.abs(new Date(grant.expiresAt).getTime() - Date.now() - 5 * 60_000) < 10_000);
    const opened = await openSealedKey({ privateKey: browser.privateKey, linkId, app: appName, scope: "read", ...grant });
    const n1 = (await v("GET", `/api/apps/${appId}/links/${linkId}/documents`)).body.changes.find((d: any) => d.id === "n1");
    assert.deepEqual(await openRecord(opened.dataKey, opened.aadPrefix, "n1", n1.data), { k: "note", f: { text: "first" }, id: "n1" });

    // Logging out ends an approved link.
    assert.equal((await v("POST", "/api/logout")).status, 200);
    cookie = cookieOf(await call("POST", "/api/login", { json: { email, password } }));
    const gone = await phone(phoneKey)("GET", `/links/${linkId}`);
    assert.equal(gone.body.status, "ended");
    assert.equal((await phone(phoneKey)("GET", "/links")).body.links.length, 0);

    // An account without "Unlock encrypted data" can't ask.
    const role = await admin("POST", "/api/roles", { name: `CI app viewer ${RUN}`, permissions: ["apps.view"], scopeAll: true });
    const other = await admin("POST", "/api/users", { email: `appview-${RUN}@example.com`, name: "CI App Viewer", roleId: role.body.id });
    const temp = other.body.temporaryPassword;
    const c = as(cookieOf(await call("POST", "/api/login", { json: { email: `appview-${RUN}@example.com`, password: temp } })));
    await c("POST", "/api/me/password", { current: temp, next: "appview-own-password-123" });
    assert.equal((await c("POST", `/api/apps/${appId}/links`, { publicKey })).status, 403);
    await admin("DELETE", `/api/users/${other.body.user.id}`);
    await admin("DELETE", `/api/roles/${role.body.id}`);
  });
});
