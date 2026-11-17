import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { checkPassword, isAuthenticated, issueSession, loginBlocked, noteLoginFailure, requireAuth, SESSION_COOKIE } from "./auth.js";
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
  listDatabases,
  meta,
  recentFailures,
} from "./meta.js";
import { checkDatabase } from "./monitor.js";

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
  return { id: db.id, name: db.name, engine: db.engine, username: db.username, createdAt: db.createdAt };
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
      noteLoginFailure(ip);
      req.log.warn({ ip }, "failed login");
      return reply.code(401).send({ error: "Wrong password" });
    }
    issueSession(reply);
    return { ok: true };
  });

  app.post("/api/logout", async (_req, reply) => {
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
        req.log.error({ err, name, engine }, "create failed");
        return reply.code(500).send({ error: `Could not create database: ${(err as Error).message}` });
      }

      let db: DatabaseRecord;
      try {
        db = await insertDatabase({ name, engine, username, passwordEnc: encrypt(password) });
      } catch (err) {
        await engines[engine].drop(name, username).catch(() => {}); // don't leave an orphan behind
        throw err;
      }
      req.log.info({ name, engine }, "database created");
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
      req.log.info({ name: db.name, engine: db.engine }, "database deleted");
      return { ok: true };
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

    api.get("/api/databases/:id/latency", async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const { hours } = z.object({ hours: z.coerce.number().int().min(1).max(24 * 30).default(24) }).parse(req.query);
      if (!(await getDatabase(id))) return reply.code(404).send({ error: "Not found" });
      return { hours, points: await latencySeries(id, hours, config.checkIntervalSeconds) };
    });
  });
}
