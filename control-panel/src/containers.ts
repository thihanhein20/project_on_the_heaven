import { config } from "./config.js";

/**
 * The server's containers, from the read-only Docker proxy (infra/docker-proxy/proxy.mjs). The dashboard never
 * holds Docker's socket itself: it can only ask the proxy its one question, over a network only the two share.
 */
export interface ContainerInfo {
  id: string;
  name: string;
  project: string | null;
  service: string | null;
  image: string | null;
  state: string;
  status: string | null;
  health: string | null;
  exitCode: number | null;
  restarts: number;
  createdAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  cpuPct: number | null;
  memory: { usedBytes: number; limitBytes: number | null } | null;
  network: { rxBytes: number; txBytes: number } | null;
  blockIo: { readBytes: number; writeBytes: number } | null;
  pids: number | null;
}

export type ContainersResult =
  | { available: true; measuredAt: string; project: string; containers: ContainerInfo[] }
  | { available: false; reason: string };

/** Heaven's own Compose project (`name:` in docker-compose.yml). */
const PROJECT = "heaven";

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
const pair = <K extends string>(v: unknown, a: K, b: K) => {
  const o = v as Record<string, unknown> | null;
  const x = num(o?.[a]), y = num(o?.[b]);
  return x === null || y === null ? null : ({ [a]: x, [b]: y } as Record<K, number>);
};

/** Keeps only the known fields, in case the proxy (or something pretending to be it) sends more. */
export function cleanContainer(c: Record<string, unknown>): ContainerInfo {
  const mem = c.memory as Record<string, unknown> | null;
  const used = num(mem?.usedBytes);
  return {
    id: String(c.id ?? "").slice(0, 12),
    name: String(c.name ?? ""),
    project: str(c.project),
    service: str(c.service),
    image: str(c.image),
    state: str(c.state) ?? "unknown",
    status: str(c.status),
    health: str(c.health),
    exitCode: num(c.exitCode),
    restarts: num(c.restarts) ?? 0,
    createdAt: str(c.createdAt),
    startedAt: str(c.startedAt),
    finishedAt: str(c.finishedAt),
    cpuPct: num(c.cpuPct),
    memory: used === null ? null : { usedBytes: used, limitBytes: num(mem?.limitBytes) },
    network: pair(c.network, "rxBytes", "txBytes") as ContainerInfo["network"],
    blockIo: pair(c.blockIo, "readBytes", "writeBytes") as ContainerInfo["blockIo"],
    pids: num(c.pids),
  };
}

/** Heaven's containers first (by service), then any others on the server (by name). */
function order(a: ContainerInfo, b: ContainerInfo): number {
  const ha = a.project === PROJECT ? 0 : 1, hb = b.project === PROJECT ? 0 : 1;
  if (ha !== hb) return ha - hb;
  return (a.service ?? a.name).localeCompare(b.service ?? b.name) || a.name.localeCompare(b.name);
}

export async function listContainers(timeoutMs = 15_000): Promise<ContainersResult> {
  if (!config.dockerProxyUrl) {
    return { available: false, reason: "The container list isn't set up on this server (DOCKER_PROXY_URL is empty)." };
  }
  try {
    const res = await fetch(`${config.dockerProxyUrl}/containers`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await res.json().catch(() => null)) as { measuredAt?: unknown; containers?: unknown; error?: unknown } | null;
    if (!res.ok || !body || !Array.isArray(body.containers)) {
      const why = typeof body?.error === "string" ? body.error : `it answered ${res.status}`;
      return { available: false, reason: `The Docker proxy couldn't list the containers: ${why}` };
    }
    const containers = body.containers.map((c) => cleanContainer(c as Record<string, unknown>)).sort(order);
    return { available: true, measuredAt: str(body.measuredAt) ?? new Date().toISOString(), project: PROJECT, containers };
  } catch {
    return { available: false, reason: "The Docker proxy isn't answering. On the server: docker compose up -d docker-proxy" };
  }
}
