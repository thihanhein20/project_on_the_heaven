import type { FastifyBaseLogger } from "fastify";
import { meta } from "./meta.js";

/**
 * Activity history: what happened on this server, kept in Heaven's own database so it
 * survives restarts and deploys (container logs don't). Shown on the dashboard's Activity page.
 * Everything recorded here is also written to the container log.
 */
export type Level = "info" | "warn" | "error";

export interface ActivityInput {
  kind: string;
  level?: Level;
  message: string;
  target?: string | null;
  ip?: string | null;
  details?: Record<string, unknown> | null;
  /** The account (or "server key") that did it. */
  actor?: { id: string | null; label: string } | null;
}

export interface ActivityItem {
  id: number;
  at: Date;
  level: Level;
  kind: string;
  message: string;
  target: string | null;
  ip: string | null;
  details: Record<string, unknown> | null;
  actor: string | null;
}

let log: FastifyBaseLogger | null = null;
export function setActivityLogger(l: FastifyBaseLogger) {
  log = l;
}

export async function migrateActivity(): Promise<void> {
  await meta.query(`
    CREATE TABLE IF NOT EXISTS activity (
      id      bigserial PRIMARY KEY,
      at      timestamptz NOT NULL DEFAULT now(),
      level   text NOT NULL CHECK (level IN ('info', 'warn', 'error')),
      kind    text NOT NULL,
      message text NOT NULL,
      target  text,
      ip      text,
      details jsonb
    );
    CREATE INDEX IF NOT EXISTS activity_at ON activity (at DESC);
    ALTER TABLE activity ADD COLUMN IF NOT EXISTS actor_id uuid;
    ALTER TABLE activity ADD COLUMN IF NOT EXISTS actor text;
  `);
}

/** Records an event. Never throws: a full disk or a database hiccup must not break the action itself. */
export async function record(e: ActivityInput): Promise<void> {
  const level = e.level ?? "info";
  log?.[level]({ kind: e.kind, target: e.target ?? undefined, ip: e.ip ?? undefined, actor: e.actor?.label, ...(e.details ?? {}) }, e.message);
  try {
    await meta.query(
      "INSERT INTO activity (level, kind, message, target, ip, details, actor_id, actor) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [level, e.kind, e.message.slice(0, 1000), e.target ?? null, e.ip ?? null, e.details ? JSON.stringify(e.details) : null,
        e.actor?.id ?? null, e.actor?.label ?? null],
    );
  } catch (err) {
    log?.error({ err, kind: e.kind }, "could not save activity");
  }
}

export interface ActivityQuery {
  limit: number;
  /** Only items older than this id (for "Load more"). */
  before?: number;
  /** "problems" = warnings and errors only. */
  filter?: "all" | "problems";
  kindPrefix?: string;
  /** Limited roles only see events about their own databases/buckets, and their own actions. */
  scope?: { userId: string | null; targets: string[] };
}

export async function listActivity(q: ActivityQuery): Promise<{ items: ActivityItem[]; more: boolean }> {
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.before) where.push(`id < $${args.push(q.before)}`);
  if (q.filter === "problems") where.push(`level IN ('warn', 'error')`);
  if (q.scope) where.push(`(target = ANY($${args.push(q.scope.targets)}) OR actor_id = $${args.push(q.scope.userId)})`);
  if (q.kindPrefix) where.push(`kind LIKE $${args.push(q.kindPrefix.replace(/[\\%_]/g, "\\$&") + "%")}`);
  const { rows } = await meta.query(
    `SELECT id, at, level, kind, message, target, ip, details, actor FROM activity
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY id DESC LIMIT $${args.push(q.limit + 1)}`,
    args,
  );
  const items = rows.slice(0, q.limit).map((r) => ({ ...r, id: Number(r.id) }));
  return { items, more: rows.length > q.limit };
}

export async function lastActivity(kindPrefix: string): Promise<ActivityItem | null> {
  const { items } = await listActivity({ limit: 1, kindPrefix });
  return items[0] ?? null;
}

export async function pruneActivity(retentionDays: number): Promise<number> {
  const { rowCount } = await meta.query("DELETE FROM activity WHERE at < now() - make_interval(days => $1)", [retentionDays]);
  return rowCount ?? 0;
}

// ---------- turning measurements into events without repeating them every check ----------

export interface HealthState {
  failures: number;
  down: boolean;
}

/**
 * Database health: "down" after `threshold` failed checks in a row (one slow answer isn't an outage),
 * "recovered" on the first success after that. Returns the event to record, if any.
 */
export function nextHealth(state: HealthState, ok: boolean, threshold = 2): { state: HealthState; event: "down" | "recovered" | null } {
  if (ok) return { state: { failures: 0, down: false }, event: state.down ? "recovered" : null };
  const failures = state.failures + 1;
  if (!state.down && failures >= threshold) return { state: { failures, down: true }, event: "down" };
  return { state: { failures, down: state.down }, event: null };
}

export type UsageLevel = "ok" | "warn" | "critical";

export function usageLevel(pct: number, warnAt = 85, criticalAt = 95): UsageLevel {
  return pct >= criticalAt ? "critical" : pct >= warnAt ? "warn" : "ok";
}
