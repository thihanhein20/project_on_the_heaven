import type { FastifyReply, FastifyRequest } from "fastify";
import { record } from "./activity.js";
import { config } from "./config.js";
import { safeEqual, sign, verify } from "./crypto.js";

export const SESSION_COOKIE = "heaven_session";
const SESSION_HOURS = 12;

/** In-memory throttle: at most `max` failures per IP per window, then that IP is blocked until it ends. */
export class Throttle {
  private failures = new Map<string, { count: number; resetAt: number }>();
  constructor(readonly max: number, readonly windowMs: number) {}

  blocked(ip: string): boolean {
    const f = this.failures.get(ip);
    return !!f && f.resetAt >= Date.now() && f.count >= this.max;
  }

  /** Counts a failure; returns true when this one blocks the IP. */
  fail(ip: string): boolean {
    const now = Date.now();
    if (this.failures.size > 10_000) for (const [k, v] of this.failures) if (v.resetAt < now) this.failures.delete(k);
    const f = this.failures.get(ip);
    if (!f || f.resetAt < now) this.failures.set(ip, { count: 1, resetAt: now + this.windowMs });
    else f.count++;
    return this.failures.get(ip)!.count === this.max;
  }
}

const WINDOW_MS = 15 * 60 * 1000;
/** Admin password (login form and API): 5 wrong tries per 15 minutes. */
const adminThrottle = new Throttle(5, WINDOW_MS);
/** Bucket API keys are long random strings, so an app with a mistyped key gets more room. */
const keyThrottle = new Throttle(30, WINDOW_MS);

export const loginBlocked = (ip: string) => adminThrottle.blocked(ip);
export const keyBlocked = (ip: string) => keyThrottle.blocked(ip);

/** Records a wrong admin password or bucket key in the Activity history (and counts it). */
export async function recordLoginFailure(ip: string, via: "dashboard" | "API" | "storage"): Promise<void> {
  const throttle = via === "storage" ? keyThrottle : adminThrottle;
  const blocked = throttle.fail(ip);
  await record({
    kind: blocked ? "auth.blocked" : "auth.login_failed", level: "warn", ip,
    message: blocked
      ? `${throttle.max} wrong ${via === "storage" ? "bucket keys" : "admin passwords"} in a row: this address is blocked for ${WINDOW_MS / 60000} minutes`
      : via === "storage" ? "Wrong bucket API key" : via === "API" ? "Wrong admin password (API request)" : "Wrong admin password on the login page",
  });
}

export function checkPassword(password: string): boolean {
  return safeEqual(password, config.adminPassword);
}

export function issueSession(reply: FastifyReply): void {
  const expires = Date.now() + SESSION_HOURS * 3600 * 1000;
  reply.setCookie(SESSION_COOKIE, sign(String(expires)), {
    path: "/",
    httpOnly: true,
    sameSite: "strict",
    secure: config.cookieSecure,
    expires: new Date(expires),
  });
}

export function isAuthenticated(req: FastifyRequest): boolean {
  // Scripts can use "Authorization: Bearer <ADMIN_PASSWORD>".
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return checkPassword(header.slice(7));

  const raw = req.cookies[SESSION_COOKIE];
  if (!raw) return false;
  const value = verify(raw);
  return value !== null && Number(value) > Date.now();
}

export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  // Scripts using the admin password as a Bearer token get the same brute-force limit as the login form.
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    if (loginBlocked(req.ip)) return reply.code(429).send({ error: "Too many attempts, try again in 15 minutes" });
    if (checkPassword(header.slice(7))) return;
    await recordLoginFailure(req.ip, "API");
    return reply.code(401).send({ error: "Not logged in" });
  }
  if (!isAuthenticated(req)) return reply.code(401).send({ error: "Not logged in" });
}
