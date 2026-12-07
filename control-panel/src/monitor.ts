import type { FastifyBaseLogger } from "fastify";
import { config } from "./config.js";
import { decrypt } from "./crypto.js";
import { engines } from "./engines/index.js";
import { pruneSessions } from "./accounts.js";
import { type HealthState, nextHealth, pruneActivity, record } from "./activity.js";
import { type DatabaseRecord, latencySummaries, listDatabases, pruneChecks, recordCheck } from "./meta.js";

export interface CheckResult {
  ok: boolean;
  latencyMs: number | null;
  error: string | null;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

export async function checkDatabase(db: DatabaseRecord): Promise<CheckResult> {
  const engine = engines[db.engine];
  let result: CheckResult;
  try {
    const ms = await withTimeout(engine.ping(db, decrypt(db.passwordEnc), config.checkTimeoutMs), config.checkTimeoutMs + 1000);
    result = { ok: true, latencyMs: Math.round(ms * 100) / 100, error: null };
  } catch (err) {
    result = { ok: false, latencyMs: null, error: err instanceof Error ? err.message : String(err) };
    await engine.forget(db.id); // reconnect from scratch next time
  }
  await recordCheck(db.id, result.ok, result.latencyMs, result.error);
  await noteHealth(db, result);
  return result;
}

// ---------- down / recovered events for the Activity page (and alerts later) ----------

const health = new Map<string, HealthState>();
const engineLabel = { postgres: "PostgreSQL", mongo: "MongoDB", redis: "Redis" } as const;

/** After a restart, carry on from the last stored check so a database that was down isn't reported twice. */
export async function loadHealth(): Promise<void> {
  for (const [id, s] of await latencySummaries()) {
    if (s.lastOk === false) health.set(id, { failures: 1, down: true });
  }
}

export function forgetHealth(dbId: string) {
  health.delete(dbId);
}

async function noteHealth(db: DatabaseRecord, result: CheckResult) {
  const { state, event } = nextHealth(health.get(db.id) ?? { failures: 0, down: false }, result.ok);
  health.set(db.id, state);
  if (event === "down") {
    await record({
      kind: "database.down", level: "error", target: db.name,
      message: `${db.name} (${engineLabel[db.engine]}) is not responding: ${result.error}`,
      details: { engine: db.engine, failedChecks: state.failures },
    });
  } else if (event === "recovered") {
    await record({
      kind: "database.recovered", level: "info", target: db.name,
      message: `${db.name} (${engineLabel[db.engine]}) is responding again (${result.latencyMs} ms)`,
      details: { engine: db.engine },
    });
  }
}

export function startMonitor(log: FastifyBaseLogger): () => void {
  let running = false;

  const tick = async () => {
    if (running) return; // previous round still in progress
    running = true;
    try {
      const dbs = (await listDatabases()).filter((db) => !db.pausedAt); // a paused database refuses logins on purpose
      const results = await Promise.allSettled(dbs.map(checkDatabase));
      results.forEach((r, i) => {
        if (r.status === "rejected") log.error({ err: r.reason, db: dbs[i].name }, "check failed to record");
        else if (!r.value.ok) log.warn({ db: dbs[i].name, engine: dbs[i].engine, error: r.value.error }, "database check failed");
      });
    } catch (err) {
      log.error({ err }, "monitor tick failed");
    } finally {
      running = false;
    }
  };

  const prune = () => {
    pruneChecks(config.retentionDays)
      .then((n) => n && log.info({ removed: n }, "pruned old latency checks"))
      .catch((err) => log.error({ err }, "prune failed"));
    pruneSessions().catch((err) => log.error({ err }, "session prune failed"));
    pruneActivity(config.activityRetentionDays)
      .then((n) => n && log.info({ removed: n }, "pruned old activity"))
      .catch((err) => log.error({ err }, "activity prune failed"));
  };

  void tick();
  void prune();
  const checkTimer = setInterval(tick, config.checkIntervalSeconds * 1000);
  const pruneTimer = setInterval(prune, 60 * 60 * 1000);
  return () => {
    clearInterval(checkTimer);
    clearInterval(pruneTimer);
  };
}
