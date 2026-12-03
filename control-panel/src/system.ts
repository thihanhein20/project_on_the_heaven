import { readFile, statfs } from "node:fs/promises";
import os from "node:os";
import type { FastifyBaseLogger } from "fastify";
import { type Level, record, type UsageLevel, usageLevel } from "./activity.js";
import { config } from "./config.js";
import { engines } from "./engines/index.js";
import { redisMemory } from "./engines/redis.js";
import { listBuckets, listDatabases } from "./meta.js";
import { usage } from "./storage.js";

/**
 * Server resources and how much space each database and bucket takes.
 * Measuring sizes walks every bucket and asks every database, so it runs every few minutes
 * and the dashboard reads the cached result.
 */
export interface SizeEntry {
  id: string;
  name: string;
  engine: string;
  bytes: number | null;
  items?: number;
  approximate?: boolean;
  error?: string;
}

export interface SystemSnapshot {
  measuredAt: Date;
  disk: { totalBytes: number; usedBytes: number; freeBytes: number; usedPct: number; level: UsageLevel } | null;
  memory: { totalBytes: number; availableBytes: number; usedPct: number; swapTotalBytes: number; swapUsedBytes: number };
  load: number[];
  cpus: number;
  uptimeSeconds: number;
  redis: { usedBytes: number; maxBytes: number; usedPct: number | null; level: UsageLevel } | null;
  databases: SizeEntry[];
  buckets: { name: string; bytes: number; files: number }[];
}

let snapshot: SystemSnapshot | null = null;
let measuring: Promise<SystemSnapshot> | null = null;

const pct = (used: number, total: number) => (total > 0 ? Math.round((used / total) * 1000) / 10 : 0);

async function disk(): Promise<SystemSnapshot["disk"]> {
  try {
    // The file storage volume lives on the server's disk, like the database volumes.
    const s = await statfs(config.storage.root);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    const used = total - s.bfree * s.bsize;
    const usedPct = pct(used, used + free); // like `df`: space reserved for root doesn't count as free
    return { totalBytes: total, usedBytes: used, freeBytes: free, usedPct, level: usageLevel(usedPct) };
  } catch {
    return null;
  }
}

/** /proc/meminfo shows the whole server's memory, also from inside a container. */
async function memory(): Promise<SystemSnapshot["memory"]> {
  let info = "";
  try { info = await readFile("/proc/meminfo", "utf8"); } catch { /* not Linux: fall back to os */ }
  const kb = (k: string) => {
    const m = new RegExp(`^${k}:\\s+(\\d+) kB`, "m").exec(info);
    return m ? Number(m[1]) * 1024 : null;
  };
  const total = kb("MemTotal") ?? os.totalmem();
  const available = kb("MemAvailable") ?? os.freemem();
  const swapTotal = kb("SwapTotal") ?? 0;
  return {
    totalBytes: total,
    availableBytes: available,
    usedPct: pct(total - available, total),
    swapTotalBytes: swapTotal,
    swapUsedBytes: swapTotal - (kb("SwapFree") ?? swapTotal),
  };
}

async function redis(): Promise<SystemSnapshot["redis"]> {
  try {
    const m = await redisMemory();
    const usedPct = m.maxBytes > 0 ? pct(m.usedBytes, m.maxBytes) : null;
    return { ...m, usedPct, level: usedPct === null ? "ok" : usageLevel(usedPct, 80, 95) };
  } catch {
    return null;
  }
}

export async function measure(): Promise<SystemSnapshot> {
  const [dbs, buckets, d, mem, r] = await Promise.all([listDatabases(), listBuckets(), disk(), memory(), redis()]);
  const sizes = await Promise.all(
    dbs.map(async (db): Promise<SizeEntry> => {
      const base = { id: db.id, name: db.name, engine: db.engine };
      try {
        return { ...base, ...(await engines[db.engine].size(db.name)) };
      } catch (err) {
        return { ...base, bytes: null, error: (err as Error).message };
      }
    }),
  );
  const bucketSizes = await Promise.all(buckets.map(async (b) => ({ name: b.name, ...(await usage(b.name)) })));
  return {
    measuredAt: new Date(),
    disk: d,
    memory: mem,
    load: os.loadavg().map((v) => Math.round(v * 100) / 100),
    cpus: os.cpus().length,
    uptimeSeconds: Math.round(os.uptime()),
    redis: r,
    databases: sizes.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)),
    buckets: bucketSizes.sort((a, b) => b.bytes - a.bytes),
  };
}

// ---------- warnings when something is filling up ----------

const levels = new Map<string, UsageLevel>();

const WORDING: Record<string, { name: string; fix: string }> = {
  disk: { name: "Server disk", fix: "Delete old files or backups, or add a DigitalOcean Volume." },
  redis: { name: "Redis memory", fix: "New writes fail when it is full. Delete keys, add expiry times, or raise REDIS_MAXMEMORY." },
};

async function noteLevel(what: "disk" | "redis", level: UsageLevel, usedPct: number, detail: string) {
  const prev = levels.get(what);
  levels.set(what, level);
  if (prev === undefined ? level === "ok" : prev === level) return;
  const w = WORDING[what];
  const rank = { ok: 0, warn: 1, critical: 2 };
  const worse = prev === undefined || rank[level] > rank[prev];
  const lvl: Level = level === "critical" ? "error" : level === "warn" ? "warn" : "info";
  const message = level === "ok"
    ? `${w.name} is back to normal (${usedPct}% used)`
    : `${w.name} is ${usedPct}% full${worse ? "" : " (going down)"}. ${w.fix}`;
  await record({ kind: `server.${what}`, level: lvl, message, details: { usedPct, level, detail } });
}

async function refresh(): Promise<SystemSnapshot> {
  const s = await measure();
  snapshot = s;
  if (s.disk) await noteLevel("disk", s.disk.level, s.disk.usedPct, `${s.disk.freeBytes} bytes free`);
  if (s.redis?.usedPct != null) await noteLevel("redis", s.redis.level, s.redis.usedPct, `${s.redis.usedBytes} of ${s.redis.maxBytes} bytes`);
  return s;
}

/** Latest measurement; measures now if there is none yet or `maxAgeMs` has passed. */
export async function getSnapshot(maxAgeMs = Infinity): Promise<SystemSnapshot> {
  if (snapshot && Date.now() - snapshot.measuredAt.getTime() <= maxAgeMs) return snapshot;
  measuring ??= refresh().finally(() => (measuring = null));
  return measuring;
}

export function cachedSnapshot(): SystemSnapshot | null {
  return snapshot;
}

export function startSystemMonitor(log: FastifyBaseLogger, intervalMs = config.sizeIntervalSeconds * 1000): () => void {
  const tick = () => void getSnapshot(0).catch((err) => log.error({ err }, "measuring server usage failed"));
  tick();
  const timer = setInterval(tick, intervalMs);
  return () => clearInterval(timer);
}
