import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { lastActivity, listActivity, record } from "./activity.js";
import { checkPassword, isAuthenticated, issueSession, loginBlocked, recordLoginFailure, requireAuth, SESSION_COOKIE } from "./auth.js";
import { config } from "./config.js";
import { decrypt, encrypt, generatePassword } from "./crypto.js";
import { getSchema, runQuery } from "./explorer.js";
import { engines } from "./engines/index.js";
import {
  type DatabaseRecord,
  deleteDatabase,
  findDatabase,
  getDatabase,
  insertDatabase,
  latencySeries,
  latencySummaries,
  listBuckets,
  listDatabases,
  meta,
  recentFailures,
} from "./meta.js";
import { checkDatabase, forgetHealth } from "./monitor.js";
import { cachedSnapshot, getSnapshot } from "./system.js";

const engineLabel = { postgres: "PostgreSQL", mongo: "MongoDB", redis: "Redis" } as const;

/** Size from the last measurement (every few minutes), or null before the first one. */
function sizeOf(id: string) {
  const e = cachedSnapshot()?.databases.find((d) => d.id === id);
  return e ? { bytes: e.bytes, items: e.items ?? null, approximate: e.approximate ?? false } : null;
}

const RESERVED = new Set(["postgres", "heaven", "template0", "template1", "admin", "local", "config", "public"]);

const createBody = z.object({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9_]{1,39}$/, "Use 2-40 characters: lowercase letters, digits and _, starting with a letter")
    .refine((n) => !RESERVED.has(n), "That name is reserved"),
  engine: z.enum(["postgres", "mongo", "redis"]),
});

const idParams = z.object({ id: z.string().uuid() });

function publicView(db: DatabaseRecord) {
  return { id: db.id, name: db.name, engine: db.engine, username: db.username, createdAt: db.createdAt, size: sizeOf(db.id) };
}

export async function registerRoutes(app: FastifyInstance) {
  app.get("/healthz", async (_req, reply) => {
    try {
      await meta.query("SELECT 1");
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  // ---- auth ----
  app.post("/api/login", async (req, reply) => {
    const ip = req.ip;
    if (loginBlocked(ip)) return reply.code(429).send({ error: "Too many attempts, try again in 15 minutes" });
    const { password } = z.object({ password: z.string() }).parse(req.body);
    if (!checkPassword(password)) {
      await recordLoginFailure(ip, "dashboard");
      return reply.code(401).send({ error: "Wrong password" });
    }
    issueSession(reply);
    await record({ kind: "auth.login", message: "Logged in to the dashboard", ip });
    return { ok: true };
  });

  app.post("/api/logout", async (req, reply) => {
    if (isAuthenticated(req)) await record({ kind: "auth.logout", message: "Logged out", ip: req.ip });
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/session", async (req) => ({ loggedIn: isAuthenticated(req) }));

  // ---- everything below requires login ----
  app.register(async (api) => {
    api.addHook("preHandler", requireAuth);

    api.get("/api/databases", async () => {
      const [dbs, summaries] = await Promise.all([listDatabases(), latencySummaries()]);
      return dbs.map((db) => ({ ...publicView(db), latency: summaries.get(db.id) ?? null }));
    });

    api.post("/api/databases", async (req, reply) => {
      const parsed = createBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "Invalid input" });
      const { name, engine } = parsed.data;

      if (await findDatabase(engine, name)) return reply.code(409).send({ error: `A ${engine} database named "${name}" already exists` });

      const username = `${name}_user`;
      const password = generatePassword();
      try {
        await engines[engine].create(name, username, password);
      } catch (err) {
        await record({ kind: "database.create_failed", level: "error", target: name, ip: req.ip,
          message: `Could not create ${engineLabel[engine]} database ${name}: ${(err as Error).message}`, details: { engine } });
        return reply.code(500).send({ error: `Could not create database: ${(err as Error).message}` });
      }

      let db: DatabaseRecord;
      try {
        db = await insertDatabase({ name, engine, username, passwordEnc: encrypt(password) });
      } catch (err) {
        await engines[engine].drop(name, username).catch(() => {}); // don't leave an orphan behind
        throw err;
      }
      await record({ kind: "database.created", target: name, ip: req.ip, message: `Created ${engineLabel[engine]} database ${name}`, details: { engine } });
      void checkDatabase(db).catch(() => {}); // first latency sample right away
      return reply.code(201).send({ ...publicView(db), connection: engines[engine].connectionInfo(db, password) });
    });

    api.get("/api/databases/:id", async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const db = await getDatabase(id);
      if (!db) return reply.code(404).send({ error: "Not found" });
      const [summaries, failures] = await Promise.all([latencySummaries(), recentFailures(id)]);
      return {
        ...publicView(db),
        connection: engines[db.engine].connectionInfo(db, decrypt(db.passwordEnc)),
        latency: summaries.get(id) ?? null,
        recentFailures: failures,
      };
    });

    api.delete("/api/databases/:id", async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const { confirm } = z.object({ confirm: z.string() }).parse(req.body ?? {});
      const db = await getDatabase(id);
      if (!db) return reply.code(404).send({ error: "Not found" });
      if (confirm !== db.name) return reply.code(400).send({ error: "Type the database name to confirm deletion" });

      await engines[db.engine].forget(db.id);
      await engines[db.engine].drop(db.name, db.username);
      await deleteDatabase(db.id);
      forgetHealth(db.id);
      await record({ kind: "database.deleted", level: "warn", target: db.name, ip: req.ip,
        message: `Deleted ${engineLabel[db.engine]} database ${db.name}`, details: { engine: db.engine } });
      return { ok: true };
    });

    // New password for the app user. The old one stops working right away.
    api.post("/api/databases/:id/rotate-password", async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const db = await getDatabase(id);
      if (!db) return reply.code(404).send({ error: "Not found" });
      const password = generatePassword();
      // Save the new password and change it in the engine together: if either fails, neither happens.
      const client = await meta.connect();
      try {
        await client.query("BEGIN");
        await client.query("UPDATE databases SET password_enc = $2 WHERE id = $1", [id, encrypt(password)]);
        await engines[db.engine].setPassword(db.name, db.username, password);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        await record({ kind: "database.password_rotate_failed", level: "error", target: db.name, ip: req.ip,
          message: `Could not change the password of ${db.name}: ${(err as Error).message}` });
        return reply.code(500).send({ error: `Could not change the password: ${(err as Error).message}` });
      } finally {
        client.release();
      }
      await engines[db.engine].forget(db.id); // the monitor reconnects with the new password
      await record({ kind: "database.password_rotated", level: "warn", target: db.name, ip: req.ip,
        message: `New password for ${db.name}: apps must use the new connection string`, details: { engine: db.engine } });
      const updated = (await getDatabase(id))!;
      return { ...publicView(updated), connection: engines[db.engine].connectionInfo(updated, password) };
    });

    api.post("/api/databases/:id/check", async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const db = await getDatabase(id);
      if (!db) return reply.code(404).send({ error: "Not found" });
      return checkDatabase(db);
    });

    // ---- explorer: tables, relationships and a query console (runs as the database's own user) ----
    api.get("/api/databases/:id/schema", async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const db = await getDatabase(id);
      if (!db) return reply.code(404).send({ error: "Not found" });
      try {
        return await getSchema(db);
      } catch (err) {
        return reply.code(502).send({ error: `Could not read the schema: ${(err as Error).message}` });
      }
    });

    api.post("/api/databases/:id/query", async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const { query } = z.object({ query: z.string().trim().min(1, "Type a query first").max(100_000) }).parse(req.body);
      const db = await getDatabase(id);
      if (!db) return reply.code(404).send({ error: "Not found" });
      try {
        return await runQuery(db, query);
      } catch (err) {
        // Errors from the database itself (syntax, missing table, ...) go back to the console as-is.
        const e = err as Error & { position?: string; hint?: string; detail?: string; partialResults?: unknown[] };
        return reply.code(400).send({
          error: e.message, position: e.position ? Number(e.position) : undefined, hint: e.hint, detail: e.detail,
          results: e.partialResults?.length ? e.partialResults : undefined,
        });
      }
    });

    // ---- activity history ----
    api.get("/api/activity", async (req) => {
      const q = z.object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        before: z.coerce.number().int().positive().optional(),
        filter: z.enum(["all", "problems"]).default("all"),
      }).parse(req.query);
      return listActivity(q);
    });

    // For your own scripts (backup.sh, deploys): add an entry with "Authorization: Bearer <ADMIN_PASSWORD>".
    api.post("/api/activity", async (req, reply) => {
      const body = z.object({
        kind: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/, "kind looks like backup.finished"),
        level: z.enum(["info", "warn", "error"]).default("info"),
        message: z.string().trim().min(1).max(500),
        target: z.string().max(100).optional(),
        details: z.record(z.string(), z.unknown()).optional(),
      }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "Invalid input" });
      if (/^(auth|database|bucket|server)\./.test(body.data.kind)) return reply.code(400).send({ error: "That kind is reserved for Heaven itself" });
      await record({ ...body.data, ip: req.ip });
      return reply.code(201).send({ ok: true });
    });

    // ---- server resources and space used ----
    api.get("/api/system", async (req) => {
      const fresh = (req.query as { fresh?: string }).fresh === "1";
      const [snap, lastBackup, dbs, buckets] = await Promise.all([
        getSnapshot(fresh ? 0 : Infinity), lastActivity("backup."), listDatabases(), listBuckets(),
      ]);
      // Sizes are a few minutes old: leave out anything deleted since.
      const dbIds = new Set(dbs.map((d) => d.id));
      const bucketNames = new Set(buckets.map((b) => b.name));
      return {
        ...snap,
        databases: snap.databases.filter((d) => dbIds.has(d.id)),
        buckets: snap.buckets.filter((b) => bucketNames.has(b.name)),
        lastBackup,
      };
    });

    api.get("/api/databases/:id/latency", async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const { hours } = z.object({ hours: z.coerce.number().int().min(1).max(24 * 30).default(24) }).parse(req.query);
      if (!(await getDatabase(id))) return reply.code(404).send({ error: "Not found" });
      return { hours, points: await latencySeries(id, hours, config.checkIntervalSeconds) };
    });
  });
}
