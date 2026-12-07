import { createClient } from "redis";
import { externalHost } from "../certificate.js";
import { config } from "../config.js";
import type { DatabaseRecord } from "../meta.js";
import type { Engine } from "./types.js";

type Client = ReturnType<typeof createClient>;

/**
 * Redis has no separate databases with their own users like Postgres/Mongo.
 * Isolation comes from ACL users: each "database" is a user that may only touch keys and
 * pub/sub channels starting with "<name>:", and cannot run commands that act on the whole
 * server or reveal other apps' key names. Verified rule by rule against Redis 8.
 */
export function keyPrefix(name: string): string {
  return `${name}:`;
}

export function aclRules(name: string, password: string): string[] {
  const p = keyPrefix(name);
  return [
    "reset", "on", `>${password}`,
    `~${p}*`, `&${p}*`,
    "+@all",
    "-@admin", "-@dangerous", // FLUSHALL, KEYS, CONFIG, INFO, SORT BY/GET, CLIENT LIST, MONITOR, ...
    "-@search", // search indexes are server-wide
    "-select", "-swapdb", "-move", "-copy", "-migrate", // stay in database 0
    "-scan", "-randomkey", "-dbsize", "-keys", // would reveal other apps' key names / counts
    "-function", // function libraries are server-wide
    "-ts.queryindex", // lists time-series key names across apps
    "-pubsub|channels", "-pubsub|shardchannels", "-pubsub|numpat",
  ];
}

const silence = (c: Client) => c.on("error", () => {});
const tlsOptions = config.redis.tls ? ({ tls: true, rejectUnauthorized: false } as const) : {};

let adminClient: Client | null = null;
async function admin(): Promise<Client> {
  if (adminClient?.isReady) return adminClient;
  if (!adminClient) {
    adminClient = silence(createClient({
      socket: { host: config.redis.host, port: config.redis.port, connectTimeout: 10_000, ...tlsOptions },
      username: config.redis.user,
      password: config.redis.password,
    }));
  }
  if (!adminClient.isOpen) await adminClient.connect();
  return adminClient;
}

/** Admin connection for the explorer (key listing). */
export const redisAdmin = admin;

/** Has Redis load its certificate files again (a renewed certificate); setting the same paths reloads them. */
export async function reloadRedisTls(): Promise<void> {
  const c = await admin();
  await c.sendCommand(["CONFIG", "SET", "tls-cert-file", "/certs/redis/server.crt", "tls-key-file", "/certs/redis/server.key",
    "tls-ca-cert-file", "/certs/redis/ca.crt"]);
}

/** A short-lived connection as the app's own user (console, previews). */
export async function userClient(db: DatabaseRecord, password: string, timeoutMs = 10_000): Promise<Client> {
  const c = silence(createClient({
    socket: { host: config.redis.host, port: config.redis.port, connectTimeout: timeoutMs, reconnectStrategy: false, ...tlsOptions },
    username: db.username,
    password,
  }));
  await c.connect();
  return c;
}

const probes = new Map<string, Client>();
const SIZE_KEY_LIMIT = 50_000;

/** Memory used by all of Redis, and the REDIS_MAXMEMORY limit (0 = none). */
export async function redisMemory(): Promise<{ usedBytes: number; maxBytes: number }> {
  const info = String(await (await admin()).sendCommand(["INFO", "memory"]));
  const field = (k: string) => Number(new RegExp(`^${k}:(\\d+)`, "m").exec(info)?.[1] ?? 0);
  return { usedBytes: field("used_memory"), maxBytes: field("maxmemory") };
}

export const redisEngine: Engine = {
  async create(name, username, password) {
    const a = await admin();
    await a.sendCommand(["ACL", "SETUSER", username, ...aclRules(name, password)]);
    await a.sendCommand(["ACL", "SAVE"]);
  },

  async drop(name, username) {
    const a = await admin();
    // Delete the app's keys in batches, then its user, and disconnect anyone still logged in as it.
    let cursor = "0";
    do {
      const [next, keys] = (await a.sendCommand(["SCAN", cursor, "MATCH", `${keyPrefix(name)}*`, "COUNT", "1000"])) as [string, string[]];
      if (keys.length) await a.sendCommand(["UNLINK", ...keys]);
      cursor = next;
    } while (cursor !== "0");
    await a.sendCommand(["ACL", "DELUSER", username]);
    await a.sendCommand(["ACL", "SAVE"]);
    await a.sendCommand(["CLIENT", "KILL", "USER", username]).catch(() => {});
  },

  async setPassword(_name, username, password) {
    const a = await admin();
    await a.sendCommand(["ACL", "SETUSER", username, "resetpass", `>${password}`]);
    await a.sendCommand(["ACL", "SAVE"]);
    await a.sendCommand(["CLIENT", "KILL", "USER", username]).catch(() => {});
  },

  async pause(_name, username) {
    const a = await admin();
    await a.sendCommand(["ACL", "SETUSER", username, "off"]);
    await a.sendCommand(["ACL", "SAVE"]); // users.acl keeps it off across restarts
    await a.sendCommand(["CLIENT", "KILL", "USER", username]).catch(() => {});
  },

  async resume(_name, username) {
    const a = await admin();
    await a.sendCommand(["ACL", "SETUSER", username, "on"]);
    await a.sendCommand(["ACL", "SAVE"]);
  },

  async size(name) {
    // Redis has no per-app size, so add up the memory of the app's keys (up to SIZE_KEY_LIMIT of them).
    const a = await admin();
    let cursor = "0", keys = 0, bytes = 0;
    do {
      const [next, batch] = (await a.sendCommand(["SCAN", cursor, "MATCH", `${keyPrefix(name)}*`, "COUNT", "1000"])) as [string, string[]];
      const sizes = await Promise.all(batch.map((k) => a.sendCommand(["MEMORY", "USAGE", k]) as Promise<number | null>));
      bytes += sizes.reduce<number>((n, v) => n + Number(v ?? 0), 0);
      keys += batch.length;
      cursor = next;
    } while (cursor !== "0" && keys < SIZE_KEY_LIMIT);
    return { bytes, items: keys, approximate: cursor !== "0" };
  },

  async ping(db, password, timeoutMs) {
    let c = probes.get(db.id);
    if (!c?.isReady) {
      if (c) await c.destroy();
      c = await userClient(db, password, timeoutMs);
      probes.set(db.id, c);
    }
    const start = performance.now();
    await c.ping();
    return performance.now() - start;
  },

  async forget(dbId) {
    const c = probes.get(dbId);
    probes.delete(dbId);
    if (c) await Promise.resolve(c.destroy()).catch(() => {});
  },

  connectionInfo(db, password) {
    const auth = `${encodeURIComponent(db.username)}:${encodeURIComponent(password)}`;
    return {
      external: `rediss://${auth}@${externalHost()}:${config.publicRedisPort}`,
      internal: `redis://${auth}@redis:6379`,
      keyPrefix: keyPrefix(db.name),
    };
  },

  async close() {
    await Promise.allSettled([...probes.values()].map((c) => c.destroy()));
    probes.clear();
    if (adminClient?.isOpen) await adminClient.close().catch(() => {});
  },
};
