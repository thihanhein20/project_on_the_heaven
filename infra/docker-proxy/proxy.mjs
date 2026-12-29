// A read-only window onto Docker for the dashboard's Server page: which containers exist, their state, and the
// CPU, memory, network and disk each one uses.
//
// Docker's socket is as good as root on the server, so only this small container holds it, and it answers one
// fixed question: GET /containers. Nothing the caller sends ever reaches Docker. This proxy makes the same three
// read-only calls each time (list, inspect, stats) and returns only the fields below, so environment variables
// (passwords), commands, mounts and labels never leave it. It can't start, stop, exec or read files.
//
// No dependencies: plain Node.js, run by docker-compose.yml with this folder mounted read-only.
import http from "node:http";
import { pathToFileURL } from "node:url";

/** How long one answer is reused, so a busy dashboard (or anyone else) can't make it hammer Docker. */
const CACHE_MS = 5_000;
/** Docker's stats call waits for a second sample (about 1-2 s); a stuck Docker must not hold requests forever. */
const DOCKER_TIMEOUT_MS = 10_000;

/** One GET to Docker's API over its Unix socket. Paths are fixed strings in this file, never caller input. */
export function dockerGet(socketPath, path, timeoutMs = DOCKER_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path, headers: { host: "docker" }, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode !== 200) return reject(new Error(`Docker answered ${res.statusCode} for ${path.split("?")[0]}`));
        try { resolve(JSON.parse(body)); } catch { reject(new Error(`Docker sent invalid JSON for ${path.split("?")[0]}`)); }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`Docker did not answer within ${timeoutMs / 1000} s`)));
    req.on("error", reject);
  });
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === "string" && v !== "" ? v : null);
/** Docker's "never" time. */
const time = (v) => (typeof v === "string" && !v.startsWith("0001-") ? v : null);

/** Share of the whole server's CPU this container used between Docker's two samples, in percent. */
export function cpuPct(stats) {
  const cpu = stats?.cpu_stats, pre = stats?.precpu_stats;
  const used = num(cpu?.cpu_usage?.total_usage), usedBefore = num(pre?.cpu_usage?.total_usage);
  const system = num(cpu?.system_cpu_usage), systemBefore = num(pre?.system_cpu_usage);
  if (used === null || usedBefore === null || system === null || systemBefore === null) return null;
  const dSystem = system - systemBefore;
  if (dSystem <= 0) return null;
  const pct = (Math.max(0, used - usedBefore) / dSystem) * 100;
  return Math.round(Math.min(100, pct) * 10) / 10;
}

/** Memory in use, counted like `docker stats`: without the file cache the kernel can drop at any time. */
export function memory(stats) {
  const m = stats?.memory_stats;
  const usage = num(m?.usage);
  if (usage === null) return null;
  const cache = num(m?.stats?.inactive_file) ?? num(m?.stats?.total_inactive_file) ?? 0; // cgroup v2 ?? v1
  const limit = num(m?.limit);
  return { usedBytes: Math.max(0, usage - cache), limitBytes: limit && limit > 0 ? limit : null };
}

function network(stats) {
  const nets = stats?.networks;
  if (!nets || typeof nets !== "object") return null;
  let rx = 0, tx = 0;
  for (const n of Object.values(nets)) { rx += num(n?.rx_bytes) ?? 0; tx += num(n?.tx_bytes) ?? 0; }
  return { rxBytes: rx, txBytes: tx };
}

function blockIo(stats) {
  const entries = stats?.blkio_stats?.io_service_bytes_recursive;
  if (!Array.isArray(entries)) return null;
  let read = 0, write = 0;
  for (const e of entries) {
    const op = String(e?.op ?? "").toLowerCase();
    if (op === "read") read += num(e?.value) ?? 0;
    else if (op === "write") write += num(e?.value) ?? 0;
  }
  return { readBytes: read, writeBytes: write };
}

/**
 * The only fields that leave this proxy. `entry` is one item of GET /containers/json, `inspect` of
 * GET /containers/<id>/json and `stats` of GET /containers/<id>/stats (both may be missing).
 */
export function summarize(entry, inspect, stats) {
  const labels = entry?.Labels ?? {};
  const state = inspect?.State ?? {};
  const running = entry?.State === "running";
  return {
    id: String(entry?.Id ?? "").slice(0, 12),
    name: String(entry?.Names?.[0] ?? "").replace(/^\//, ""),
    project: str(labels["com.docker.compose.project"]),
    service: str(labels["com.docker.compose.service"]),
    image: str(entry?.Image),
    state: str(entry?.State) ?? "unknown",
    status: str(entry?.Status),
    health: str(state.Health?.Status),
    exitCode: running ? null : num(state.ExitCode),
    restarts: num(inspect?.RestartCount) ?? 0,
    createdAt: num(entry?.Created) === null ? null : new Date(entry.Created * 1000).toISOString(),
    startedAt: time(state.StartedAt),
    finishedAt: running ? null : time(state.FinishedAt),
    cpuPct: running ? cpuPct(stats) : null,
    memory: running ? memory(stats) : null,
    network: running ? network(stats) : null,
    blockIo: running ? blockIo(stats) : null,
    pids: running ? num(stats?.pids_stats?.current) : null,
  };
}

/** Every container on the server, Heaven's and any others, measured now. */
export async function collect(socketPath) {
  const list = await dockerGet(socketPath, "/containers/json?all=1");
  if (!Array.isArray(list)) throw new Error("Docker sent an unexpected container list");
  const containers = await Promise.all(list.map(async (entry) => {
    const id = String(entry?.Id ?? "");
    if (!/^[a-f0-9]{12,64}$/.test(id)) return summarize(entry, null, null);
    const [inspect, stats] = await Promise.all([
      dockerGet(socketPath, `/containers/${id}/json`).catch(() => null),
      entry.State === "running" ? dockerGet(socketPath, `/containers/${id}/stats?stream=false`).catch(() => null) : null,
    ]);
    return summarize(entry, inspect, stats);
  }));
  return { measuredAt: new Date().toISOString(), containers };
}

/** The proxy's HTTP server. Only GET /containers and GET /healthz exist; everything else is refused. */
export function createProxy({ socketPath = "/var/run/docker.sock", cacheMs = CACHE_MS } = {}) {
  let cached = null; // { at, body }
  let pending = null;
  const answer = () => {
    if (cached && Date.now() - cached.at < cacheMs) return Promise.resolve(cached.body);
    pending ??= collect(socketPath)
      .then((r) => { cached = { at: Date.now(), body: JSON.stringify(r) }; return cached.body; })
      .finally(() => { pending = null; });
    return pending;
  };
  const send = (res, code, body) => {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(body);
  };
  return http.createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method !== "GET" || (path !== "/containers" && path !== "/healthz")) {
      return send(res, 403, JSON.stringify({ error: "This proxy only answers GET /containers" }));
    }
    if (path === "/healthz") return send(res, 200, JSON.stringify({ ok: true }));
    answer().then((body) => send(res, 200, body), (err) => send(res, 502, JSON.stringify({ error: err.message })));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 2375);
  const socketPath = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
  createProxy({ socketPath }).listen(port, "0.0.0.0", () => console.log(`docker-proxy: read-only container stats on :${port}`));
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
}
