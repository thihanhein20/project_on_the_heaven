import type { FastifyBaseLogger } from "fastify";
import { config } from "./config.js";
import { decrypt } from "./crypto.js";
import { engines } from "./engines/index.js";
import { type DatabaseRecord, listDatabases, pruneChecks, recordCheck } from "./meta.js";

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
  return result;
}

export function startMonitor(log: FastifyBaseLogger): () => void {
  let running = false;

  const tick = async () => {
    if (running) return; // previous round still in progress
    running = true;
    try {
      const dbs = await listDatabases();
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

  const prune = () =>
    pruneChecks(config.retentionDays)
      .then((n) => n && log.info({ removed: n }, "pruned old latency checks"))
      .catch((err) => log.error({ err }, "prune failed"));

  void tick();
  void prune();
  const checkTimer = setInterval(tick, config.checkIntervalSeconds * 1000);
  const pruneTimer = setInterval(prune, 60 * 60 * 1000);
  return () => {
    clearInterval(checkTimer);
    clearInterval(pruneTimer);
  };
}
