import { lookup } from "node:dns/promises";
import type { FastifyBaseLogger } from "fastify";
import { config } from "./config.js";

/**
 * Which address a request came from. Only Caddy may say who the client is (X-Forwarded-For, -Proto, -Host):
 * it replaces whatever the client sent with the real address. Anything else that reaches the dashboard
 * directly (an app on heaven_net, a script on the server, an SSH tunnel) is taken at its own address, so it
 * can't pretend to be someone else to get around the login and request limits.
 *
 * Caddy's address on the Docker network is looked up by its service name (TRUSTED_PROXY, "caddy"), and again
 * every few seconds in case it was recreated with a new one. Outside Docker the name doesn't resolve and no
 * proxy is trusted.
 */
const REFRESH_MS = 10_000;

let proxies = new Set<string>();
let refreshing: Promise<void> | null = null;
let lastRefresh = 0;

/** "::ffff:172.18.0.5" (IPv4 on an IPv6 socket) is the same client as "172.18.0.5". */
export const normalizeIp = (address: string): string => (address.startsWith("::ffff:") ? address.slice(7) : address);

export async function refreshProxies(host = config.trustedProxy): Promise<void> {
  lastRefresh = Date.now();
  if (!host) {
    proxies = new Set();
    return;
  }
  try {
    const found = await lookup(host, { all: true });
    proxies = new Set(found.map((a) => normalizeIp(a.address)));
  } catch {
    proxies = new Set();
  }
}

/** For tests: trust exactly these addresses. */
export function setTrustedProxies(addresses: string[]): void {
  proxies = new Set(addresses.map(normalizeIp));
}

/**
 * Fastify's trustProxy: only the connection itself (hop 0) may be trusted, and only when it is Caddy.
 * A request that carries X-Forwarded-For from an address we don't trust may be Caddy with a new address,
 * so look again soon (at most once a second).
 */
export function trustProxy(address: string, hop: number): boolean {
  if (hop !== 0) return false;
  const ip = normalizeIp(address);
  if (proxies.has(ip)) return true;
  if (config.trustedProxy && !refreshing && Date.now() - lastRefresh > 1000) {
    refreshing = refreshProxies().finally(() => (refreshing = null));
  }
  return false;
}

export function startProxyRefresh(log: FastifyBaseLogger): () => void {
  const timer = setInterval(() => {
    refreshProxies().catch((err) => log.warn({ err }, "could not look up the proxy's address"));
  }, REFRESH_MS);
  timer.unref();
  return () => clearInterval(timer);
}
