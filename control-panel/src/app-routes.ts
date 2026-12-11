import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can, grantToRole, type Permission, type Principal } from "./accounts.js";
import { record } from "./activity.js";
import {
  APP_ENGINES, APP_NAME, type AppEngine, type AppRecord, appForRequest, appStats, changesSince, checkDocument, COLLECTION_NAME, countAppUsers, createAppUser,
  DEFAULT_LIMITS, deleteAppRecord, deleteDocument, deleteUserData, DOCUMENT_ID, documentBytes, forgetAppClient, getApp, getAppByName, setAppPaused,
  getAppUser, getDocument, insertApp, LIMIT_CEILINGS, listApps, listAppUsers, listDocuments, noteRequest, prepareAppDatabase, putDocument,
  QuotaError, setUserBlocked, updateApp, userForSecret, Window, type AppUser,
} from "./appdata.js";
import { actorOf, forbidden, Throttle, need, requireAuth } from "./auth.js";
import { encrypt, generatePassword } from "./crypto.js";
import { engines } from "./engines/index.js";
import { deleteDatabase, findDatabase, insertDatabase } from "./meta.js";
import { checkDatabase, forgetHealth } from "./monitor.js";

/** An app's data lives in the database app_<name> (MongoDB or PostgreSQL). */
const databaseName = (app: string) => `app_${app}`;
const engineLabel: Record<AppEngine, string> = { mongo: "MongoDB", postgres: "PostgreSQL" };

export const canApp = (p: Principal, perm: Permission, app: AppRecord) => can(p, perm) && (p.scopeAll || p.databases.has(app.databaseId));

function appView(app: AppRecord, baseUrl: string, stats?: { users: number; bytes: number; documents: number; requests: number; activeDay: number }) {
  return {
    id: app.id, name: app.name, databaseId: app.databaseId, engine: app.engine, createdAt: app.createdAt, registrationOpen: app.registrationOpen,
    paused: app.pausedAt !== null, pausedAt: app.pausedAt,
    limits: { maxUsers: app.maxUsers, maxBytesPerUser: app.maxBytesPerUser, maxDocBytes: app.maxDocBytes, requestsPerMinute: app.requestsPerMinute },
    apiUrl: `${baseUrl}/data/v1/${app.name}`,
    stats: stats ?? { users: 0, bytes: 0, documents: 0, requests: 0, activeDay: 0 },
  };
}

const userView = (u: AppUser) => ({
  id: u.id, label: u.label, blocked: u.blocked, bytes: u.bytes, documents: u.documents, requests: u.requests, createdAt: u.createdAt, lastSeenAt: u.lastSeenAt,
});

export const baseUrlOf = (req: FastifyRequest) => `${req.protocol}://${req.host}`;

// ======================= public data API: /data/v1/<app>/... =======================

/** Wrong or unknown secret keys from one address: like bucket keys, 30 per 15 minutes. */
const keyThrottle = new Throttle(30, 15 * 60 * 1000);
/** New users per address per app: 10 an hour (each install registers once). */
const registrations = new Window(60 * 60 * 1000);
/** Requests per user per minute, up to the app's limit. */
const perMinute = new Window(60 * 1000);

declare module "fastify" {
  interface FastifyRequest {
    appRecord?: AppRecord;
    appUser?: AppUser;
  }
}

export const CORS = {
  "Access-Control-Allow-Origin": "*", // no cookies are used here: the secret key is the only credential
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

const appParams = z.object({ app: z.string() });
const docParams = z.object({ app: z.string(), collection: z.string(), id: z.string() });

function err(reply: FastifyReply, status: number, error: string, extra: Record<string, unknown> = {}) {
  return reply.code(status).send({ error, ...extra });
}

/** Finds the app in the URL; 404 for unknown apps. */
async function loadPublicApp(req: FastifyRequest, reply: FastifyReply): Promise<AppRecord | null> {
  const { app: name } = appParams.parse(req.params);
  const app = APP_NAME.test(name) ? await appForRequest(name) : null;
  if (!app) {
    await err(reply, 404, "No app with that App ID");
    return null;
  }
  if (app.pausedAt) {
    await err(reply, 503, "This app is paused. Try again later.", { paused: true });
    return null;
  }
  return app;
}

/** preHandler for everything except register: "Authorization: Bearer <secret>" of a user of this app. */
export async function requireAppUser(req: FastifyRequest, reply: FastifyReply) {
  const app = await loadPublicApp(req, reply);
  if (!app) return;
  if (keyThrottle.blocked(req.ip)) return err(reply, 429, "Too many wrong keys, try again in 15 minutes");
  const header = req.headers.authorization;
  const secret = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const user = secret ? await userForSecret(app.id, secret) : null;
  if (!user) {
    keyThrottle.fail(req.ip);
    return err(reply, 401, secret ? "Unknown key: register again" : "Send the key from register as Authorization: Bearer <key>");
  }
  if (user.blocked) return err(reply, 403, "This user is blocked");
  const wait = perMinute.hit(user.id, app.requestsPerMinute);
  if (wait) {
    reply.header("Retry-After", String(wait));
    return err(reply, 429, `Too many requests: at most ${app.requestsPerMinute} a minute`);
  }
  req.appRecord = app;
  req.appUser = user;
  void noteRequest(user.id).catch(() => {});
}

function docTarget(req: FastifyRequest, reply: FastifyReply): { collection: string; id: string } | null {
  const { collection, id } = docParams.parse(req.params);
  if (!COLLECTION_NAME.test(collection)) {
    void err(reply, 400, "Collection names are 1-64 letters, digits, _ and -, starting with a letter");
    return null;
  }
  if (!DOCUMENT_ID.test(id)) {
    void err(reply, 400, "Document ids are 1-128 letters, digits and _ . : - (a UUID works)");
    return null;
  }
  return { collection, id };
}

async function registerDataApi(app: FastifyInstance) {
  app.register(async (data) => {
    data.addHook("onSend", async (_req, reply) => {
      for (const [k, v] of Object.entries(CORS)) reply.header(k, v);
      reply.header("Cache-Control", "no-store");
    });
    // Browsers ask first before sending Authorization from another site.
    data.options("/data/v1/*", async (_req, reply) => reply.code(204).send());

    data.post("/data/v1/:app/register", async (req, reply) => {
      const app = await loadPublicApp(req, reply);
      if (!app) return;
      const body = z.object({ label: z.string().trim().max(80).optional() }).safeParse(req.body ?? {});
      if (!body.success) return err(reply, 400, "label is text, at most 80 characters");
      if (!app.registrationOpen) return err(reply, 403, "This app doesn't accept new users right now");
      const wait = registrations.hit(`${app.id}:${req.ip}`, 10);
      if (wait) {
        reply.header("Retry-After", String(wait));
        return err(reply, 429, "Too many new users from this address, try again later");
      }
      if ((await countAppUsers(app.id)) >= app.maxUsers) return err(reply, 403, "This app has reached its number of users");
      const { user, secret } = await createAppUser(app.id, body.data.label || null);
      return reply.code(201).send({ userId: user.id, secret, app: app.name });
    });

    data.register(async (authed) => {
      authed.addHook("preHandler", requireAppUser);

      authed.get("/data/v1/:app/me", async (req) => {
        const app = req.appRecord!;
        const user = (await getAppUser(app.id, req.appUser!.id))!;
        return {
          userId: user.id, label: user.label, createdAt: user.createdAt,
          usage: { bytes: user.bytes, documents: user.documents },
          limits: { maxBytes: app.maxBytesPerUser, maxDocBytes: app.maxDocBytes, requestsPerMinute: app.requestsPerMinute },
        };
      });

      authed.delete("/data/v1/:app/me", async (req) => {
        await deleteUserData(req.appRecord!, req.appUser!.id);
        return { ok: true };
      });

      authed.get("/data/v1/:app/changes", async (req, reply) => {
        const q = z.object({
          since: z.coerce.number().int().min(0).default(0),
          limit: z.coerce.number().int().min(1).max(500).default(500),
        }).safeParse(req.query);
        if (!q.success) return err(reply, 400, "since is a number from a previous cursor, limit is 1-500");
        return changesSince(req.appRecord!, req.appUser!, q.data.since, q.data.limit);
      });

      authed.get("/data/v1/:app/collections/:collection", async (req, reply) => {
        const { collection } = z.object({ collection: z.string() }).parse(req.params);
        if (!COLLECTION_NAME.test(collection)) return err(reply, 400, "Collection names are 1-64 letters, digits, _ and -, starting with a letter");
        const q = z.object({
          limit: z.coerce.number().int().min(1).max(500).default(100),
          after: z.string().regex(DOCUMENT_ID).optional(),
        }).safeParse(req.query);
        if (!q.success) return err(reply, 400, "limit is 1-500, after is a document id from the previous page");
        return listDocuments(req.appRecord!, req.appUser!, collection, q.data.limit, q.data.after);
      });

      authed.get("/data/v1/:app/collections/:collection/:id", async (req, reply) => {
        const t = docTarget(req, reply);
        if (!t) return;
        const doc = await getDocument(req.appRecord!, req.appUser!, t.collection, t.id);
        return doc ?? err(reply, 404, "No document with that id");
      });

      authed.put("/data/v1/:app/collections/:collection/:id", { bodyLimit: LIMIT_CEILINGS.maxDocBytes + 64 * 1024 }, async (req, reply) => {
        const t = docTarget(req, reply);
        if (!t) return;
        const app = req.appRecord!;
        const problem = checkDocument(req.body, app.engine);
        if (problem) return err(reply, 400, problem);
        const body = req.body as Record<string, unknown>;
        if (documentBytes(body) > app.maxDocBytes) return err(reply, 413, `Documents can be at most ${Math.round(app.maxDocBytes / 1024)} KB`);
        try {
          return await putDocument(app, req.appUser!, t.collection, t.id, body);
        } catch (e) {
          if (e instanceof QuotaError) return err(reply, 413, e.message);
          throw e;
        }
      });

      authed.delete("/data/v1/:app/collections/:collection/:id", async (req, reply) => {
        const t = docTarget(req, reply);
        if (!t) return;
        const doc = await deleteDocument(req.appRecord!, req.appUser!, t.collection, t.id);
        return doc ? { ok: true, seq: doc.seq } : err(reply, 404, "No document with that id");
      });
    });
  });
}

// ======================= dashboard: /api/apps =======================

const limitsBody = z.object({
  maxUsers: z.number().int().min(1).max(LIMIT_CEILINGS.maxUsers),
  maxBytesPerUser: z.number().int().min(1024).max(LIMIT_CEILINGS.maxBytesPerUser),
  maxDocBytes: z.number().int().min(1024).max(LIMIT_CEILINGS.maxDocBytes),
  requestsPerMinute: z.number().int().min(1).max(LIMIT_CEILINGS.requestsPerMinute),
}).partial();

async function registerDashboardApi(app: FastifyInstance) {
  app.register(async (api) => {
    api.addHook("preHandler", requireAuth);

    /** The app in the URL if the caller may use it for `perm`; others are "Not found", as if they didn't exist. */
    async function loadApp(req: FastifyRequest, reply: FastifyReply, perm: Permission): Promise<AppRecord | null> {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const found = await getApp(id);
      const p = req.principal!;
      if (!found || !canApp(p, "apps.view", found)) {
        await reply.code(404).send({ error: "Not found" });
        return null;
      }
      if (!canApp(p, perm, found)) {
        await forbidden(reply);
        return null;
      }
      return found;
    }

    api.get("/api/apps", { preHandler: need("apps.view") }, async (req) => {
      const p = req.principal!;
      const [apps, stats] = await Promise.all([listApps(), appStats()]);
      return apps.filter((a) => canApp(p, "apps.view", a)).map((a) => appView(a, baseUrlOf(req), stats.get(a.id)));
    });

    api.post("/api/apps", { preHandler: need("apps.manage") }, async (req, reply) => {
      const body = z.object({
        name: z.string().regex(APP_NAME, "Use 2-30 characters: lowercase letters, digits and _, starting with a letter"),
        // MongoDB when left out, as before PostgreSQL was offered.
        engine: z.enum(APP_ENGINES as [AppEngine, ...AppEngine[]], { message: 'engine is "mongo" or "postgres"' }).default("mongo"),
      }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "Invalid input" });
      const { name, engine } = body.data;
      const dbName = databaseName(name);
      if (await getAppByName(name)) return reply.code(409).send({ error: `An app named "${name}" already exists` });
      if (await findDatabase(engine, dbName)) return reply.code(409).send({ error: `A ${engineLabel[engine]} database named "${dbName}" already exists` });

      const username = `${dbName}_user`;
      const password = generatePassword();
      try {
        await engines[engine].create(dbName, username, password);
      } catch (e) {
        await record({ kind: "app.create_failed", level: "error", target: name, ip: req.ip, actor: actorOf(req),
          message: `Could not create app ${name}: ${(e as Error).message}` });
        return reply.code(500).send({ error: `Could not create the app's database: ${(e as Error).message}` });
      }
      let created: AppRecord | undefined;
      let dbId: string | undefined;
      try {
        const db = await insertDatabase({ name: dbName, engine, username, passwordEnc: encrypt(password) });
        dbId = db.id;
        created = await insertApp(name, db.id);
        await prepareAppDatabase(created);
        void checkDatabase(db).catch(() => {});
      } catch (e) {
        // Leave nothing half made: no app, no database record, no database.
        if (dbId) await forgetAppClient(dbId).catch(() => {});
        if (created) await deleteAppRecord(created.id).catch(() => {});
        if (dbId) await deleteDatabase(dbId).catch(() => {});
        await engines[engine].drop(dbName, username).catch(() => {});
        throw e;
      }
      // Someone whose role covers only some databases can still see the app they just made.
      const p = req.principal!;
      if (!p.scopeAll && p.role.id) {
        await grantToRole(p.role.id, "database", created.databaseId);
        p.databases.add(created.databaseId);
      }
      await record({ kind: "app.created", target: name, ip: req.ip, actor: actorOf(req),
        message: `Created app ${name} (its data is in the ${engineLabel[engine]} database ${dbName})`, details: { engine } });
      return reply.code(201).send(appView(created, baseUrlOf(req)));
    });

    api.get("/api/apps/:id", async (req, reply) => {
      const found = await loadApp(req, reply, "apps.view");
      if (!found) return;
      const stats = await appStats(found.id);
      return { ...appView(found, baseUrlOf(req), stats.get(found.id)), defaults: DEFAULT_LIMITS, ceilings: LIMIT_CEILINGS };
    });

    api.patch("/api/apps/:id", async (req, reply) => {
      const found = await loadApp(req, reply, "apps.manage");
      if (!found) return;
      const body = z.object({ registrationOpen: z.boolean().optional(), limits: limitsBody.optional() }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "Invalid input" });
      const updated = (await updateApp(found.id, { registrationOpen: body.data.registrationOpen, ...body.data.limits }))!;
      const changes = [
        body.data.registrationOpen === undefined ? null : body.data.registrationOpen ? "new users allowed" : "new users closed",
        body.data.limits ? `limits ${Object.entries(body.data.limits).map(([k, v]) => `${k}=${v}`).join(", ")}` : null,
      ].filter(Boolean);
      if (changes.length) {
        await record({ kind: "app.updated", target: found.name, ip: req.ip, actor: actorOf(req), message: `Changed app ${found.name}: ${changes.join("; ")}` });
      }
      const stats = await appStats(found.id);
      return { ...appView(updated, baseUrlOf(req), stats.get(found.id)), defaults: DEFAULT_LIMITS, ceilings: LIMIT_CEILINGS };
    });

    // ---- pause / resume: the app's API answers 503 "This app is paused" to everyone; nothing is deleted ----
    for (const [action, paused] of [["pause", true], ["resume", false]] as const) {
      api.post(`/api/apps/:id/${action}`, async (req, reply) => {
        const found = await loadApp(req, reply, "apps.manage");
        if (!found) return;
        let app = found;
        if ((found.pausedAt !== null) !== paused) {
          app = (await setAppPaused(found.id, paused))!;
          await record(paused
            ? { kind: "app.paused", level: "warn", target: found.name, ip: req.ip, actor: actorOf(req),
                message: `Paused app ${found.name}: its API refuses every request until it is resumed` }
            : { kind: "app.resumed", target: found.name, ip: req.ip, actor: actorOf(req), message: `Resumed app ${found.name}` });
        }
        const stats = await appStats(found.id);
        return { ...appView(app, baseUrlOf(req), stats.get(found.id)), defaults: DEFAULT_LIMITS, ceilings: LIMIT_CEILINGS };
      });
    }

    api.delete("/api/apps/:id", async (req, reply) => {
      const found = await loadApp(req, reply, "apps.manage");
      if (!found) return;
      const { confirm } = z.object({ confirm: z.string() }).parse(req.body ?? {});
      if (confirm !== found.name) return reply.code(400).send({ error: "Type the app name to confirm deletion" });
      const dbName = databaseName(found.name);
      await forgetAppClient(found.databaseId);
      await engines[found.engine].forget(found.databaseId);
      await engines[found.engine].drop(dbName, `${dbName}_user`);
      await deleteAppRecord(found.id); // its users go with it
      await deleteDatabase(found.databaseId);
      forgetHealth(found.databaseId);
      await record({ kind: "app.deleted", level: "warn", target: found.name, ip: req.ip, actor: actorOf(req),
        message: `Deleted app ${found.name}, its users and all their data` });
      return { ok: true };
    });

    api.get("/api/apps/:id/users", async (req, reply) => {
      const found = await loadApp(req, reply, "apps.view");
      if (!found) return;
      const q = z.object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        offset: z.coerce.number().int().min(0).default(0),
      }).parse(req.query);
      const [users, total] = await Promise.all([listAppUsers(found.id, q.limit, q.offset), countAppUsers(found.id)]);
      return { users: users.map(userView), total };
    });

    api.patch("/api/apps/:id/users/:userId", async (req, reply) => {
      const found = await loadApp(req, reply, "apps.manage");
      if (!found) return;
      const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
      const { blocked } = z.object({ blocked: z.boolean() }).parse(req.body);
      const user = await getAppUser(found.id, userId);
      if (!user) return reply.code(404).send({ error: "No such user" });
      await setUserBlocked(user.id, blocked);
      await record({ kind: blocked ? "app.user_blocked" : "app.user_unblocked", level: blocked ? "warn" : "info", target: found.name, ip: req.ip,
        actor: actorOf(req), message: `${blocked ? "Blocked" : "Unblocked"} a user of app ${found.name}${user.label ? ` (${user.label})` : ""}` });
      return userView({ ...user, blocked });
    });

    api.delete("/api/apps/:id/users/:userId", async (req, reply) => {
      const found = await loadApp(req, reply, "apps.manage");
      if (!found) return;
      const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
      const user = await getAppUser(found.id, userId);
      if (!user) return reply.code(404).send({ error: "No such user" });
      await deleteUserData(found, user.id);
      await record({ kind: "app.user_deleted", level: "warn", target: found.name, ip: req.ip, actor: actorOf(req),
        message: `Deleted a user of app ${found.name}${user.label ? ` (${user.label})` : ""} and their data` });
      return { ok: true };
    });
  });
}

export async function registerAppRoutes(app: FastifyInstance) {
  await registerDataApi(app);
  await registerDashboardApi(app);
}
