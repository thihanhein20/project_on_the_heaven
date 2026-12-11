import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { setTrustedProxies, trustProxy } from "../../src/client-ip.js";
import { registerRateLimits, SlidingWindow } from "../../src/rate-limit.js";

const limits = { perIp: 8, anonymousPerIp: 3, perSession: 4, perKey: 4 };

async function server() {
  const app = Fastify({ trustProxy });
  registerRateLimits(app, limits);
  app.get("/healthz", async () => ({ ok: true }));
  app.get("/api/x", async (req) => ({ ip: req.ip, host: req.host, protocol: req.protocol }));
  app.get("/data/v1/app/x", async () => ({ ok: true }));
  await app.ready();
  return app;
}

const get = (app: Awaited<ReturnType<typeof server>>, ip: string, headers: Record<string, string> = {}, url = "/api/x") =>
  app.inject({ method: "GET", url, remoteAddress: ip, headers });

test("the sliding window counts the last 60 seconds", () => {
  const w = new SlidingWindow(60_000, 0);
  for (let i = 0; i < 10; i++) w.add("a", 1_000);
  assert.equal(w.estimate("a", 1_000), 11); // ten, plus the one being asked about
  // Half-way through the next minute, half of last minute's requests still count.
  assert.equal(w.estimate("a", 90_000), 6);
  assert.equal(w.estimate("a", 125_000), 1); // two minutes later: forgotten
  assert.equal(w.estimate("b", 125_000), 1);
});

test("Retry-After says when a request would be allowed again", () => {
  const w = new SlidingWindow(60_000, 0);
  for (let i = 0; i < 10; i++) w.add("a", 0);
  // Last minute's 10 count less and less; with at most 5, the next one fits a little after 30 seconds.
  const wait = w.retryAfter("a", 5, 60_000);
  assert.equal(wait, 31);
  const at = 60_000 + wait * 1000;
  assert.ok(w.estimate("a", at) <= 5, "allowed once the wait is over");
  assert.ok(w.estimate("a", at - 2000) > 5, "and not much earlier");
});

test("without a login or key: a low limit per address, separate for each address", async () => {
  const app = await server();
  for (let i = 0; i < 3; i++) assert.equal((await get(app, "198.51.100.1")).statusCode, 200);
  const refused = await get(app, "198.51.100.1");
  assert.equal(refused.statusCode, 429);
  assert.match(refused.json().error, /without logging in .* at most 3 a minute\. Try again in \d+ seconds/);
  assert.ok(Number(refused.headers["retry-after"]) >= 1);
  assert.equal((await get(app, "198.51.100.2")).statusCode, 200);
  // The health check is never limited.
  assert.equal((await get(app, "198.51.100.1", {}, "/healthz")).statusCode, 200);
});

test("each browser session and each key has its own limit, and all of them count against the address", async () => {
  const app = await server();
  const ip = "198.51.100.3";
  for (let i = 0; i < 4; i++) assert.equal((await get(app, ip, { cookie: "heaven_session=one" })).statusCode, 200);
  const refused = await get(app, ip, { cookie: "x=1; heaven_session=one" });
  assert.equal(refused.statusCode, 429);
  assert.match(refused.json().error, /from this browser/);
  // Another browser at the same address still works, until the address's own limit (8) is used up.
  for (let i = 0; i < 4; i++) assert.equal((await get(app, ip, { cookie: "heaven_session=two" })).statusCode, 200);
  const full = await get(app, ip, { cookie: "heaven_session=three" });
  assert.equal(full.statusCode, 429);
  assert.match(full.json().error, /from this address: at most 8/);
});

test("made-up keys don't get around the address's limit", async () => {
  const app = await server();
  const ip = "198.51.100.4";
  for (let i = 0; i < 8; i++) assert.equal((await get(app, ip, { authorization: `Bearer guess-${i}` })).statusCode, 200);
  assert.equal((await get(app, ip, { authorization: "Bearer guess-9" })).statusCode, 429);
  // One key used from many addresses is limited as a key.
  const key = { authorization: "Bearer real-key" };
  for (let i = 0; i < 4; i++) assert.equal((await get(app, `203.0.113.${i + 1}`, key)).statusCode, 200);
  const refused = await get(app, "203.0.113.50", key);
  assert.equal(refused.statusCode, 429);
  assert.match(refused.json().error, /with this key/);
});

test("App Data keys only count against the address (each app sets its own per-user limit)", async () => {
  const app = await server();
  for (let i = 0; i < 8; i++) {
    assert.equal((await get(app, "198.51.100.5", { authorization: "Bearer app-user" }, "/data/v1/app/x")).statusCode, 200);
  }
  assert.equal((await get(app, "198.51.100.5", { authorization: "Bearer app-user" }, "/data/v1/app/x")).statusCode, 429);
});

test("only the trusted proxy (Caddy) may say who the client is", async () => {
  setTrustedProxies(["172.18.0.9"]);
  const app = await server();
  const fwd = { "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "https", "x-forwarded-host": "evil.example", host: "heaven.example.com" };
  // Caddy: the client's address, scheme and host come from its headers.
  const viaCaddy = (await get(app, "172.18.0.9", { ...fwd, "x-forwarded-host": "heaven.example.com" })).json();
  assert.deepEqual(viaCaddy, { ip: "203.0.113.7", host: "heaven.example.com", protocol: "https" });
  assert.equal((await get(app, "::ffff:172.18.0.9", fwd)).json().ip, "203.0.113.7");
  // Only the last address counts: whatever the client put before it is ignored.
  assert.equal((await get(app, "172.18.0.9", { "x-forwarded-for": "10.0.0.1, 203.0.113.8" })).json().ip, "203.0.113.8");
  // Anyone else (an app on heaven_net, a script on the server): its own address; the headers are ignored.
  const direct = (await get(app, "172.18.0.20", fwd)).json();
  assert.deepEqual(direct, { ip: "172.18.0.20", host: "heaven.example.com", protocol: "http" });
  setTrustedProxies([]);
});
