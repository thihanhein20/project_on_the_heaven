import pg from "pg";
import { config } from "./config.js";
import { guardPool } from "./pg-errors.js";

export type EngineName = "postgres" | "mongo" | "redis";

export interface DatabaseRecord {
  id: string;
  name: string;
  engine: EngineName;
  username: string;
  passwordEnc: string;
  createdAt: Date;
  /** When it was paused; null while it runs normally. */
  pausedAt: Date | null;
}

/** Pool on the control panel's own metadata database ("heaven"). */
export const meta = guardPool(new pg.Pool({
  host: config.postgres.host,
  port: config.postgres.port,
  user: config.postgres.user,
  password: config.postgres.password,
  database: config.postgres.metaDatabase,
  max: 5,
}), "metadata database");

export async function migrate(): Promise<void> {
  await meta.query(`
    CREATE TABLE IF NOT EXISTS databases (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name         text NOT NULL,
      engine       text NOT NULL,
      username     text NOT NULL,
      password_enc text NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now(),
      UNIQUE (engine, name)
    );

    -- Allowed engines (re-created so existing installs pick up new engines).
    ALTER TABLE databases DROP CONSTRAINT IF EXISTS databases_engine_check;
    ALTER TABLE databases ADD CONSTRAINT databases_engine_check CHECK (engine IN ('postgres', 'mongo', 'redis'));
    -- Paused: its user can't log in until it is resumed (the data stays as it is).
    ALTER TABLE databases ADD COLUMN IF NOT EXISTS paused_at timestamptz;

    CREATE TABLE IF NOT EXISTS latency_checks (
      id          bigserial PRIMARY KEY,
      database_id uuid NOT NULL REFERENCES databases(id) ON DELETE CASCADE,
      checked_at  timestamptz NOT NULL DEFAULT now(),
      ok          boolean NOT NULL,
      latency_ms  real,
      error       text
    );

    CREATE INDEX IF NOT EXISTS latency_checks_db_time
      ON latency_checks (database_id, checked_at DESC);

    -- The whole server's CPU use, one row per minute (see cpu.ts).
    CREATE TABLE IF NOT EXISTS cpu_usage (
      at        timestamptz PRIMARY KEY,
      avg_pct   real NOT NULL,
      max_pct   real NOT NULL,
      steal_pct real NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS buckets (
      id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name       text NOT NULL UNIQUE,
      key_enc    text NOT NULL,
      public     boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

function toRecord(row: any): DatabaseRecord {
  return {
    id: row.id,
    name: row.name,
    engine: row.engine,
    username: row.username,
    passwordEnc: row.password_enc,
    createdAt: row.created_at,
    pausedAt: row.paused_at ?? null,
  };
}

export async function listDatabases(): Promise<DatabaseRecord[]> {
  const { rows } = await meta.query("SELECT * FROM databases ORDER BY created_at");
  return rows.map(toRecord);
}

export async function getDatabase(id: string): Promise<DatabaseRecord | null> {
  const { rows } = await meta.query("SELECT * FROM databases WHERE id = $1", [id]);
  return rows[0] ? toRecord(rows[0]) : null;
}

export async function findDatabase(engine: EngineName, name: string): Promise<DatabaseRecord | null> {
  const { rows } = await meta.query("SELECT * FROM databases WHERE engine = $1 AND name = $2", [engine, name]);
  return rows[0] ? toRecord(rows[0]) : null;
}

export async function insertDatabase(
  r: Pick<DatabaseRecord, "name" | "engine" | "username" | "passwordEnc">,
): Promise<DatabaseRecord> {
  const { rows } = await meta.query(
    `INSERT INTO databases (name, engine, username, password_enc) VALUES ($1, $2, $3, $4) RETURNING *`,
    [r.name, r.engine, r.username, r.passwordEnc],
  );
  return toRecord(rows[0]);
}

export async function setDatabasePaused(id: string, paused: boolean): Promise<DatabaseRecord | null> {
  const { rows } = await meta.query(
    "UPDATE databases SET paused_at = CASE WHEN $2 THEN coalesce(paused_at, now()) ELSE NULL END WHERE id = $1 RETURNING *",
    [id, paused],
  );
  return rows[0] ? toRecord(rows[0]) : null;
}

export async function deleteDatabase(id: string): Promise<void> {
  await meta.query("DELETE FROM databases WHERE id = $1", [id]);
}

export async function recordCheck(databaseId: string, ok: boolean, latencyMs: number | null, error: string | null) {
  await meta.query(
    "INSERT INTO latency_checks (database_id, ok, latency_ms, error) VALUES ($1, $2, $3, $4)",
    [databaseId, ok, latencyMs, error],
  );
}

export async function pruneChecks(retentionDays: number): Promise<number> {
  const { rowCount } = await meta.query(
    "DELETE FROM latency_checks WHERE checked_at < now() - make_interval(days => $1)",
    [retentionDays],
  );
  return rowCount ?? 0;
}

export interface LatencySummary {
  databaseId: string;
  lastOk: boolean | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  lastCheckedAt: Date | null;
  avgMs: number | null;
  p95Ms: number | null;
  uptimePct: number | null;
  checks: number;
}

/** Latest check plus 24h stats for every database. */
export async function latencySummaries(): Promise<Map<string, LatencySummary>> {
  const { rows } = await meta.query(`
    WITH last AS (
      SELECT DISTINCT ON (database_id) database_id, ok, latency_ms, error, checked_at
      FROM latency_checks
      ORDER BY database_id, checked_at DESC
    ),
    day AS (
      SELECT database_id,
             round(avg(latency_ms) FILTER (WHERE ok)::numeric, 2) AS avg_ms,
             round(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE ok)::numeric, 2) AS p95_ms,
             round(100.0 * count(*) FILTER (WHERE ok) / count(*), 2) AS uptime_pct,
             count(*) AS checks
      FROM latency_checks
      WHERE checked_at > now() - interval '24 hours'
      GROUP BY database_id
    )
    SELECT d.id, last.ok, last.latency_ms, last.error, last.checked_at,
           day.avg_ms, day.p95_ms, day.uptime_pct, day.checks
    FROM databases d
    LEFT JOIN last ON last.database_id = d.id
    LEFT JOIN day  ON day.database_id  = d.id
  `);
  const out = new Map<string, LatencySummary>();
  for (const r of rows) {
    out.set(r.id, {
      databaseId: r.id,
      lastOk: r.ok,
      lastLatencyMs: r.latency_ms,
      lastError: r.error,
      lastCheckedAt: r.checked_at,
      avgMs: r.avg_ms === null ? null : Number(r.avg_ms),
      p95Ms: r.p95_ms === null ? null : Number(r.p95_ms),
      uptimePct: r.uptime_pct === null ? null : Number(r.uptime_pct),
      checks: Number(r.checks ?? 0),
    });
  }
  return out;
}

export interface LatencyPoint {
  t: Date;
  avgMs: number | null;
  maxMs: number | null;
  failures: number;
  total: number;
}

/** Time series bucketed so a chart gets at most ~240 points. */
export async function latencySeries(databaseId: string, hours: number, minBucketSeconds: number): Promise<LatencyPoint[]> {
  const bucketSeconds = Math.max(minBucketSeconds, Math.ceil((hours * 3600) / 240));
  const { rows } = await meta.query(
    `SELECT date_bin(make_interval(secs => $3), checked_at, timestamptz '2000-01-01') AS t,
            round(avg(latency_ms) FILTER (WHERE ok)::numeric, 2) AS avg_ms,
            round(max(latency_ms) FILTER (WHERE ok)::numeric, 2) AS max_ms,
            count(*) FILTER (WHERE NOT ok)    AS failures,
            count(*)                          AS total
     FROM latency_checks
     WHERE database_id = $1 AND checked_at > now() - make_interval(hours => $2)
     GROUP BY 1 ORDER BY 1`,
    [databaseId, hours, bucketSeconds],
  );
  return rows.map((r) => ({
    t: r.t,
    avgMs: r.avg_ms === null ? null : Number(r.avg_ms),
    maxMs: r.max_ms === null ? null : Number(r.max_ms),
    failures: Number(r.failures),
    total: Number(r.total),
  }));
}

export async function recentFailures(databaseId: string, limit = 10) {
  const { rows } = await meta.query(
    `SELECT checked_at, error FROM latency_checks
     WHERE database_id = $1 AND NOT ok ORDER BY checked_at DESC LIMIT $2`,
    [databaseId, limit],
  );
  return rows.map((r) => ({ checkedAt: r.checked_at as Date, error: r.error as string | null }));
}

// ---------- storage buckets ----------

export interface BucketRecord {
  id: string;
  name: string;
  keyEnc: string;
  public: boolean;
  createdAt: Date;
}

function toBucket(row: any): BucketRecord {
  return { id: row.id, name: row.name, keyEnc: row.key_enc, public: row.public, createdAt: row.created_at };
}

export async function listBuckets(): Promise<BucketRecord[]> {
  const { rows } = await meta.query("SELECT * FROM buckets ORDER BY created_at");
  return rows.map(toBucket);
}

export async function getBucket(name: string): Promise<BucketRecord | null> {
  const { rows } = await meta.query("SELECT * FROM buckets WHERE name = $1", [name]);
  return rows[0] ? toBucket(rows[0]) : null;
}

export async function insertBucket(name: string, keyEnc: string, isPublic: boolean): Promise<BucketRecord> {
  const { rows } = await meta.query(
    "INSERT INTO buckets (name, key_enc, public) VALUES ($1, $2, $3) RETURNING *",
    [name, keyEnc, isPublic],
  );
  return toBucket(rows[0]);
}

export async function updateBucket(name: string, patch: { public?: boolean; keyEnc?: string }): Promise<BucketRecord | null> {
  const { rows } = await meta.query(
    `UPDATE buckets SET public = COALESCE($2, public), key_enc = COALESCE($3, key_enc)
     WHERE name = $1 RETURNING *`,
    [name, patch.public ?? null, patch.keyEnc ?? null],
  );
  return rows[0] ? toBucket(rows[0]) : null;
}

export async function deleteBucketRecord(name: string): Promise<void> {
  await meta.query("DELETE FROM buckets WHERE name = $1", [name]);
}
