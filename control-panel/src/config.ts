function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

/** A per-minute request limit: a whole number, or 0 to turn that limit off. */
function limit(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number of requests per minute (0 turns it off)`);
  return n;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

const secretKey = required("SECRET_KEY");
if (secretKey.length < 32) throw new Error("SECRET_KEY must be at least 32 characters");

const adminPassword = required("ADMIN_PASSWORD");
if (adminPassword.length < 12) throw new Error("ADMIN_PASSWORD must be at least 12 characters");

export const config = {
  port: int("PORT", 8080),
  adminPassword,
  /** Email of the first super admin account, created on first start (password: ADMIN_PASSWORD). */
  adminEmail: (process.env.ADMIN_EMAIL || "admin@heaven.local").trim().toLowerCase(),
  secretKey,
  cookieSecure: process.env.COOKIE_SECURE !== "false",

  postgres: {
    host: process.env.POSTGRES_HOST ?? "postgres",
    port: int("POSTGRES_PORT", 5432),
    user: required("POSTGRES_USER"),
    password: required("POSTGRES_PASSWORD"),
    metaDatabase: process.env.POSTGRES_DB ?? "heaven",
    ssl: process.env.POSTGRES_SSL === "true",
  },
  mongo: {
    host: process.env.MONGO_HOST ?? "mongo",
    port: int("MONGO_PORT", 27017),
    user: required("MONGO_ROOT_USER"),
    password: required("MONGO_ROOT_PASSWORD"),
    tls: process.env.MONGO_TLS === "true",
  },

  redis: {
    host: process.env.REDIS_HOST ?? "redis",
    port: int("REDIS_PORT", 6379),
    user: "heaven_admin",
    password: required("REDIS_PASSWORD"),
    tls: process.env.REDIS_TLS === "true", // only needed when the panel runs outside Docker (dev)
  },

  /** Host/IP your apps use to reach this server from the internet (droplet IP or a DNS name). */
  publicHost: process.env.PUBLIC_HOST ?? "localhost",
  publicPostgresPort: int("PUBLIC_POSTGRES_PORT", 5432),
  publicMongoPort: int("PUBLIC_MONGO_PORT", 27017),
  publicRedisPort: int("PUBLIC_REDIS_PORT", 6380),
  /**
   * The only address allowed to say who the client is (X-Forwarded-For): Caddy, by its name on heaven_net.
   * Empty: trust no proxy (the dashboard is reached directly).
   */
  trustedProxy: process.env.TRUSTED_PROXY ?? "caddy",
  /** Requests per minute (see rate-limit.ts). */
  rateLimits: {
    perIp: limit("RATE_LIMIT_PER_IP", 1200),
    anonymousPerIp: limit("RATE_LIMIT_ANONYMOUS", 300),
    perSession: limit("RATE_LIMIT_PER_SESSION", 600),
    perKey: limit("RATE_LIMIT_PER_KEY", 1200),
  },
  /** Which certificate the databases use (written by infra/certs/generate.sh); missing outside Docker. */
  certStatusFile: process.env.CERT_STATUS_FILE ?? "/certstatus/info",

  storage: {
    /** Where bucket folders live on disk (a Docker volume in production). */
    root: process.env.STORAGE_ROOT ?? "/data/files",
    maxUploadBytes: int("MAX_UPLOAD_MB", 500) * 1024 * 1024,
  },

  checkIntervalSeconds: int("CHECK_INTERVAL_SECONDS", 30),
  checkTimeoutMs: int("CHECK_TIMEOUT_MS", 5000),
  retentionDays: int("RETENTION_DAYS", 14),
  /** How long the Activity page keeps events. */
  activityRetentionDays: int("ACTIVITY_RETENTION_DAYS", 180),
  /** How often database/bucket sizes and server disk/memory are measured. */
  sizeIntervalSeconds: int("SIZE_INTERVAL_SECONDS", 300),
  /**
   * The read-only Docker proxy (infra/docker-proxy) that lists the server's containers for the Server page.
   * Empty: no containers section (for example when the dashboard runs outside Docker).
   */
  dockerProxyUrl: (process.env.DOCKER_PROXY_URL ?? "").replace(/\/+$/, ""),
};

export type Config = typeof config;
