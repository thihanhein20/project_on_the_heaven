import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { ZodError } from "zod";
import { config } from "./config.js";
import { closeEngines } from "./engines/index.js";
import { meta, migrate } from "./meta.js";
import { startMonitor } from "./monitor.js";
import { registerRoutes } from "./routes.js";
import { registerStorageRoutes } from "./storage-routes.js";

const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? "info" },
  trustProxy: true, // behind Caddy
});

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
});

await app.register(cookie);
await app.register(fastifyStatic, {
  root: join(dirname(fileURLToPath(import.meta.url)), "..", "public"),
});
await registerRoutes(app);
await registerStorageRoutes(app);

// Postgres may still be starting when the container comes up.
for (let attempt = 1; ; attempt++) {
  try {
    await migrate();
    break;
  } catch (err) {
    if (attempt >= 30) throw err;
    app.log.warn(`metadata database not ready (attempt ${attempt}), retrying...`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

const stopMonitor = startMonitor(app.log);
await app.listen({ host: "0.0.0.0", port: config.port });

const shutdown = async () => {
  stopMonitor();
  await app.close();
  await closeEngines();
  await meta.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
