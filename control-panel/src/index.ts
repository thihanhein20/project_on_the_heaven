import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { ZodError } from "zod";
import { ensureFirstSuperAdmin, migrateAccounts } from "./accounts.js";
import { migrateActivity, record, setActivityLogger } from "./activity.js";
import { registerAppRoutes } from "./app-routes.js";
import { closeAppClients, migrateApps } from "./appdata.js";
import { crossSiteCookieRequest } from "./auth.js";
import { refreshProxies, startProxyRefresh, trustProxy } from "./client-ip.js";
import { registerRateLimits } from "./rate-limit.js";
import { readCertificate, startCertMonitor } from "./cert-monitor.js";
import { setDbCertificate } from "./certificate.js";
import { registerAuthRoutes } from "./auth-routes.js";
import { registerDocsRoutes } from "./docs.js";
import { config } from "./config.js";
import { closeEngines } from "./engines/index.js";
import { registerLinkRoutes, startLinkSweeper } from "./link-routes.js";
import { meta, migrate } from "./meta.js";
import { setPgLogger } from "./pg-errors.js";
import { releaseLabel } from "./release.js";
import { loadHealth, startMonitor } from "./monitor.js";
import { registerRoutes } from "./routes.js";
import { registerStorageRoutes } from "./storage-routes.js";
import { startCpuMonitor } from "./cpu.js";
import { startSystemMonitor } from "./system.js";
import { registerTeamRoutes } from "./team-routes.js";

const VIEWER_CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "font-src 'self'", "connect-src 'self'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join("; ");

const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? "info" },
  // Only Caddy may say who the client is (client-ip.ts).
  trustProxy,
});
setActivityLogger(app.log);
setPgLogger(app.log);

app.setErrorHandler((err, req, reply) => {
  if (err instanceof ZodError) return reply.code(400).send({ error: err.issues[0]?.message ?? "Invalid input" });
  const status = (err as { statusCode?: number }).statusCode ?? 500;
  if (status >= 500) req.log.error({ err }, "request failed");
  return reply.code(status).send({ error: status >= 500 ? "Internal error" : (err as Error).message });
});

app.addHook("onSend", async (req, reply) => {
  // Stored files may be embedded by your other sites (images, PDFs); the dashboard may not.
  if (!req.url.startsWith("/storage/")) reply.header("X-Frame-Options", "DENY");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Referrer-Policy", "no-referrer");
  // The encrypted data viewer holds a data key in memory: only its own files may run there.
  if (req.url.startsWith("/viewer/")) {
    reply.header("Content-Security-Policy", VIEWER_CSP);
    reply.header("Cache-Control", "no-store");
  }
});

// Know Caddy's address before the first request, so limits count the real client.
await refreshProxies();
const stopProxyRefresh = startProxyRefresh(app.log);
registerRateLimits(app);
await app.register(cookie);
// Only the dashboard's own pages may change things with the login cookie (see crossSiteCookieRequest).
app.addHook("onRequest", async (req, reply) => {
  if ((req.url.startsWith("/api/") || req.url.startsWith("/storage/")) && crossSiteCookieRequest(req)) {
    await record({ kind: "auth.cross_site_blocked", level: "warn", ip: req.ip,
      message: `Blocked a ${req.method} to ${req.url.split("?")[0].slice(0, 120)} sent from another page (${String(req.headers.origin ?? req.headers["sec-fetch-site"]).slice(0, 100)})` });
    return reply.code(403).send({ error: "Blocked: this request came from another page. Use the Heaven dashboard itself." });
  }
});
await app.register(fastifyStatic, {
  root: join(dirname(fileURLToPath(import.meta.url)), "..", "public"),
});
await registerAuthRoutes(app);
await registerRoutes(app);
await registerStorageRoutes(app);
await registerTeamRoutes(app);
await registerAppRoutes(app);
await registerLinkRoutes(app);
await registerDocsRoutes(app);

// Postgres may still be starting when the container comes up.
for (let attempt = 1; ; attempt++) {
  try {
    await migrate();
    await migrateApps();
    await migrateActivity();
    await migrateAccounts();
    const first = await ensureFirstSuperAdmin();
    if (first) {
      await record({ kind: "account.created", level: "warn", target: first,
        message: `Created the first super admin account, ${first} (password: ADMIN_PASSWORD from .env)` });
    }
    break;
  } catch (err) {
    if (attempt >= 30) throw err;
    app.log.warn(`metadata database not ready (attempt ${attempt}), retrying...`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

await loadHealth();
// Connection strings depend on the databases' certificate: know it before the first request.
setDbCertificate(await readCertificate());
const stopCertMonitor = startCertMonitor(app.log);
const stopMonitor = startMonitor(app.log);
const stopSystemMonitor = startSystemMonitor(app.log);
const stopCpuMonitor = startCpuMonitor(app.log);
const stopLinkSweeper = startLinkSweeper(app.log);
await app.listen({ host: "0.0.0.0", port: config.port });
await record({ kind: "server.started", message: `Heaven ${releaseLabel} started` });

const shutdown = async () => {
  stopMonitor();
  stopSystemMonitor();
  stopCpuMonitor();
  stopLinkSweeper();
  stopCertMonitor();
  stopProxyRefresh();
  await app.close();
  await closeAppClients();
  await closeEngines();
  await meta.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
