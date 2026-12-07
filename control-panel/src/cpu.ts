import { readFile } from "node:fs/promises";
import os from "node:os";
import type { FastifyBaseLogger } from "fastify";
import { record, type UsageLevel } from "./activity.js";
import { config } from "./config.js";
import { meta } from "./meta.js";

/**
 * CPU use of the whole server. /proc/stat isn't namespaced, so from inside the dashboard's container it
 * counts every process on the machine: the databases, Redis, Docker builds during a deploy, and anything else.
 * A sample every few seconds; each minute's average, peak and steal is stored for the chart.
 */

const SAMPLE_MS = 5000;
/** A minute at this average or more counts as busy. */
export const BUSY_PCT = 90;
/** Minutes in a row at BUSY_PCT before a warning: a deploy or a backup is shorter than this. */
export const BUSY_MINUTES = 10;
/** Minutes in a row under CALM_PCT before the warning is over. */
export const CALM_PCT = 70;
export const CALM_MINUTES = 5;

export interface CpuTimes { total: number; idle: number; steal: number }

/** The "cpu" line of /proc/stat: time spent per state since boot, in ticks. */
export function parseProcStat(text: string): CpuTimes | null {
  const line = text.split("\n").find((l) => /^cpu\s/.test(l));
  if (!line) return null;
  const n = line.trim().split(/\s+/).slice(1).map(Number);
  if (n.length < 4 || n.some((v) => !Number.isFinite(v))) return null;
  // user nice system idle iowait irq softirq steal [guest guest_nice]: guest time is already in user and nice.
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = n;
  return { total: user + nice + system + idle + iowait + irq + softirq + steal, idle: idle + iowait, steal };
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/** Percent busy (and percent taken by other machines on the same host: "steal") between two readings. */
export function cpuBetween(a: CpuTimes, b: CpuTimes): { pct: number; stealPct: number } | null {
  const dt = b.total - a.total;
  if (dt <= 0) return null;
  const clamp = (v: number) => Math.max(0, Math.min(100, round1(v)));
  return { pct: clamp(100 * (1 - (b.idle - a.idle) / dt)), stealPct: clamp((100 * (b.steal - a.steal)) / dt) };
}

async function readTimes(): Promise<CpuTimes | null> {
  try {
    return parseProcStat(await readFile("/proc/stat", "utf8"));
  } catch {
    // Not Linux (a developer's laptop): add up what Node reports per core.
    let total = 0, idle = 0;
    for (const c of os.cpus()) {
      const t = c.times;
      total += t.user + t.nice + t.sys + t.idle + t.irq;
      idle += t.idle;
    }
    return total ? { total, idle, steal: 0 } : null;
  }
}

// ---------- the "busy for a long time" warning ----------

export interface CpuAlertState { busy: number; calm: number; alerting: boolean }

/**
 * Feeds one minute's average. Returns "busy" once when it has stayed high, "calm" once when it's over.
 * Proven in proofs/HeavenProofs/CpuAlert.lean (never early, no flicker, never silent): change both together.
 */
export function nextCpuAlert(state: CpuAlertState, minuteAvg: number): { state: CpuAlertState; event?: "busy" | "calm" } {
  const busy = minuteAvg >= BUSY_PCT ? state.busy + 1 : 0;
  const calm = minuteAvg < CALM_PCT ? state.calm + 1 : 0;
  if (!state.alerting && busy >= BUSY_MINUTES) return { state: { busy, calm, alerting: true }, event: "busy" };
  if (state.alerting && calm >= CALM_MINUTES) return { state: { busy, calm, alerting: false }, event: "calm" };
  return { state: { busy, calm, alerting: state.alerting } };
}

// ---------- the monitor ----------

export interface CpuNow {
  /** The last few seconds. */
  pct: number | null;
  /** The last 5 minutes. */
  avg5m: number | null;
  steal5m: number | null;
  cores: number;
  load: number[];
  level: UsageLevel;
  /** Minutes in a row at BUSY_PCT or more, up to now. */
  busyMinutes: number;
}

let last: CpuTimes | null = null;
let current: { pct: number; stealPct: number } | null = null;
let minute = { start: 0, sum: 0, steal: 0, max: 0, n: 0 };
const recent: { at: number; pct: number; stealPct: number }[] = []; // the last 5 minutes of samples
let alert: CpuAlertState = { busy: 0, calm: 0, alerting: false };

export function cpuNow(): CpuNow {
  const avg = (k: "pct" | "stealPct") => (recent.length ? round1(recent.reduce((s, r) => s + r[k], 0) / recent.length) : null);
  const avg5m = avg("pct");
  return {
    pct: current?.pct ?? null,
    avg5m,
    steal5m: avg("stealPct"),
    cores: os.cpus().length,
    load: os.loadavg().map((v) => Math.round(v * 100) / 100),
    level: alert.alerting ? "critical" : avg5m !== null && avg5m >= CALM_PCT ? "warn" : "ok",
    busyMinutes: alert.busy,
  };
}

async function closeMinute(log: FastifyBaseLogger) {
  const m = minute;
  if (!m.n) return;
  const avg = round1(m.sum / m.n);
  await meta.query(
    "INSERT INTO cpu_usage (at, avg_pct, max_pct, steal_pct) VALUES ($1, $2, $3, $4) ON CONFLICT (at) DO NOTHING",
    [new Date(m.start), avg, m.max, round1(m.steal / m.n)],
  ).catch((err) => log.error({ err }, "saving CPU use failed"));
  const r = nextCpuAlert(alert, avg);
  alert = r.state;
  if (r.event === "busy") {
    await record({
      kind: "server.cpu", level: "warn",
      message: `CPU has been at ${BUSY_PCT}% or more for ${BUSY_MINUTES} minutes. Check the Server page for when it started; a heavy query, a stuck process or a server that is too small are the usual causes.`,
      details: { minutes: alert.busy, avgPct: avg },
    });
  } else if (r.event === "calm") {
    await record({ kind: "server.cpu", level: "info", message: `CPU is back to normal (${avg}% in the last minute)` });
  }
}

async function sample(log: FastifyBaseLogger) {
  const now = await readTimes();
  if (!now) return;
  const u = last ? cpuBetween(last, now) : null;
  last = now;
  if (!u) return;
  current = u;
  const t = Date.now();
  recent.push({ at: t, ...u });
  while (recent.length && recent[0].at < t - 5 * 60_000) recent.shift();
  const start = t - (t % 60_000);
  if (minute.n && minute.start !== start) await closeMinute(log);
  if (minute.start !== start) minute = { start, sum: 0, steal: 0, max: 0, n: 0 };
  minute.sum += u.pct;
  minute.steal += u.stealPct;
  minute.max = Math.max(minute.max, u.pct);
  minute.n += 1;
}

export async function pruneCpu(retentionDays: number): Promise<number> {
  const { rowCount } = await meta.query("DELETE FROM cpu_usage WHERE at < now() - make_interval(days => $1)", [retentionDays]);
  return rowCount ?? 0;
}

export function startCpuMonitor(log: FastifyBaseLogger): () => void {
  const tick = () => void sample(log).catch((err) => log.error({ err }, "measuring CPU failed"));
  tick();
  const timer = setInterval(tick, SAMPLE_MS);
  const prune = () => void pruneCpu(config.retentionDays).catch((err) => log.error({ err }, "CPU prune failed"));
  prune();
  const pruneTimer = setInterval(prune, 60 * 60 * 1000);
  return () => {
    clearInterval(timer);
    clearInterval(pruneTimer);
  };
}

export interface CpuPoint { t: Date; avgPct: number; maxPct: number; stealPct: number }

/** CPU over the last `hours`, bucketed so a chart gets at most ~240 points. */
export async function cpuSeries(hours: number): Promise<CpuPoint[]> {
  const bucketSeconds = Math.max(60, Math.ceil((hours * 3600) / 240 / 60) * 60);
  const { rows } = await meta.query(
    `SELECT date_bin(make_interval(secs => $2), at, timestamptz '2000-01-01') AS t,
            round(avg(avg_pct)::numeric, 1) AS avg_pct, round(max(max_pct)::numeric, 1) AS max_pct,
            round(avg(steal_pct)::numeric, 1) AS steal_pct
     FROM cpu_usage WHERE at > now() - make_interval(hours => $1)
     GROUP BY 1 ORDER BY 1`,
    [hours, bucketSeconds],
  );
  return rows.map((r) => ({ t: r.t, avgPct: Number(r.avg_pct), maxPct: Number(r.max_pct), stealPct: Number(r.steal_pct) }));
}
