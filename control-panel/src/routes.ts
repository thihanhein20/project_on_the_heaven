import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can, canBucket, canDatabase, grantToRole, isSuperAdmin, type Permission } from "./accounts.js";
import { lastActivity, listActivity, record } from "./activity.js";
import { actorOf, forbidden, need, requireAuth } from "./auth.js";
import { dbCertificate } from "./certificate.js";
import { config } from "./config.js";
import { decrypt, encrypt, generatePassword } from "./crypto.js";
import { appsByDatabase, appUsingDatabase, listAppUsers } from "./appdata.js";
import { appTables, getSchema, runQuery } from "./explorer.js";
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
  setDatabasePaused,
} from "./meta.js";
import { checkDatabase, forgetHealth } from "./monitor.js";
import { cpuNow, cpuSeries } from "./cpu.js";
import { listContainers } from "./containers.js";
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

/**
 * `source` says how the database is used: "direct" (created on the Databases page, apps connect with its
 * connection string) or "app" (holds the data of an App Data app, which apps reach with the app's URL and keys).
 */
function publicView(db: DatabaseRecord, app: { id: string; name: string } | null = null) {
  return {
    id: db.id, name: db.name, engine: db.engine, username: db.username, createdAt: db.createdAt, size: sizeOf(db.id),
    source: app ? "app" : "direct", app, paused: db.pausedAt !== null, pausedAt: db.pausedAt,
  };
}

/** Connection strings, with the password left out for roles that may not see it. */
function connectionFor(req: FastifyRequest, db: DatabaseRecord, password: string) {
  const show = canDatabase(req.principal!, "databases.credentials", db.id);
  const cert = dbCertificate();
  return {
    ...engines[db.engine].connectionInfo(db, show ? password : "********"),
    passwordHidden: !show,
    // Which TLS certificate the database presents (null when unknown, e.g. outside Docker).
    certificate: cert && { kind: cert.kind, issuer: cert.issuer, host: cert.host, expires: cert.expires },
  };
}

/**
 * Loads the database in the URL if the caller may use it for `perm`.
 * Databases outside the caller's role are "Not found", as if they didn't exist.
 */
async function loadDb(req: FastifyRequest, reply: FastifyReply, perm: Permission): Promise<DatabaseRecord | null> {
  const { id } = idParams.parse(req.params);
  const db = await getDatabase(id);
  const p = req.principal!;
  if (!db || !canDatabase(p, "databases.view", id)) {
    await reply.code(404).send({ error: "Not found" });
    return null;
  }
  if (!canDatabase(p, perm, id)) {
    await forbidden(reply);
    return null;
  }
  // A paused database's user can't log in, so browsing, queries and new passwords wait until it is resumed.
  if (db.pausedAt && (perm === "databases.query" || perm === "databases.rotate")) {
    await reply.code(409).send({ error: "This database is paused. Resume it first.", paused: true });
    return null;
  }
  return db;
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

  // ---- everything below requires login ----
  app.register(async (api) => {
    api.addHook("preHandler", requireAuth);

    api.get("/api/databases", { preHandler: need("databases.view") }, async (req) => {
      const p = req.principal!;
      const [dbs, summaries, apps] = await Promise.all([listDatabases(), latencySummaries(), appsByDatabase()]);
      return dbs
        .filter((db) => canDatabase(p, "databases.view", db.id))
        .map((db) => ({ ...publicView(db, apps.get(db.id) ?? null), latency: summaries.get(db.id) ?? null }));
    });

    api.post("/api/databases", { preHandler: need("databases.create") }, async (req, reply) => {
      const parsed = createBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "Invalid input" });
      const { name, engine } = parsed.data;
      const actor = actorOf(req);

      if (await findDatabase(engine, name)) return reply.code(409).send({ error: `A ${engine} database named "${name}" already exists` });

      const username = `${name}_user`;
      const password = generatePassword();
      try {
        await engines[engine].create(name, username, password);
      } catch (err) {
        await record({ kind: "database.create_failed", level: "error", target: name, ip: req.ip, actor,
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
      // Someone whose role covers only some databases can still see the one they just made.
      const p = req.principal!;
      if (!p.scopeAll && p.role.id) {
        await grantToRole(p.role.id, "database", db.id);
        p.databases.add(db.id);
      }
      await record({ kind: "database.created", target: name, ip: req.ip, actor, message: `Created ${engineLabel[engine]} database ${name}`, details: { engine } });
      void checkDatabase(db).catch(() => {}); // first latency sample right away
      return reply.code(201).send({ ...publicView(db), connection: connectionFor(req, db, password) });
    });

    api.get("/api/databases/:id", async (req, reply) => {
      const db = await loadDb(req, reply, "databases.view");
      if (!db) return;
      const [summaries, failures, app] = await Promise.all([latencySummaries(), recentFailures(db.id), appUsingDatabase(db.id)]);
      return {
        ...publicView(db, app && { id: app.id, name: app.name }),
        connection: connectionFor(req, db, decrypt(db.passwordEnc)),
        latency: summaries.get(db.id) ?? null,
        recentFailures: failures,
      };
    });

    api.delete("/api/databases/:id", async (req, reply) => {
      const db = await loadDb(req, reply, "databases.delete");
      if (!db) return;
      const { confirm } = z.object({ confirm: z.string() }).parse(req.body ?? {});
      if (confirm !== db.name) return reply.code(400).send({ error: "Type the database name to confirm deletion" });
      const owner = await appUsingDatabase(db.id);
      if (owner) return reply.code(409).send({ error: `This database holds the data of the app ${owner.name}. Delete the app on the Apps page instead.` });

      await engines[db.engine].forget(db.id);
      await engines[db.engine].drop(db.name, db.username);
      await deleteDatabase(db.id);
      forgetHealth(db.id);
      await record({ kind: "database.deleted", level: "warn", target: db.name, ip: req.ip, actor: actorOf(req),
        message: `Deleted ${engineLabel[db.engine]} database ${db.name}`, details: { engine: db.engine } });
      return { ok: true };
    });

    // New password for the app user. The old one stops working right away.
    api.post("/api/databases/:id/rotate-password", async (req, reply) => {
      const db = await loadDb(req, reply, "databases.rotate");
      if (!db) return;
      const password = generatePassword();
      // Save the new password and change it in the engine together: if either fails, neither happens.
      const client = await meta.connect();
      try {
        await client.query("BEGIN");
        await client.query("UPDATE databases SET password_enc = $2 WHERE id = $1", [db.id, encrypt(password)]);
        await engines[db.engine].setPassword(db.name, db.username, password);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        await record({ kind: "database.password_rotate_failed", level: "error", target: db.name, ip: req.ip, actor: actorOf(req),
          message: `Could not change the password of ${db.name}: ${(err as Error).message}` });
        return reply.code(500).send({ error: `Could not change the password: ${(err as Error).message}` });
      } finally {
        client.release();
      }
      await engines[db.engine].forget(db.id); // the monitor reconnects with the new password
      await record({ kind: "database.password_rotated", level: "warn", target: db.name, ip: req.ip, actor: actorOf(req),
        message: `New password for ${db.name}: apps must use the new connection string`, details: { engine: db.engine } });
      const updated = (await getDatabase(db.id))!;
      return { ...publicView(updated), connection: connectionFor(req, updated, password) };
    });

    api.post("/api/databases/:id/check", async (req, reply) => {
      const db = await loadDb(req, reply, "databases.view");
      if (!db) return;
      if (db.pausedAt) return reply.code(409).send({ error: "This database is paused, so it isn't checked. Resume it first.", paused: true });
      return checkDatabase(db);
    });

    // ---- pause / resume: the database's user can't log in while paused; nothing else changes ----
    api.post("/api/databases/:id/pause", async (req, reply) => {
      const db = await loadDb(req, reply, "databases.delete");
      if (!db) return;
      const owner = await appUsingDatabase(db.id);
      if (owner) return reply.code(409).send({ error: `This database holds the data of the app ${owner.name}. Pause the app on the Apps page instead.` });
      if (db.pausedAt) return publicView(db);
      await engines[db.engine].pause(db.name, db.username);
      const paused = (await setDatabasePaused(db.id, true))!;
      await engines[db.engine].forget(db.id);
      forgetHealth(db.id);
      await record({ kind: "database.paused", level: "warn", target: db.name, ip: req.ip, actor: actorOf(req),
        message: `Paused ${engineLabel[db.engine]} database ${db.name}: its user can't log in until it is resumed`, details: { engine: db.engine } });
      return publicView(paused);
    });

    api.post("/api/databases/:id/resume", async (req, reply) => {
      const db = await loadDb(req, reply, "databases.delete");
      if (!db) return;
      if (!db.pausedAt) return publicView(db);
      await engines[db.engine].resume(db.name, db.username, decrypt(db.passwordEnc));
      const resumed = (await setDatabasePaused(db.id, false))!;
      await record({ kind: "database.resumed", target: db.name, ip: req.ip, actor: actorOf(req),
        message: `Resumed ${engineLabel[db.engine]} database ${db.name}`, details: { engine: db.engine } });
      void checkDatabase(resumed).catch(() => {}); // show it as up straight away
      return publicView(resumed);
    });

    // ---- explorer: tables, relationships and a query console (runs as the database's own user) ----
    api.get("/api/databases/:id/schema", async (req, reply) => {
      const db = await loadDb(req, reply, "databases.query");
      if (!db) return;
      try {
        const schema = await getSchema(db);
        const app = db.engine !== "redis" ? await appUsingDatabase(db.id) : null;
        if (app) {
          const users = can(req.principal!, "apps.view") ? await listAppUsers(app.id, 200, 0) : [];
          schema.app = {
            id: app.id, name: app.name, tables: await appTables(db),
            users: users.map((u) => ({ id: u.id, label: u.label, documents: u.documents })),
          };
        }
        return schema;
      } catch (err) {
        return reply.code(502).send({ error: `Could not read the schema: ${(err as Error).message}` });
      }
    });

    api.post("/api/databases/:id/query", async (req, reply) => {
      const db = await loadDb(req, reply, "databases.query");
      if (!db) return;
      const { query } = z.object({ query: z.string().trim().min(1, "Type a query first").max(100_000) }).parse(req.body);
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

    api.get("/api/databases/:id/latency", async (req, reply) => {
      const db = await loadDb(req, reply, "databases.view");
      if (!db) return;
      const { hours } = z.object({ hours: z.coerce.number().int().min(1).max(24 * 30).default(24) }).parse(req.query);
      return { hours, points: await latencySeries(db.id, hours, config.checkIntervalSeconds) };
    });

    // ---- activity history ----
    api.get("/api/activity", { preHandler: need("activity.view") }, async (req) => {
      const q = z.object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        before: z.coerce.number().int().positive().optional(),
        filter: z.enum(["all", "problems"]).default("all"),
      }).parse(req.query);
      const p = req.principal!;
      if (p.scopeAll) return listActivity(q);
      // Limited roles: only events about their own databases and buckets, and their own actions.
      const [dbs, buckets] = await Promise.all([listDatabases(), listBuckets()]);
      const targets = [
        ...dbs.filter((d) => p.databases.has(d.id)).map((d) => d.name),
        ...buckets.filter((b) => p.buckets.has(b.id)).map((b) => b.name),
      ];
      return listActivity({ ...q, scope: { userId: p.userId, targets } });
    });

    // For your own scripts (backup.sh, deploys): add an entry with "Authorization: Bearer <ADMIN_PASSWORD>".
    api.post("/api/activity", async (req, reply) => {
      if (!isSuperAdmin(req.principal!)) return forbidden(reply);
      const body = z.object({
        kind: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/, "kind looks like backup.finished"),
        level: z.enum(["info", "warn", "error"]).default("info"),
        message: z.string().trim().min(1).max(500),
        target: z.string().max(100).optional(),
        details: z.record(z.string(), z.unknown()).optional(),
      }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "Invalid input" });
      if (/^(auth|database|bucket|server|account|role|settings|app)\./.test(body.data.kind)) {
        return reply.code(400).send({ error: "That kind is reserved for Heaven itself" });
      }
      await record({ ...body.data, ip: req.ip, actor: actorOf(req) });
      return reply.code(201).send({ ok: true });
    });

    // ---- server resources and space used ----
    api.get("/api/system", { preHandler: need("server.view") }, async (req) => {
      const p = req.principal!;
      const fresh = (req.query as { fresh?: string }).fresh === "1";
      const [snap, lastBackup, dbs, buckets] = await Promise.all([
        getSnapshot(fresh ? 0 : Infinity), lastActivity("backup."), listDatabases(), listBuckets(),
      ]);
      // Sizes are a few minutes old: leave out anything deleted since, and anything outside the caller's role.
      const dbIds = new Set(dbs.filter((d) => canDatabase(p, "databases.view", d.id)).map((d) => d.id));
      const bucketNames = new Set(buckets.filter((b) => canBucket(p, "buckets.view", b.id)).map((b) => b.name));
      return {
        ...snap,
        load: cpuNow().load,
        cpu: cpuNow(),
        databases: snap.databases.filter((d) => dbIds.has(d.id)),
        buckets: snap.buckets.filter((b) => bucketNames.has(b.name)),
        lastBackup: can(p, "activity.view") ? lastBackup : null,
      };
    });

    api.get("/api/system/cpu", { preHandler: need("server.view") }, async (req, reply) => {
      const hours = Number((req.query as { hours?: string }).hours ?? 24);
      if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 31) return reply.code(400).send({ error: "hours must be a whole number from 1 to 744" });
      return { hours, now: cpuNow(), points: await cpuSeries(hours) };
    });

    api.get("/api/system/containers", { preHandler: need("server.view") }, async () => listContainers());
  });
}
