import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { record } from "./activity.js";
import { config } from "./config.js";

/**
 * Request limits, per minute. Every request counts against its IP address; on top of that:
 *  - without a login or key: a lower limit per address (public downloads, docs, the login form, App Data sign-up);
 *  - with the dashboard's login cookie: a limit per browser session (the "device");
 *  - with a key (server key, bucket key): a limit per key.
 * App Data keys have their own per-user limit, set on each app, so they only count against the address.
 * A request is refused (429, with Retry-After) when any of its limits is full, and then counts against none.
 * A made-up key or cookie gets its own counter but still counts against the address, so it doesn't help.
 */
export interface RequestLimits {
  perIp: number;
  anonymousPerIp: number;
  perSession: number;
  perKey: number;
}

const WINDOW_MS = 60_000;

/**
 * Sliding-window counter: the estimate is this minute's count plus the share of last minute's that still
 * overlaps the last 60 seconds. Memory stays at two maps of the keys seen in the last two minutes.
 */
export class SlidingWindow {
  private current = new Map<string, number>();
  private previous = new Map<string, number>();
  private start: number;

  constructor(readonly windowMs = WINDOW_MS, now = Date.now()) {
    this.start = now;
  }

  private roll(now: number): void {
    const elapsed = now - this.start;
    if (elapsed < this.windowMs) return;
    this.previous = elapsed < 2 * this.windowMs ? this.current : new Map();
    this.current = new Map();
    this.start = now - (elapsed % this.windowMs);
  }

  /** Requests in the last window, counting this one. */
  estimate(key: string, now = Date.now()): number {
    this.roll(now);
    const overlap = 1 - (now - this.start) / this.windowMs;
    return Math.floor((this.previous.get(key) ?? 0) * overlap) + (this.current.get(key) ?? 0) + 1;
  }

  add(key: string, now = Date.now()): void {
    this.roll(now);
    this.current.set(key, (this.current.get(key) ?? 0) + 1);
  }

  /** Seconds until the estimate for `key` is back under `max`. */
  retryAfter(key: string, max: number, now = Date.now()): number {
    this.roll(now);
    const prev = this.previous.get(key) ?? 0;
    const curr = this.current.get(key) ?? 0;
    const left = this.windowMs - (now - this.start);
    // Last minute's share shrinks as this one goes on; if that isn't enough, wait for the next window.
    if (prev > 0 && curr < max) {
      // floor(prev * share) + curr + 1 <= max  once  prev * share < max - curr.
      const ms = this.windowMs * (1 - (max - curr) / prev) - (now - this.start) + 1;
      if (ms > 0 && ms <= left) return Math.max(1, Math.ceil(ms / 1000));
    }
    return Math.max(1, Math.ceil(left / 1000));
  }
}

type Kind = "ip" | "anonymous" | "session" | "key";

const MESSAGES: Record<Kind, (max: number) => string> = {
  ip: (max) => `Too many requests from this address: at most ${max} a minute`,
  anonymous: (max) => `Too many requests without logging in from this address: at most ${max} a minute`,
  session: (max) => `Too many requests from this browser: at most ${max} a minute`,
  key: (max) => `Too many requests with this key: at most ${max} a minute`,
};

const DESCRIBE: Record<Kind, string> = {
  ip: "from one address",
  anonymous: "without logging in from one address",
  session: "from one browser session",
  key: "with one key",
};

/** A short, one-way name for a key or cookie, so the counters never hold the secret itself. */
const fingerprint = (secret: string) => createHash("sha256").update(secret).digest("base64url").slice(0, 22);

const SESSION_COOKIE_RE = /(?:^|;\s*)heaven_session=([^;]+)/;

/** What a request counts against: its address, and its browser session or key when it has one. */
export function limitKeys(req: FastifyRequest, limits: RequestLimits): { key: string; kind: Kind; max: number }[] {
  const keys: { key: string; kind: Kind; max: number }[] = [{ key: `ip:${req.ip}`, kind: "ip", max: limits.perIp }];
  const auth = req.headers.authorization;
  const bearer = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const session = req.headers.cookie?.match(SESSION_COOKIE_RE)?.[1];
  if (bearer) {
    // App Data keys are limited per user by each app's own setting.
    if (!req.url.startsWith("/data/")) keys.push({ key: `key:${fingerprint(bearer)}`, kind: "key", max: limits.perKey });
  } else if (session) {
    keys.push({ key: `session:${fingerprint(session)}`, kind: "session", max: limits.perSession });
  } else {
    keys.push({ key: `anon:${req.ip}`, kind: "anonymous", max: limits.anonymousPerIp });
  }
  return keys.filter((k) => k.max > 0);
}

export function defaultLimits(): RequestLimits {
  return config.rateLimits;
}

/** Adds the limits to every request except the health check. */
export function registerRateLimits(app: FastifyInstance, limits: RequestLimits = defaultLimits()): void {
  const window = new SlidingWindow();
  // Say so in Activity once per limit and key per minute, not for every refused request.
  const reported = new Map<string, number>();

  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.url === "/healthz") return;
    const now = Date.now();
    const keys = limitKeys(req, limits);
    const full = keys.find((k) => window.estimate(k.key, now) > k.max);
    if (!full) {
      for (const k of keys) window.add(k.key, now);
      return;
    }
    const wait = window.retryAfter(full.key, full.max, now);
    if ((reported.get(full.key) ?? 0) < now) {
      if (reported.size > 10_000) for (const [k, until] of reported) if (until < now) reported.delete(k);
      reported.set(full.key, now + WINDOW_MS);
      // Not awaited: refusing the request shouldn't wait for the database.
      void record({ kind: "rate_limited", level: "warn", ip: req.ip,
        message: `Refused requests ${DESCRIBE[full.kind]} (over ${full.max} a minute), from ${req.ip}, for about ${wait} seconds`,
        details: { limit: full.kind, max: full.max, path: req.url.split("?")[0].slice(0, 120) } });
    }
    reply.header("Retry-After", String(wait));
    return reply.code(429).send({ error: `${MESSAGES[full.kind](full.max)}. Try again in ${wait} seconds` });
  });
}
