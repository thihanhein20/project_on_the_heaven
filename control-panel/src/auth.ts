import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { safeEqual, sign, verify } from "./crypto.js";

export const SESSION_COOKIE = "heaven_session";
const SESSION_HOURS = 12;

// Simple in-memory login throttle: 5 failures per IP per 15 minutes.
const failures = new Map<string, { count: number; resetAt: number }>();
const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;

export function loginBlocked(ip: string): boolean {
  const f = failures.get(ip);
  if (!f || f.resetAt < Date.now()) return false;
  return f.count >= MAX_FAILURES;
}

export function noteLoginFailure(ip: string): void {
  const f = failures.get(ip);
  if (!f || f.resetAt < Date.now()) failures.set(ip, { count: 1, resetAt: Date.now() + WINDOW_MS });
  else f.count++;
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
  if (!isAuthenticated(req)) return reply.code(401).send({ error: "Not logged in" });
}
