import { readFile } from "node:fs/promises";
import type { FastifyBaseLogger } from "fastify";
import { record } from "./activity.js";
import { type DbCertificate, parseCertInfo, setDbCertificate } from "./certificate.js";
import { config } from "./config.js";
import { reloadMongoTls } from "./engines/mongo.js";
import { reloadPostgresTls } from "./engines/postgres.js";
import { reloadRedisTls } from "./engines/redis.js";
import { meta } from "./meta.js";

/**
 * infra/certs/generate.sh (the certs-watch service) copies each certificate Caddy renews to the databases and
 * writes /certstatus/info. When that changes, this has PostgreSQL, MongoDB and Redis load the new files, so they
 * never serve an expired certificate and nobody is disconnected. It also runs once at start: a database may
 * still hold the previous certificate in memory.
 */
const CHECK_MS = 30_000;
const SETTING = "db_certificate_fingerprint";

let applied: string | null = null;
let warned: string | null = null;

const describe = (c: DbCertificate) =>
  c.kind === "self-signed"
    ? `Heaven's own (self-signed) certificate for ${c.host}`
    : `the ${c.issuer} certificate for ${c.host}${c.expires ? `, valid until ${c.expires.slice(0, 10)}` : ""}`;

/** Loads the status file (missing when the dashboard runs outside Docker). */
export async function readCertificate(file = config.certStatusFile): Promise<DbCertificate | null> {
  try {
    return parseCertInfo(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function check(log: FastifyBaseLogger): Promise<void> {
  const cert = await readCertificate();
  if (!cert) return;
  setDbCertificate(cert);
  if (cert.fingerprint === applied) return;

  const failed: string[] = [];
  for (const [name, reload] of [["PostgreSQL", reloadPostgresTls], ["MongoDB", reloadMongoTls], ["Redis", reloadRedisTls]] as const) {
    try {
      await reload();
    } catch (err) {
      failed.push(`${name} (${(err as Error).message})`);
    }
  }
  if (failed.length) {
    log.warn({ failed }, "could not load the new database certificate");
    if (warned !== cert.fingerprint) {
      warned = cert.fingerprint;
      await record({ kind: "certificate.reload_failed", level: "warn",
        message: `Could not load the new certificate into ${failed.join(", ")}. Trying again every ${CHECK_MS / 1000} seconds; a restart of that database also loads it` });
    }
    return;
  }
  applied = cert.fingerprint;

  // Say so in Activity once per certificate (not on every restart of the dashboard).
  const { rows } = await meta.query("SELECT value FROM settings WHERE key = $1", [SETTING]);
  if (rows[0]?.value === cert.fingerprint) return;
  await meta.query(
    "INSERT INTO settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [SETTING, JSON.stringify(cert.fingerprint)],
  );
  await record({ kind: "certificate.changed", level: "info",
    message: `PostgreSQL, MongoDB and Redis now use ${describe(cert)}`, details: { kind: cert.kind, host: cert.host, expires: cert.expires } });
}

export function startCertMonitor(log: FastifyBaseLogger): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await check(log);
    } catch (err) {
      log.warn({ err }, "database certificate check failed");
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(tick, CHECK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
