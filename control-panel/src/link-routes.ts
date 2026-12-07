/**
 * Routes for "Link with phone" (see links.ts).
 *
 *  Dashboard (logged-in session with "Unlock encrypted data" on the app):
 *    POST /api/apps/:id/links                       ask for a link: { publicKey } → link id, QR code
 *    GET  /api/apps/:id/links/:linkId               its status; once approved, the sealed key
 *    GET  /api/apps/:id/links/:linkId/documents     read the approving user's documents while the grant lasts
 *    POST /api/apps/:id/links/:linkId/end           close the viewer: the grant ends
 *
 *  Phone (the app user's own key, Authorization: Bearer hv_...):
 *    GET    /data/v1/:app/links/:linkId             who is asking, and the browser's public key
 *    POST   /data/v1/:app/links/:linkId/approve     { ephemeralPublicKey, sealedKey, scope, expiresIn }
 *    POST   /data/v1/:app/links/:linkId/deny
 *    GET    /data/v1/:app/links                     this user's open grants
 *    DELETE /data/v1/:app/links/:linkId             revoke a grant
 */
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import QRCode from "qrcode";
import { z } from "zod";
import { type Principal } from "./accounts.js";
import { record } from "./activity.js";
import { canApp, CORS, requireAppUser } from "./app-routes.js";
import { type AppRecord, type AppUser, changesSince, getApp, getAppUser, Window } from "./appdata.js";
import { actorOf, forbidden, requireAuth, SESSION_COOKIE, Throttle } from "./auth.js";
import { sha256 } from "./crypto.js";
import {
  allLinks, approve, checkCode, createLink, decodeBase64, displayLinkId, expireIfDue, finish, getLink, GRANT_DEFAULT_SECONDS,
  GRANT_MAX_SECONDS, GRANT_MIN_SECONDS, isActive, type Link, LinkLimitError, linksOfSession, linkUri, normalizeLinkId, SCOPES,
  sweep, validPublicKey,
} from "./links.js";
import { meta } from "./meta.js";

/** New links per dashboard session: 10 per 10 minutes. */
const perSession = new Window(10 * 60_000);
/** Unknown or expired link ids from one address: 20 per 15 minutes. */
const linkThrottle = new Throttle(20, 15 * 60_000);

const minutes = (seconds: number) => {
  const m = Math.round(seconds / 60);
  return `${m} minute${m === 1 ? "" : "s"}`;
};
const userName = (u: { label: string | null; id: string }) => (u.label ? `"${u.label}"` : `user ${u.id.slice(0, 8)}`);
const phoneActor = (u: AppUser) => ({ id: null, label: `app user ${u.label ?? u.id.slice(0, 8)}` });

function grantView(link: Link, withKey: boolean) {
  const g = link.grant;
  if (!g) return null;
  return {
    scope: g.scope, approvedAt: g.approvedAt, expiresAt: g.expiresAt, appUser: { id: g.appUserId, label: g.appUserLabel },
    ...(withKey && isActive(link) ? { ephemeralPublicKey: g.ephemeralPublicKey, sealedKey: g.sealedKey } : {}),
  };
}

/** What the phone sees about a request: enough to decide whether to approve it. */
function requestView(link: Link) {
  return {
    linkId: link.id, display: displayLinkId(link.id), app: link.appName, scope: "read", status: link.status,
    publicKey: link.publicKey, checkCode: checkCode(validPublicKey(link.publicKey)!),
    requestedBy: { name: link.account.name, email: link.account.email },
    browser: link.userAgent, ip: link.ip, createdAt: link.createdAt, expiresAt: link.expiresAt,
  };
}

async function recordExpired(link: Link) {
  const who = link.account.email;
  await record(link.grant
    ? { kind: "app.link_expired", target: link.appName, message: `Read access to app ${link.appName}'s encrypted data for ${who} ended: its time was up` }
    : { kind: "app.link_expired", target: link.appName, message: `${who}'s request to view app ${link.appName}'s encrypted data expired without approval` });
}

// ======================= dashboard =======================

async function registerDashboardLinks(app: FastifyInstance) {
  app.register(async (api) => {
    api.addHook("preHandler", requireAuth);

    /** The app, if this logged-in account may unlock it; the session's cookie hash. */
    async function context(req: FastifyRequest, reply: FastifyReply): Promise<{ app: AppRecord; p: Principal; session: string } | null> {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const p = req.principal!;
      const found = await getApp(id);
      if (!found || !canApp(p, "apps.view", found)) {
        await reply.code(404).send({ error: "Not found" });
        return null;
      }
      if (!canApp(p, "apps.unlock", found)) {
        await forbidden(reply);
        return null;
      }
      if (found.pausedAt) {
        await reply.code(409).send({ error: "This app is paused. Resume it to view its data.", paused: true });
        return null;
      }
      const token = req.cookies[SESSION_COOKIE];
      if (p.kind !== "user" || !token) {
        await reply.code(400).send({ error: "Log in with an account: the server key can't link a phone" });
        return null;
      }
      return { app: found, p, session: sha256(token) };
    }

    /** The link in the URL, if this session asked for it. */
    function ownLink(req: FastifyRequest, reply: FastifyReply, ctx: { app: AppRecord; session: string }): Link | null {
      const { linkId } = z.object({ linkId: z.string() }).parse(req.params);
      const id = normalizeLinkId(linkId);
      const link = id ? getLink(id) : null;
      if (!link || link.sessionHash !== ctx.session || link.appId !== ctx.app.id) {
        void reply.code(404).send({ error: "No such link" });
        return null;
      }
      return link;
    }

    api.post("/api/apps/:id/links", async (req, reply) => {
      const ctx = await context(req, reply);
      if (!ctx) return;
      const body = z.object({ publicKey: z.string().max(200) }).safeParse(req.body);
      const raw = body.success ? validPublicKey(body.data.publicKey) : null;
      if (!raw) return reply.code(400).send({ error: "publicKey is the browser's P-256 public key: 65 bytes, uncompressed, in base64url" });
      const wait = perSession.hit(ctx.session, 10);
      if (wait) {
        reply.header("Retry-After", String(wait));
        return reply.code(429).send({ error: "Too many link requests, try again in a few minutes" });
      }
      // One waiting request per app and browser session: a new code replaces the old one.
      for (const old of linksOfSession(ctx.session)) if (old.appId === ctx.app.id && old.status === "waiting") finish(old, "ended");
      let link: Link;
      try {
        link = createLink({
          appId: ctx.app.id, appName: ctx.app.name, sessionHash: ctx.session,
          account: { id: ctx.p.userId!, email: ctx.p.email, name: ctx.p.name },
          publicKey: Buffer.from(raw).toString("base64url"), ip: req.ip, userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300),
        });
      } catch (e) {
        if (e instanceof LinkLimitError) return reply.code(503).send({ error: e.message });
        throw e;
      }
      const uri = linkUri(req.host, link);
      await record({ kind: "app.link_requested", target: ctx.app.name, ip: req.ip, actor: actorOf(req),
        message: `${ctx.p.email} asked to view app ${ctx.app.name}'s encrypted data (waiting for approval on a phone)` });
      return reply.code(201).send({
        linkId: link.id, display: displayLinkId(link.id), expiresAt: link.expiresAt, uri, checkCode: checkCode(raw),
        qr: await QRCode.toString(uri, { type: "svg", margin: 1, errorCorrectionLevel: "M" }),
      });
    });

    api.get("/api/apps/:id/links/:linkId", async (req, reply) => {
      const ctx = await context(req, reply);
      if (!ctx) return;
      const link = ownLink(req, reply, ctx);
      if (!link) return;
      if (expireIfDue(link)) await recordExpired(link);
      reply.header("Cache-Control", "no-store");
      return { linkId: link.id, display: displayLinkId(link.id), status: link.status, expiresAt: link.expiresAt, grant: grantView(link, true) };
    });

    api.get("/api/apps/:id/links/:linkId/documents", async (req, reply) => {
      const ctx = await context(req, reply);
      if (!ctx) return;
      const link = ownLink(req, reply, ctx);
      if (!link) return;
      if (expireIfDue(link)) await recordExpired(link);
      if (!isActive(link)) return reply.code(403).send({ error: "This link isn't approved, or its time is up", status: link.status });
      const q = z.object({
        since: z.coerce.number().int().min(0).default(0),
        limit: z.coerce.number().int().min(1).max(500).default(500),
      }).safeParse(req.query);
      if (!q.success) return reply.code(400).send({ error: "since is a number from a previous cursor, limit is 1-500" });
      const user = await getAppUser(ctx.app.id, link.grant!.appUserId);
      if (!user || user.blocked) {
        finish(link, "revoked");
        return reply.code(403).send({ error: "The app user who approved this no longer exists or is blocked", status: link.status });
      }
      link.grant!.lastReadAt = new Date();
      reply.header("Cache-Control", "no-store");
      return changesSince(ctx.app, user, q.data.since, q.data.limit);
    });

    api.post("/api/apps/:id/links/:linkId/end", async (req, reply) => {
      const ctx = await context(req, reply);
      if (!ctx) return;
      const link = ownLink(req, reply, ctx);
      if (!link) return;
      if (link.status === "approved" || link.status === "waiting") {
        const wasGrant = link.status === "approved";
        finish(link, "ended");
        if (wasGrant) {
          await record({ kind: "app.link_ended", target: ctx.app.name, ip: req.ip, actor: actorOf(req),
            message: `${ctx.p.email} closed the encrypted data viewer for app ${ctx.app.name}` });
        }
      }
      return { ok: true, status: link.status };
    });
  });
}

// ======================= phone =======================

async function registerPhoneLinks(app: FastifyInstance) {
  app.register(async (data) => {
    data.addHook("onSend", async (_req, reply) => {
      for (const [k, v] of Object.entries(CORS)) reply.header(k, v);
      reply.header("Cache-Control", "no-store");
    });
    data.addHook("preHandler", requireAppUser);

    /** A link for this app, by the id from the QR code or typed by hand. */
    async function findLink(req: FastifyRequest, reply: FastifyReply): Promise<Link | null> {
      if (linkThrottle.blocked(req.ip)) {
        await reply.code(429).send({ error: "Too many unknown link codes, try again in 15 minutes" });
        return null;
      }
      const { linkId } = z.object({ linkId: z.string() }).parse(req.params);
      const id = normalizeLinkId(linkId);
      const link = id ? getLink(id) : null;
      if (link && expireIfDue(link)) await recordExpired(link);
      if (!link || link.appId !== req.appRecord!.id) {
        linkThrottle.fail(req.ip);
        await reply.code(404).send({ error: "No link with that code for this app" });
        return null;
      }
      return link;
    }

    /** Only a waiting request can be approved or denied. */
    async function waiting(link: Link, reply: FastifyReply): Promise<boolean> {
      if (link.status === "waiting") return true;
      const why = link.status === "expired" ? "This link expired: make a new one in the browser"
        : link.status === "approved" ? "This link was already approved" : "This link can't be used any more";
      await reply.code(link.status === "expired" ? 410 : 409).send({ error: why, status: link.status });
      return false;
    }

    data.get("/data/v1/:app/links/:linkId", async (req, reply) => {
      const link = await findLink(req, reply);
      if (!link) return;
      if (link.status !== "waiting") {
        if (link.grant?.appUserId !== req.appUser!.id) return reply.code(link.status === "expired" ? 410 : 409).send({ error: "This link can't be used any more", status: link.status });
        return { ...requestView(link), grant: grantView(link, false) };
      }
      return requestView(link);
    });

    data.post("/data/v1/:app/links/:linkId/approve", async (req, reply) => {
      const link = await findLink(req, reply);
      if (!link || !(await waiting(link, reply))) return;
      const body = z.object({
        ephemeralPublicKey: z.string().max(200),
        sealedKey: z.string().max(8192),
        scope: z.enum(SCOPES).default("read"),
        expiresIn: z.number().int().min(GRANT_MIN_SECONDS).max(GRANT_MAX_SECONDS).default(GRANT_DEFAULT_SECONDS),
      }).safeParse(req.body);
      if (!body.success) {
        return reply.code(400).send({ error: `Send ephemeralPublicKey, sealedKey, scope "read" and expiresIn (${GRANT_MIN_SECONDS}-${GRANT_MAX_SECONDS} seconds)` });
      }
      const ephemeral = validPublicKey(body.data.ephemeralPublicKey);
      if (!ephemeral) return reply.code(400).send({ error: "ephemeralPublicKey is a P-256 public key: 65 bytes, uncompressed, in base64" });
      const sealed = decodeBase64(body.data.sealedKey);
      if (!sealed || sealed.length < 12 + 16 + 1) return reply.code(400).send({ error: "sealedKey is base64 of nonce (12 bytes) ‖ ciphertext ‖ tag (16 bytes)" });
      const user = req.appUser!;
      const grant = approve(link, {
        appUserId: user.id, appUserLabel: user.label, scope: body.data.scope,
        ephemeralPublicKey: ephemeral.toString("base64"), sealedKey: sealed.toString("base64"),
      }, body.data.expiresIn);
      await record({ kind: "app.link_approved", target: link.appName, ip: req.ip, actor: phoneActor(user),
        message: `${userName(user)} of app ${link.appName} let ${link.account.email} read its encrypted data for ${minutes(body.data.expiresIn)}` });
      return { ok: true, linkId: link.id, scope: grant.scope, expiresAt: grant.expiresAt };
    });

    data.post("/data/v1/:app/links/:linkId/deny", async (req, reply) => {
      const link = await findLink(req, reply);
      if (!link || !(await waiting(link, reply))) return;
      finish(link, "denied");
      await record({ kind: "app.link_denied", target: link.appName, ip: req.ip, actor: phoneActor(req.appUser!),
        message: `${userName(req.appUser!)} of app ${link.appName} declined ${link.account.email}'s request to view its encrypted data` });
      return { ok: true };
    });

    data.get("/data/v1/:app/links", async (req) => {
      const user = req.appUser!;
      const mine = allLinks().filter((l) => l.appId === req.appRecord!.id && l.grant?.appUserId === user.id && isActive(l));
      return {
        links: mine.map((l) => ({
          linkId: l.id, display: displayLinkId(l.id), scope: l.grant!.scope, requestedBy: { name: l.account.name, email: l.account.email },
          browser: l.userAgent, ip: l.ip, approvedAt: l.grant!.approvedAt, expiresAt: l.grant!.expiresAt, lastReadAt: l.grant!.lastReadAt,
        })),
      };
    });

    data.delete("/data/v1/:app/links/:linkId", async (req, reply) => {
      const link = await findLink(req, reply);
      if (!link) return;
      if (link.grant?.appUserId !== req.appUser!.id) return reply.code(404).send({ error: "No link with that code for this app" });
      if (link.status === "approved") {
        finish(link, "revoked");
        await record({ kind: "app.link_revoked", level: "warn", target: link.appName, ip: req.ip, actor: phoneActor(req.appUser!),
          message: `${userName(req.appUser!)} of app ${link.appName} ended ${link.account.email}'s read access to its encrypted data` });
      }
      return { ok: true, status: link.status };
    });
  });
}

/** Logging out ends every link of that browser session. */
export async function endLinksOfSession(sessionHash: string, reason: string): Promise<void> {
  for (const link of linksOfSession(sessionHash)) {
    if (link.status !== "approved" && link.status !== "waiting") continue;
    const wasGrant = link.status === "approved";
    finish(link, "ended");
    if (wasGrant) {
      await record({ kind: "app.link_ended", target: link.appName, actor: { id: link.account.id, label: link.account.email },
        message: `Read access to app ${link.appName}'s encrypted data for ${link.account.email} ended: ${reason}` });
    }
  }
}

/** Every 15 seconds: expire links and grants, and end grants whose browser session is gone. */
export function startLinkSweeper(log: FastifyBaseLogger): () => void {
  const tick = async () => {
    for (const link of sweep()) await recordExpired(link);
    const active = allLinks().filter((l) => l.status === "approved");
    if (!active.length) return;
    const { rows } = await meta.query("SELECT id_hash FROM sessions WHERE id_hash = ANY($1) AND expires_at > now()", [[...new Set(active.map((l) => l.sessionHash))]]);
    const alive = new Set(rows.map((r) => r.id_hash as string));
    for (const hash of new Set(active.map((l) => l.sessionHash))) {
      if (!alive.has(hash)) await endLinksOfSession(hash, "the browser was logged out");
    }
  };
  const timer = setInterval(() => void tick().catch((err) => log.error({ err }, "link sweep failed")), 15_000);
  return () => clearInterval(timer);
}

export async function registerLinkRoutes(app: FastifyInstance) {
  await registerDashboardLinks(app);
  await registerPhoneLinks(app);
}

