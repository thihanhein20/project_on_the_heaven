/**
 * App Data: a small backend for phone apps and websites, so they never hold a database password.
 *
 *  - Each app has its own database (app_<name>), listed on the Databases page like any other: MongoDB,
 *    or PostgreSQL (documents as JSONB rows). The app's API is the same for both.
 *  - Each user of an app is a random secret key, created by the app on first launch (POST .../register).
 *    Heaven keeps only its SHA-256 hash, in the metadata database.
 *  - Every document belongs to the user who wrote it. The API only ever reads and writes the caller's own.
 *  - Writes get an increasing sequence number per user, so an app can ask "what changed since N?"
 *    and sync several devices (deleted documents are kept as small markers for that).
 */
import { BSON, type Collection, MongoClient } from "mongodb";
import pg from "pg";
import { config } from "./config.js";
import { decrypt, randomToken, sha256 } from "./crypto.js";
import { type DatabaseRecord, getDatabase, meta } from "./meta.js";
import { guardPool } from "./pg-errors.js";

// ---------- metadata (PostgreSQL) ----------

export async function migrateApps(): Promise<void> {
  await meta.query(`
    CREATE TABLE IF NOT EXISTS apps (
      id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name                text NOT NULL UNIQUE,
      database_id         uuid NOT NULL UNIQUE REFERENCES databases(id) ON DELETE RESTRICT,
      registration_open   boolean NOT NULL DEFAULT true,
      max_users           integer NOT NULL DEFAULT 1000,
      max_bytes_per_user  bigint  NOT NULL DEFAULT 10485760,
      max_doc_bytes       integer NOT NULL DEFAULT 262144,
      requests_per_minute integer NOT NULL DEFAULT 120,
      created_at          timestamptz NOT NULL DEFAULT now()
    );
    -- Paused: the app's API answers 503 to everyone until it is resumed (the data stays as it is).
    ALTER TABLE apps ADD COLUMN IF NOT EXISTS paused_at timestamptz;

    CREATE TABLE IF NOT EXISTS app_users (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      app_id       uuid NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      secret_hash  text NOT NULL UNIQUE,
      label        text,
      blocked      boolean NOT NULL DEFAULT false,
      bytes        bigint  NOT NULL DEFAULT 0,
      documents    integer NOT NULL DEFAULT 0,
      requests     bigint  NOT NULL DEFAULT 0,
      created_at   timestamptz NOT NULL DEFAULT now(),
      last_seen_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS app_users_app ON app_users (app_id, created_at);
  `);
}

export interface AppLimits {
  maxUsers: number;
  maxBytesPerUser: number;
  maxDocBytes: number;
  requestsPerMinute: number;
}

/** Where an app's documents live. Apps made before PostgreSQL was offered are all MongoDB. */
export type AppEngine = "mongo" | "postgres";
export const APP_ENGINES: readonly AppEngine[] = ["mongo", "postgres"];

export interface AppRecord extends AppLimits {
  id: string;
  name: string;
  databaseId: string;
  /** The engine of the app's database (from the databases table, so it can't disagree with it). */
  engine: AppEngine;
  registrationOpen: boolean;
  createdAt: Date;
  /** When it was paused; null while it runs normally. */
  pausedAt: Date | null;
}

export const DEFAULT_LIMITS: AppLimits = { maxUsers: 1000, maxBytesPerUser: 10 * 1024 * 1024, maxDocBytes: 256 * 1024, requestsPerMinute: 120 };
/** The largest values the dashboard accepts (a document can't be bigger than a request body). */
export const LIMIT_CEILINGS: AppLimits = { maxUsers: 1_000_000, maxBytesPerUser: 1024 ** 3, maxDocBytes: 1024 * 1024, requestsPerMinute: 6000 };

function toApp(r: any): AppRecord {
  return {
    id: r.id, name: r.name, databaseId: r.database_id, engine: r.engine === "postgres" ? "postgres" : "mongo",
    registrationOpen: r.registration_open, createdAt: r.created_at,
    pausedAt: r.paused_at ?? null,
    maxUsers: r.max_users, maxBytesPerUser: Number(r.max_bytes_per_user), maxDocBytes: r.max_doc_bytes, requestsPerMinute: r.requests_per_minute,
  };
}

/** Every app column, plus the engine of its database. */
const APP_SELECT = "SELECT apps.*, d.engine FROM apps JOIN databases d ON d.id = apps.database_id";
const RETURNING = "RETURNING *, (SELECT engine FROM databases WHERE id = apps.database_id) AS engine";

export async function listApps(): Promise<AppRecord[]> {
  const { rows } = await meta.query(`${APP_SELECT} ORDER BY apps.created_at`);
  return rows.map(toApp);
}

export async function getApp(id: string): Promise<AppRecord | null> {
  const { rows } = await meta.query(`${APP_SELECT} WHERE apps.id = $1`, [id]);
  return rows[0] ? toApp(rows[0]) : null;
}

export async function getAppByName(name: string): Promise<AppRecord | null> {
  const { rows } = await meta.query(`${APP_SELECT} WHERE apps.name = $1`, [name]);
  return rows[0] ? toApp(rows[0]) : null;
}

/** For every database that holds an app's data: the app's id and name. */
export async function appsByDatabase(): Promise<Map<string, { id: string; name: string }>> {
  const { rows } = await meta.query("SELECT id, name, database_id FROM apps");
  return new Map(rows.map((r) => [r.database_id as string, { id: r.id as string, name: r.name as string }]));
}

export async function appUsingDatabase(databaseId: string): Promise<AppRecord | null> {
  const { rows } = await meta.query(`${APP_SELECT} WHERE apps.database_id = $1`, [databaseId]);
  return rows[0] ? toApp(rows[0]) : null;
}

export async function insertApp(name: string, databaseId: string): Promise<AppRecord> {
  const { rows } = await meta.query(`INSERT INTO apps (name, database_id) VALUES ($1, $2) ${RETURNING}`, [name, databaseId]);
  return toApp(rows[0]);
}

export async function updateApp(id: string, patch: Partial<AppLimits> & { registrationOpen?: boolean }): Promise<AppRecord | null> {
  const { rows } = await meta.query(
    `UPDATE apps SET registration_open = COALESCE($2, registration_open), max_users = COALESCE($3, max_users),
       max_bytes_per_user = COALESCE($4, max_bytes_per_user), max_doc_bytes = COALESCE($5, max_doc_bytes),
       requests_per_minute = COALESCE($6, requests_per_minute)
     WHERE id = $1 ${RETURNING}`,
    [id, patch.registrationOpen ?? null, patch.maxUsers ?? null, patch.maxBytesPerUser ?? null, patch.maxDocBytes ?? null, patch.requestsPerMinute ?? null],
  );
  appCache.clear();
  return rows[0] ? toApp(rows[0]) : null;
}

export async function setAppPaused(id: string, paused: boolean): Promise<AppRecord | null> {
  const { rows } = await meta.query(
    `UPDATE apps SET paused_at = CASE WHEN $2 THEN coalesce(paused_at, now()) ELSE NULL END WHERE id = $1 ${RETURNING}`,
    [id, paused],
  );
  appCache.clear(); // the data API sees it at once
  return rows[0] ? toApp(rows[0]) : null;
}

export async function deleteAppRecord(id: string): Promise<void> {
  await meta.query("DELETE FROM apps WHERE id = $1", [id]);
  appCache.clear();
}

export interface AppStats { users: number; bytes: number; documents: number; requests: number; activeDay: number }

export async function appStats(appId?: string): Promise<Map<string, AppStats>> {
  const { rows } = await meta.query(
    `SELECT app_id, count(*) AS users, coalesce(sum(bytes), 0) AS bytes, coalesce(sum(documents), 0) AS documents,
            coalesce(sum(requests), 0) AS requests, count(*) FILTER (WHERE last_seen_at > now() - interval '24 hours') AS active_day
     FROM app_users ${appId ? "WHERE app_id = $1" : ""} GROUP BY app_id`,
    appId ? [appId] : [],
  );
  return new Map(rows.map((r) => [r.app_id, {
    users: Number(r.users), bytes: Number(r.bytes), documents: Number(r.documents), requests: Number(r.requests), activeDay: Number(r.active_day),
  }]));
}

// ---------- app users ----------

export interface AppUser {
  id: string;
  appId: string;
  label: string | null;
  blocked: boolean;
  bytes: number;
  documents: number;
  requests: number;
  createdAt: Date;
  lastSeenAt: Date | null;
}

function toUser(r: any): AppUser {
  return {
    id: r.id, appId: r.app_id, label: r.label, blocked: r.blocked, bytes: Number(r.bytes), documents: Number(r.documents),
    requests: Number(r.requests), createdAt: r.created_at, lastSeenAt: r.last_seen_at,
  };
}

/** A new user with a fresh secret key. The key is returned once and never stored. */
export async function createAppUser(appId: string, label: string | null): Promise<{ user: AppUser; secret: string }> {
  const secret = `hv_${randomToken(32)}`;
  const { rows } = await meta.query(
    "INSERT INTO app_users (app_id, secret_hash, label, last_seen_at) VALUES ($1, $2, $3, now()) RETURNING *",
    [appId, sha256(secret), label],
  );
  return { user: toUser(rows[0]), secret };
}

export async function userForSecret(appId: string, secret: string): Promise<AppUser | null> {
  const { rows } = await meta.query("SELECT * FROM app_users WHERE secret_hash = $1 AND app_id = $2", [sha256(secret), appId]);
  return rows[0] ? toUser(rows[0]) : null;
}

export async function countAppUsers(appId: string): Promise<number> {
  const { rows } = await meta.query("SELECT count(*) AS n FROM app_users WHERE app_id = $1", [appId]);
  return Number(rows[0].n);
}

export async function listAppUsers(appId: string, limit: number, offset: number): Promise<AppUser[]> {
  const { rows } = await meta.query(
    "SELECT * FROM app_users WHERE app_id = $1 ORDER BY last_seen_at DESC NULLS LAST, created_at DESC LIMIT $2 OFFSET $3",
    [appId, limit, offset],
  );
  return rows.map(toUser);
}

export async function getAppUser(appId: string, userId: string): Promise<AppUser | null> {
  const { rows } = await meta.query("SELECT * FROM app_users WHERE id = $1 AND app_id = $2", [userId, appId]);
  return rows[0] ? toUser(rows[0]) : null;
}

export async function setUserBlocked(userId: string, blocked: boolean): Promise<void> {
  await meta.query("UPDATE app_users SET blocked = $2 WHERE id = $1", [userId, blocked]);
}

async function adjustUsage(userId: string, bytes: number, documents: number): Promise<void> {
  if (!bytes && !documents) return;
  await meta.query(
    "UPDATE app_users SET bytes = GREATEST(0, bytes + $2), documents = GREATEST(0, documents + $3) WHERE id = $1",
    [userId, bytes, documents],
  );
}

/** "Last seen" and the request count are written at most once a minute per user. */
const pendingSeen = new Map<string, { requests: number; flushedAt: number }>();

export async function noteRequest(userId: string): Promise<void> {
  const now = Date.now();
  const p = pendingSeen.get(userId) ?? { requests: 0, flushedAt: 0 };
  p.requests++;
  pendingSeen.set(userId, p);
  if (now - p.flushedAt < 60_000) return;
  const n = p.requests;
  p.requests = 0;
  p.flushedAt = now;
  await meta.query("UPDATE app_users SET last_seen_at = now(), requests = requests + $2 WHERE id = $1", [userId, n]);
}

// ---------- cached app lookup for the public API ----------

const appCache = new Map<string, { app: AppRecord | null; at: number }>();

/** Apps by name, cached for a few seconds: every data request needs it. */
export async function appForRequest(name: string): Promise<AppRecord | null> {
  const hit = appCache.get(name);
  if (hit && Date.now() - hit.at < 5000) return hit.app;
  const app = await getAppByName(name);
  if (appCache.size > 1000) appCache.clear();
  appCache.set(name, { app, at: Date.now() });
  return app;
}

// ---------- validation ----------

export const APP_NAME = /^[a-z][a-z0-9_]{1,29}$/;
export const COLLECTION_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const DOCUMENT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_DEPTH = 32;

/**
 * A document's content: a JSON object whose keys don't start with "$" or contain "." (MongoDB treats
 * those specially; the rule is the same for PostgreSQL apps, so an app works on either). Returns an
 * error message, or null when it is fine.
 */
export function checkDocument(data: unknown, engine: AppEngine = "mongo"): string | null {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return "The body must be a JSON object";
  // PostgreSQL's jsonb can't hold the character U+0000 anywhere.
  const nul = engine === "postgres" ? (t: string) => t.includes("\u0000") : () => false;
  const walk = (v: unknown, depth: number): string | null => {
    if (depth > MAX_DEPTH) return `Documents can be nested at most ${MAX_DEPTH} levels deep`;
    if (typeof v === "string" && nul(v)) return "Text can't contain the character \\u0000";
    if (Array.isArray(v)) {
      for (const x of v) { const e = walk(x, depth + 1); if (e) return e; }
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k.startsWith("$") || k.includes(".")) return `Field names can't start with "$" or contain "." (${JSON.stringify(k).slice(0, 60)})`;
        if (nul(k)) return "Field names can't contain the character \\u0000";
        const e = walk(x, depth + 1);
        if (e) return e;
      }
    }
    return null;
  };
  return walk(data, 0);
}

export const documentBytes = (data: object): number => BSON.calculateObjectSize(data);

// ---------- documents ----------

interface StoredDoc {
  owner: string;
  collection: string;
  key: string;
  data: Record<string, unknown> | null;
  bytes: number;
  seq: number;
  deleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface DocView {
  collection: string;
  id: string;
  data: Record<string, unknown> | null;
  deleted: boolean;
  seq: number;
  createdAt: Date;
  updatedAt: Date;
}

const view = (d: StoredDoc): DocView => ({
  collection: d.collection, id: d.key, data: d.deleted ? null : d.data, deleted: d.deleted, seq: d.seq, createdAt: d.createdAt, updatedAt: d.updatedAt,
});

/**
 * Where one app's documents are kept. Both engines store the same thing: one record per (owner,
 * collection, key) with the app's JSON in `data`, and a counter per owner in `sequences`.
 */
interface DocStore {
  /** Tables / indexes for a new app. */
  prepare(): Promise<void>;
  /** The record, deleted or not. */
  find(owner: string, collection: string, key: string): Promise<StoredDoc | null>;
  save(owner: string, collection: string, key: string, data: Record<string, unknown>, bytes: number, seq: number, now: Date): Promise<StoredDoc>;
  markDeleted(owner: string, collection: string, key: string, seq: number, now: Date): Promise<StoredDoc>;
  nextSeq(owner: string): Promise<number>;
  /** Up to `limit` live documents of one collection with keys after `after`, by key. */
  list(owner: string, collection: string, limit: number, after?: string): Promise<StoredDoc[]>;
  /** Up to `limit` records with a sequence number above `since`, oldest first. */
  changes(owner: string, since: number, limit: number): Promise<StoredDoc[]>;
  deleteOwner(owner: string): Promise<void>;
}

// --- MongoDB: collections `documents` and `sequences` ---

/** One client per app database, logged in as that database's own user (not the root account). */
const clients = new Map<string, { client: MongoClient; passwordEnc: string }>();

function mongoStore(db: DatabaseRecord): DocStore {
  let entry = clients.get(db.id);
  if (!entry || entry.passwordEnc !== db.passwordEnc) {
    // New, or the password was rotated on the Databases page: reconnect with the current one.
    void entry?.client.close().catch(() => {});
    entry = { client: connectMongo(db), passwordEnc: db.passwordEnc };
    clients.set(db.id, entry);
  }
  const mdb = entry.client.db(db.name);
  const docs: Collection<StoredDoc> = mdb.collection<StoredDoc>("documents");
  const seqs: Collection<{ _id: string; seq: number }> = mdb.collection("sequences");
  return {
    async prepare() {
      await docs.createIndex({ owner: 1, collection: 1, key: 1 }, { unique: true, name: "owner_collection_key" });
      await docs.createIndex({ owner: 1, seq: 1 }, { name: "owner_seq" });
    },
    find: (owner, collection, key) => docs.findOne({ owner, collection, key }),
    async save(owner, collection, key, data, bytes, seq, now) {
      const doc = await docs.findOneAndUpdate(
        { owner, collection, key },
        { $set: { data, bytes, seq, deleted: false, updatedAt: now }, $setOnInsert: { createdAt: now } },
        { upsert: true, returnDocument: "after" },
      );
      return doc!;
    },
    async markDeleted(owner, collection, key, seq, now) {
      const doc = await docs.findOneAndUpdate(
        { owner, collection, key },
        { $set: { data: null, bytes: 0, seq, deleted: true, updatedAt: now } },
        { returnDocument: "after" },
      );
      return doc!;
    },
    async nextSeq(owner) {
      const r = await seqs.findOneAndUpdate({ _id: owner }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after" });
      return r!.seq;
    },
    list(owner, collection, limit, after) {
      const filter: Record<string, unknown> = { owner, collection, deleted: false };
      if (after) filter.key = { $gt: after };
      return docs.find(filter).sort({ key: 1 }).limit(limit).toArray();
    },
    changes: (owner, since, limit) => docs.find({ owner, seq: { $gt: since } }).sort({ seq: 1 }).limit(limit).toArray(),
    async deleteOwner(owner) {
      await docs.deleteMany({ owner });
      await seqs.deleteOne({ _id: owner });
    },
  };
}

function connectMongo(db: DatabaseRecord): MongoClient {
  const auth = `${encodeURIComponent(db.username)}:${encodeURIComponent(decrypt(db.passwordEnc))}`;
  return new MongoClient(`mongodb://${auth}@${config.mongo.host}:${config.mongo.port}/?authSource=${db.name}`, {
    maxPoolSize: 5,
    serverSelectionTimeoutMS: 10_000,
    ...(config.mongo.tls ? { tls: true, tlsAllowInvalidCertificates: true } : {}),
  });
}

// --- PostgreSQL: tables `documents` (the app's JSON in a jsonb column) and `sequences` ---

/** One pool per app database, logged in as that database's own user (not the superuser). */
const pools = new Map<string, { pool: pg.Pool; passwordEnc: string }>();

/**
 * The tables of a PostgreSQL app. Keys and collection names sort byte by byte (COLLATE "C"), as in
 * MongoDB, so pages of a collection come in the same order on both engines.
 */
export const POSTGRES_APP_TABLES = `
  CREATE TABLE IF NOT EXISTS documents (
    owner      uuid NOT NULL,
    collection text COLLATE "C" NOT NULL,
    key        text COLLATE "C" NOT NULL,
    data       jsonb,
    bytes      integer NOT NULL,
    seq        bigint NOT NULL,
    deleted    boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (owner, collection, key)
  );
  CREATE INDEX IF NOT EXISTS documents_owner_seq ON documents (owner, seq);
  CREATE TABLE IF NOT EXISTS sequences (
    owner uuid PRIMARY KEY,
    seq   bigint NOT NULL
  );`;

const fromRow = (r: any): StoredDoc => ({
  owner: r.owner, collection: r.collection, key: r.key, data: r.data, bytes: r.bytes, seq: Number(r.seq),
  deleted: r.deleted, createdAt: r.created_at, updatedAt: r.updated_at,
});

function postgresStore(db: DatabaseRecord): DocStore {
  let entry = pools.get(db.id);
  if (!entry || entry.passwordEnc !== db.passwordEnc) {
    void entry?.pool.end().catch(() => {});
    const pool = new pg.Pool({
      host: config.postgres.host,
      port: config.postgres.port,
      user: db.username,
      password: decrypt(db.passwordEnc),
      database: db.name,
      max: 5,
      connectionTimeoutMillis: 10_000,
      application_name: "heaven-app-data",
      ssl: config.postgres.ssl ? { rejectUnauthorized: false } : undefined,
    });
    // A rotated password or a restart ends idle connections: the next request opens new ones.
    guardPool(pool, `app data ${db.name}`, "debug");
    entry = { pool, passwordEnc: db.passwordEnc };
    pools.set(db.id, entry);
  }
  const { pool } = entry;
  const one = async (sql: string, params: unknown[]) => {
    const { rows } = await pool.query(sql, params);
    return rows[0] ? fromRow(rows[0]) : null;
  };
  return {
    async prepare() {
      await pool.query(POSTGRES_APP_TABLES);
    },
    find: (owner, collection, key) => one("SELECT * FROM documents WHERE owner = $1 AND collection = $2 AND key = $3", [owner, collection, key]),
    async save(owner, collection, key, data, bytes, seq, now) {
      return (await one(
        `INSERT INTO documents (owner, collection, key, data, bytes, seq, deleted, created_at, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, false, $7, $7)
         ON CONFLICT (owner, collection, key) DO UPDATE
           SET data = EXCLUDED.data, bytes = EXCLUDED.bytes, seq = EXCLUDED.seq, deleted = false, updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [owner, collection, key, JSON.stringify(data), bytes, seq, now],
      ))!;
    },
    async markDeleted(owner, collection, key, seq, now) {
      return (await one(
        `UPDATE documents SET data = NULL, bytes = 0, seq = $4, deleted = true, updated_at = $5
         WHERE owner = $1 AND collection = $2 AND key = $3 RETURNING *`,
        [owner, collection, key, seq, now],
      ))!;
    },
    async nextSeq(owner) {
      const { rows } = await pool.query(
        "INSERT INTO sequences (owner, seq) VALUES ($1, 1) ON CONFLICT (owner) DO UPDATE SET seq = sequences.seq + 1 RETURNING seq",
        [owner],
      );
      return Number(rows[0].seq);
    },
    async list(owner, collection, limit, after) {
      const { rows } = await pool.query(
        `SELECT * FROM documents WHERE owner = $1 AND collection = $2 AND NOT deleted AND ($3::text IS NULL OR key > $3)
         ORDER BY key LIMIT $4`,
        [owner, collection, after ?? null, limit],
      );
      return rows.map(fromRow);
    },
    async changes(owner, since, limit) {
      const { rows } = await pool.query("SELECT * FROM documents WHERE owner = $1 AND seq > $2 ORDER BY seq LIMIT $3", [owner, since, limit]);
      return rows.map(fromRow);
    },
    async deleteOwner(owner) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("DELETE FROM documents WHERE owner = $1", [owner]);
        await client.query("DELETE FROM sequences WHERE owner = $1", [owner]);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
}

async function store(app: AppRecord): Promise<DocStore> {
  const db = await getDatabase(app.databaseId);
  if (!db) throw new Error(`The database of app ${app.name} is missing`);
  return db.engine === "postgres" ? postgresStore(db) : mongoStore(db);
}

export async function forgetAppClient(databaseId: string): Promise<void> {
  const entry = clients.get(databaseId);
  clients.delete(databaseId);
  await entry?.client.close().catch(() => {});
  const p = pools.get(databaseId);
  pools.delete(databaseId);
  await p?.pool.end().catch(() => {});
}

export async function closeAppClients(): Promise<void> {
  await Promise.allSettled([...clients.values()].map((c) => c.client.close()));
  await Promise.allSettled([...pools.values()].map((p) => p.pool.end()));
  clients.clear();
  pools.clear();
}

/** Indexes (MongoDB) or tables (PostgreSQL) for a new app's database. */
export async function prepareAppDatabase(app: AppRecord): Promise<void> {
  await (await store(app)).prepare();
}

/**
 * Writes for one user run one after another, so sequence numbers are handed out in the order the
 * writes land. Then "changes since N" can never skip a write that finished late.
 */
const locks = new Map<string, Promise<unknown>>();
async function serially<T>(owner: string, fn: () => Promise<T>): Promise<T> {
  const before = locks.get(owner) ?? Promise.resolve();
  const run = before.catch(() => {}).then(fn);
  locks.set(owner, run);
  try {
    return await run;
  } finally {
    if (locks.get(owner) === run) locks.delete(owner);
  }
}

export class QuotaError extends Error {}

export async function putDocument(app: AppRecord, user: AppUser, collection: string, key: string, data: Record<string, unknown>): Promise<DocView> {
  const bytes = documentBytes(data);
  const docs = await store(app);
  return serially(user.id, async () => {
    const old = await docs.find(user.id, collection, key);
    const oldBytes = old && !old.deleted ? old.bytes : 0;
    const { rows } = await meta.query("SELECT bytes FROM app_users WHERE id = $1", [user.id]);
    const used = Number(rows[0]?.bytes ?? 0);
    if (used - oldBytes + bytes > app.maxBytesPerUser) {
      throw new QuotaError(`Storage limit reached: each user can store ${Math.round(app.maxBytesPerUser / 1024)} KB in this app`);
    }
    const seq = await docs.nextSeq(user.id);
    const doc = await docs.save(user.id, collection, key, data, bytes, seq, new Date());
    await adjustUsage(user.id, bytes - oldBytes, old && !old.deleted ? 0 : 1);
    return view(doc);
  });
}

export async function getDocument(app: AppRecord, user: AppUser, collection: string, key: string): Promise<DocView | null> {
  const d = await (await store(app)).find(user.id, collection, key);
  return d && !d.deleted ? view(d) : null;
}

/** Marks the document deleted (so other devices learn about it). Returns null if it never existed. */
export async function deleteDocument(app: AppRecord, user: AppUser, collection: string, key: string): Promise<DocView | null> {
  const docs = await store(app);
  return serially(user.id, async () => {
    const old = await docs.find(user.id, collection, key);
    if (!old) return null;
    if (old.deleted) return view(old);
    const seq = await docs.nextSeq(user.id);
    const doc = await docs.markDeleted(user.id, collection, key, seq, new Date());
    await adjustUsage(user.id, -old.bytes, -1);
    return view(doc);
  });
}

/** The caller's documents in one collection, ordered by id. `after` continues from the previous page. */
export async function listDocuments(app: AppRecord, user: AppUser, collection: string, limit: number, after?: string): Promise<{ documents: DocView[]; next: string | null }> {
  const found = await (await store(app)).list(user.id, collection, limit + 1, after);
  const page = found.slice(0, limit);
  return { documents: page.map(view), next: found.length > limit ? page[page.length - 1].key : null };
}

/** Everything the caller wrote or deleted after sequence number `since`, oldest first. */
export async function changesSince(app: AppRecord, user: AppUser, since: number, limit: number): Promise<{ changes: DocView[]; cursor: number; more: boolean }> {
  const found = await (await store(app)).changes(user.id, since, limit + 1);
  const page = found.slice(0, limit);
  return { changes: page.map(view), cursor: page.length ? page[page.length - 1].seq : since, more: found.length > limit };
}

/** Removes a user and everything they stored. */
export async function deleteUserData(app: AppRecord, userId: string): Promise<void> {
  const docs = await store(app);
  await serially(userId, async () => {
    await docs.deleteOwner(userId);
    await meta.query("DELETE FROM app_users WHERE id = $1", [userId]);
  });
  pendingSeen.delete(userId);
}

// ---------- limits on registrations and requests (in memory: Heaven runs one dashboard process) ----------

export class Window {
  private counts = new Map<string, { n: number; resetAt: number }>();
  constructor(readonly windowMs: number) {}

  /** Counts one; returns the seconds to wait when that went over `max`, else 0. */
  hit(key: string, max: number): number {
    const now = Date.now();
    if (this.counts.size > 20_000) for (const [k, v] of this.counts) if (v.resetAt <= now) this.counts.delete(k);
    let c = this.counts.get(key);
    if (!c || c.resetAt <= now) {
      c = { n: 0, resetAt: now + this.windowMs };
      this.counts.set(key, c);
    }
    c.n++;
    return c.n > max ? Math.ceil((c.resetAt - now) / 1000) : 0;
  }
}
