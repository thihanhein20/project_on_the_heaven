import type { FastifyReply, FastifyRequest } from "fastify";
import {
  can, getSettings, loadPrincipal, type Permission, type Principal, serverKeyPrincipal, sessionUser, SESSION_HOURS,
} from "./accounts.js";
import { record } from "./activity.js";
import { config } from "./config.js";
import { safeEqual, sign, verify } from "./crypto.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by requireAuth: who is making this request. */
    principal?: Principal;
    /** Set when this request's session was just ended for inactivity. */
    sessionEnded?: "idle";
  }
}

export const SESSION_COOKIE = "heaven_session";

/** In-memory throttle: at most `max` failures per key per window, then that key is blocked until it ends. */
export class Throttle {
  private failures = new Map<string, { count: number; resetAt: number }>();
  constructor(readonly max: number, readonly windowMs: number) {}

  blocked(key: string): boolean {
    const f = this.failures.get(key);
    return !!f && f.resetAt >= Date.now() && f.count >= this.max;
  }

  /** Counts a failure; returns true when this one blocks the key. */
  fail(key: string): boolean {
    const now = Date.now();
    if (this.failures.size > 10_000) for (const [k, v] of this.failures) if (v.resetAt < now) this.failures.delete(k);
    const f = this.failures.get(key);
    if (!f || f.resetAt < now) this.failures.set(key, { count: 1, resetAt: now + this.windowMs });
    else f.count++;
    return this.failures.get(key)!.count === this.max;
  }

  clear(key: string): void {
    this.failures.delete(key);
  }
}

const WINDOW_MS = 15 * 60 * 1000;
/** Wrong passwords or 2FA codes from one address: 5 per 15 minutes. */
const adminThrottle = new Throttle(5, WINDOW_MS);
/** Wrong passwords for one account from anywhere: 10 per 15 minutes (guessing from many addresses). */
export const accountThrottle = new Throttle(10, WINDOW_MS);
/** Bucket API keys are long random strings, so an app with a mistyped key gets more room. */
const keyThrottle = new Throttle(30, WINDOW_MS);

export const loginBlocked = (ip: string) => adminThrottle.blocked(ip);
export const keyBlocked = (ip: string) => keyThrottle.blocked(ip);

export type FailureKind = "dashboard" | "2fa" | "API" | "storage";

/** Counts a wrong password, code or key, and records it in the Activity history. */
export async function recordLoginFailure(ip: string, via: FailureKind, account?: string): Promise<void> {
  const throttle = via === "storage" ? keyThrottle : adminThrottle;
  const blocked = throttle.fail(ip);
  if (account) accountThrottle.fail(account);
  const what = { dashboard: "Wrong email or password", "2fa": "Wrong 2FA code", API: "Wrong admin password (API request)", storage: "Wrong bucket API key" }[via];
  await record({
    kind: blocked ? "auth.blocked" : "auth.login_failed", level: "warn", ip,
    message: blocked
      ? `${throttle.max} wrong ${via === "storage" ? "bucket keys" : "passwords or codes"} in a row: this address is blocked for ${WINDOW_MS / 60000} minutes`
      : `${what}${account ? ` for ${account}` : ""}`,
    details: account ? { account } : null,
  });
}

export function clearLoginFailures(ip: string, account: string) {
  adminThrottle.clear(ip);
  accountThrottle.clear(account);
}

/** "Authorization: Bearer <ADMIN_PASSWORD>" is the server key used by scripts. */
export function isServerKey(token: string): boolean {
  return safeEqual(token, config.adminPassword);
}

export function setSessionCookie(reply: FastifyReply, token: string, expires: Date): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/", httpOnly: true, sameSite: "strict", secure: config.cookieSecure, expires,
  });
}

/** Milliseconds since the person last clicked or typed, sent by the dashboard with every request. */
function reportedIdleMs(req: FastifyRequest): number {
  const raw = Number(req.headers["x-heaven-idle"]);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** The logged-in account behind this request's cookie, if any. Does not apply 2FA / password gates. */
export async function principalFromCookie(req: FastifyRequest): Promise<Principal | null> {
  const token = req.cookies[SESSION_COOKIE];
  if (!token) return null;
  const s = await sessionUser(token, reportedIdleMs(req));
  if (!s) return null;
  if ("ended" in s) {
    req.sessionEnded = "idle";
    const { idleMinutes } = await getSettings();
    const p = await loadPrincipal(s.userId);
    await record({ kind: "auth.idle_logout", message: `Logged out after ${idleMinutes} minutes without activity`, ip: req.ip,
      actor: p ? { id: p.userId, label: p.email } : null });
    return null;
  }
  return loadPrincipal(s.userId);
}

/** Who is calling (cookie or server key), or null. Used where logging in is optional (file downloads). */
export async function optionalPrincipal(req: FastifyRequest): Promise<Principal | null> {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ") && isServerKey(header.slice(7))) return serverKeyPrincipal();
  return principalFromCookie(req);
}

/**
 * Accounts that must still change their temporary password, or set up 2FA when it is required,
 * may only use their own profile endpoints until they have.
 */
export async function blockedReason(p: Principal): Promise<"change_password" | "setup_2fa" | null> {
  if (p.kind !== "user") return null;
  if (p.mustChangePassword) return "change_password";
  if (!p.totpEnabled && (await getSettings()).require2fa) return "setup_2fa";
  return null;
}

export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    // Scripts using the server key get the same brute-force limit as the login form.
    if (loginBlocked(req.ip)) return reply.code(429).send({ error: "Too many attempts, try again in 15 minutes" });
    if (isServerKey(header.slice(7))) {
      req.principal = serverKeyPrincipal();
      return;
    }
    await recordLoginFailure(req.ip, "API");
    return reply.code(401).send({ error: "Not logged in" });
  }
  const p = await principalFromCookie(req);
  if (!p) return reply.code(401).send(notLoggedIn(req));
  req.principal = p;
  const gate = await blockedReason(p);
  if (gate && !req.url.startsWith("/api/me")) {
    return reply.code(403).send({
      error: gate === "change_password" ? "Choose a new password first" : "Set up two-factor login first",
      gate,
    });
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * True for a browser request that would change something with the login cookie but was started by another
 * page. The cookie is SameSite=Strict, so other websites never send it, but pages on sibling subdomains
 * (blog.example.com next to heaven.example.com) count as the same site and would. Only the dashboard's own
 * pages may use the cookie to change things. Requests with an Authorization header (server key, bucket
 * keys) and clients that aren't browsers (scripts, mobile apps: no Origin / Sec-Fetch-Site) are not affected.
 */
export function crossSiteCookieRequest(req: FastifyRequest): boolean {
  if (SAFE_METHODS.has(req.method)) return false;
  if (req.headers.authorization) return false;
  if (!req.headers.cookie?.includes(`${SESSION_COOKIE}=`)) return false;
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string") return site !== "same-origin" && site !== "none";
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host !== req.host;
  } catch {
    return true; // "null" (sandboxed pages, some redirects)
  }
}

/** The 401 body; says so when the session just ended for inactivity, so the login page can explain. */
export function notLoggedIn(req: FastifyRequest) {
  return req.sessionEnded === "idle"
    ? { error: "You were logged out because you were away for a while", reason: "idle" }
    : { error: "Not logged in" };
}

/** preHandler: the caller needs this permission (on at least some resource). */
export function need(perm: Permission) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.principal || !can(req.principal, perm)) {
      return reply.code(403).send({ error: "Your role doesn't allow this" });
    }
  };
}

export const forbidden = (reply: FastifyReply) => reply.code(403).send({ error: "Your role doesn't allow this" });

/** For the Activity history: who did it. */
export function actorOf(req: FastifyRequest): { id: string | null; label: string } | null {
  const p = req.principal;
  return p ? { id: p.userId, label: p.kind === "server-key" ? "server key" : p.email } : null;
}

// ---------- signed tickets between "password OK" and "2FA code OK" ----------

const TICKET_MS = 5 * 60 * 1000;

export function issueTicket(userId: string): string {
  return Buffer.from(sign(`2fa:${userId}:${Date.now() + TICKET_MS}`)).toString("base64url");
}

export function readTicket(ticket: string): string | null {
  let raw: string;
  try { raw = Buffer.from(ticket, "base64url").toString("utf8"); } catch { return null; }
  const value = verify(raw);
  if (!value) return null;
  const [kind, userId, exp] = value.split(":");
  return kind === "2fa" && Number(exp) > Date.now() ? userId : null;
}

export { SESSION_HOURS };
