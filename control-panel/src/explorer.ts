/**
 * Database explorer: schema (tables, columns, keys, relationships) and a query console.
 * Everything runs as the database's OWN app user, so it can only see and change that database.
 */
import { BSON, MongoClient, type Document } from "mongodb";
import pg from "pg";
import Cursor from "pg-cursor";
import { config } from "./config.js";
import { decrypt } from "./crypto.js";
import type { DatabaseRecord } from "./meta.js";
import { parseMongo, ParseError } from "./mongo-shell.js";
import { keyPrefix, redisAdmin, userClient as redisUser } from "./engines/redis.js";
import { parseRedisScript } from "./redis-shell.js";

const MAX_ROWS = 1000; // rows sent back to the browser per result
const TIMEOUT_MS = 30_000; // per statement / operation
const SAMPLE_DOCS = 50; // documents sampled to describe a MongoDB collection

export interface Column {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  pk: boolean;
  unique: boolean;
  fk: { table: string; column: string } | null;
  presence?: number; // MongoDB: % of sampled documents that have the field
}

export interface Table {
  name: string; // "users" or "schema.users" outside the public schema
  schema?: string; // PostgreSQL schema
  table?: string; // name inside that schema
  kind: "table" | "view" | "collection";
  rows: number | null;
  rowsCapped?: boolean;
  bytes: number | null;
  columns: Column[];
}

/** One of an app's own collections (the `collection` field of App Data documents). */
export interface AppTable extends Table {
  users: number; // users with at least one document in it
}

export interface AppSchema {
  id: string;
  name: string;
  tables: AppTable[];
  /** For the "user" filter: most recently active first. Empty without apps.view. */
  users: { id: string; label: string | null; documents: number }[];
}

export interface Relation {
  from: { table: string; columns: string[] };
  to: { table: string; columns: string[] };
  name: string;
  guessed?: boolean;
}

export interface RedisKey {
  key: string;
  type: string;
  ttl: number | null; // seconds; null = no expiry
  bytes: number | null;
}

export interface Schema {
  engine: "postgres" | "mongo" | "redis";
  tables: Table[];
  relations: Relation[];
  /** Redis only */
  keyPrefix?: string;
  /** Only for the database of an App Data app: its documents grouped by the app's own collection names. */
  app?: AppSchema;
  keys?: RedisKey[];
  keysTruncated?: boolean;
}

export interface QueryResult {
  command: string;
  rowCount: number | null;
  fields?: string[];
  types?: string[];
  rows?: unknown[][];
  documents?: unknown[];
  value?: unknown;
  truncated?: boolean;
}

// ======================= PostgreSQL =======================

async function pgClient(db: DatabaseRecord): Promise<pg.Client> {
  const client = new pg.Client({
    host: config.postgres.host,
    port: config.postgres.port,
    user: db.username,
    password: decrypt(db.passwordEnc),
    database: db.name,
    statement_timeout: TIMEOUT_MS,
    connectionTimeoutMillis: 10_000,
    application_name: "heaven-explorer",
  });
  client.on("error", () => {});
  await client.connect();
  return client;
}

const qualified = (schema: string, name: string) => (schema === "public" ? name : `${schema}.${name}`);

async function pgSchema(db: DatabaseRecord): Promise<Schema> {
  const client = await pgClient(db);
  try {
    const { rows: rels } = await client.query(`
      SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS name, c.relkind AS kind,
             c.reltuples::bigint AS est_rows, pg_total_relation_size(c.oid) AS bytes
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      ORDER BY n.nspname = 'public' DESC, n.nspname, c.relname`);
    if (!rels.length) return { engine: "postgres", tables: [], relations: [] };
    const oids = rels.map((r) => r.oid);

    const [{ rows: cols }, { rows: cons }] = await Promise.all([
      client.query(
        `SELECT a.attrelid::text AS oid, a.attnum AS num, a.attname AS name,
                format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
                pg_get_expr(d.adbin, d.adrelid) AS default
         FROM pg_attribute a
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY a.attrelid, a.attnum`,
        [oids],
      ),
      client.query(
        `SELECT conrelid::text AS oid, contype AS type, conname AS name, conkey AS keys,
                confrelid::text AS ref_oid, confkey AS ref_keys
         FROM pg_constraint WHERE conrelid = ANY($1::oid[]) AND contype IN ('p', 'u', 'f')`,
        [oids],
      ),
    ]);

    const byOid = new Map<string, Table & { schema: string; rawName: string; colByNum: Map<number, Column> }>();
    for (const r of rels) {
      byOid.set(r.oid, {
        name: qualified(r.schema, r.name),
        schema: r.schema,
        rawName: r.name,
        kind: r.kind === "v" || r.kind === "m" ? "view" : "table",
        rows: Number(r.est_rows) >= 0 ? Number(r.est_rows) : null,
        bytes: Number(r.bytes),
        columns: [],
        colByNum: new Map(),
      });
    }
    for (const c of cols) {
      const t = byOid.get(c.oid);
      if (!t) continue;
      const col: Column = { name: c.name, type: c.type, nullable: !c.not_null, default: c.default, pk: false, unique: false, fk: null };
      t.columns.push(col);
      t.colByNum.set(Number(c.num), col);
    }

    const relations: Relation[] = [];
    for (const k of cons) {
      const t = byOid.get(k.oid);
      if (!t) continue;
      const keyCols = (k.keys as number[]).map((n) => t.colByNum.get(n)).filter((c): c is Column => !!c);
      if (k.type === "p") keyCols.forEach((c) => (c.pk = true));
      if (k.type === "u" && keyCols.length === 1) keyCols[0].unique = true;
      if (k.type === "f") {
        const ref = byOid.get(k.ref_oid);
        if (!ref) continue;
        const refCols = (k.ref_keys as number[]).map((n) => ref.colByNum.get(n)?.name ?? "?");
        keyCols.forEach((c, i) => (c.fk = { table: ref.name, column: refCols[i] }));
        relations.push({ name: k.name, from: { table: t.name, columns: keyCols.map((c) => c.name) }, to: { table: ref.name, columns: refCols } });
      }
    }

    // Planner estimates are missing for new tables: count exactly, but stop at 100k rows.
    for (const t of byOid.values()) {
      if (t.kind !== "table" || (t.rows !== null && t.rows >= 100_000)) continue;
      const ident = `${pg.escapeIdentifier(t.schema)}.${pg.escapeIdentifier(t.rawName)}`;
      const { rows } = await client.query(`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${ident} LIMIT 100001) s`).catch(() => ({ rows: [] as { n: number }[] }));
      if (rows[0]) {
        t.rows = Math.min(rows[0].n, 100_000);
        t.rowsCapped = rows[0].n > 100_000;
      }
    }

    const tables: Table[] = [...byOid.values()].map(({ rawName, colByNum: _c, ...t }) => ({ ...t, table: rawName }));
    return { engine: "postgres", tables, relations };
  } finally {
    await client.end().catch(() => {});
  }
}

const PG_TYPES: Record<number, string> = {
  16: "bool", 17: "bytea", 20: "int8", 21: "int2", 23: "int4", 25: "text", 114: "json", 700: "float4", 701: "float8",
  1042: "char", 1043: "varchar", 1082: "date", 1083: "time", 1114: "timestamp", 1184: "timestamptz", 1700: "numeric",
  2950: "uuid", 3802: "jsonb",
};

function cell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? String(v) : v.toISOString();
  if (Buffer.isBuffer(v)) return `\\x${v.subarray(0, 64).toString("hex")}${v.length > 64 ? "…" : ""}`;
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(cell);
  return v;
}

function toResult(r: pg.QueryResult | { command: string; rowCount: number | null; fields: pg.FieldDef[] }, rows: unknown[][], truncated: boolean): QueryResult {
  const fields = r.fields?.map((f) => f.name) ?? [];
  const isRowSet = fields.length > 0;
  return {
    command: r.command ?? "",
    rowCount: isRowSet ? rows.length : r.rowCount,
    ...(isRowSet ? { fields, types: r.fields.map((f) => PG_TYPES[f.dataTypeID] ?? ""), rows: rows.map((row) => row.map(cell)), truncated } : {}),
  };
}

async function pgQuery(db: DatabaseRecord, sql: string): Promise<QueryResult[]> {
  const client = await pgClient(db);
  try {
    // A single statement is read through a cursor, so a huge SELECT only pulls MAX_ROWS rows.
    try {
      const cursor = client.query(new Cursor(sql, [], { rowMode: "array" }));
      const { rows, result } = await new Promise<{ rows: unknown[][]; result: pg.QueryResult }>((resolve, reject) =>
        cursor.read(MAX_ROWS + 1, (err, rows, result) => (err ? reject(err) : resolve({ rows: rows as unknown[][], result }))),
      );
      await cursor.close().catch(() => {});
      return [toResult(result, rows.slice(0, MAX_ROWS), rows.length > MAX_ROWS)];
    } catch (err) {
      // Several statements separated by ";" cannot use a cursor: run them as one script.
      if (!/cannot insert multiple commands into a prepared statement/i.test((err as Error).message)) throw err;
    }
    const res = await client.query({ text: sql, rowMode: "array" });
    const list = (Array.isArray(res) ? res : [res]) as pg.QueryResult[];
    return list.map((r) => toResult(r, (r.rows as unknown[][]).slice(0, MAX_ROWS), r.rows.length > MAX_ROWS));
  } finally {
    await client.end().catch(() => {});
  }
}

// ======================= MongoDB =======================

async function withMongo<T>(db: DatabaseRecord, fn: (database: ReturnType<MongoClient["db"]>) => Promise<T>): Promise<T> {
  const url = `mongodb://${encodeURIComponent(db.username)}:${encodeURIComponent(decrypt(db.passwordEnc))}@${config.mongo.host}:${config.mongo.port}/?authSource=${db.name}`;
  const client = new MongoClient(url, {
    maxPoolSize: 1,
    serverSelectionTimeoutMS: 10_000,
    timeoutMS: TIMEOUT_MS,
    ...(config.mongo.tls ? { tls: true, tlsAllowInvalidCertificates: true } : {}),
  });
  try {
    await client.connect();
    return await fn(client.db(db.name));
  } finally {
    await client.close().catch(() => {});
  }
}

function bsonType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (v instanceof Date) return "date";
  const bt = (v as { _bsontype?: string } | undefined)?._bsontype;
  if (bt) return bt === "ObjectId" ? "objectId" : bt.toLowerCase();
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "double";
  return typeof v;
}

/** Describes documents' fields from a sample: types seen and how many documents have each. */
function sampleColumns(sample: Document[]): Column[] {
  const seen = new Map<string, { types: Set<string>; n: number }>();
  for (const doc of sample) {
    for (const [k, v] of Object.entries(doc)) {
      const e = seen.get(k) ?? { types: new Set<string>(), n: 0 };
      let t = bsonType(v);
      if (t === "array" && (v as unknown[]).length) t = `array<${bsonType((v as unknown[])[0])}>`;
      e.types.add(t);
      e.n++;
      seen.set(k, e);
    }
  }
  return [...seen.entries()]
    .sort(([a], [b]) => (a === "_id" ? -1 : b === "_id" ? 1 : 0))
    .map(([name, e]) => ({
      name,
      type: [...e.types].join(" | "),
      nullable: e.n < sample.length || e.types.has("null"),
      default: null,
      pk: name === "_id",
      unique: name === "_id",
      fk: null,
      presence: sample.length ? Math.round((e.n / sample.length) * 100) : 0,
    }));
}

/**
 * An App Data database keeps every document in one collection, `documents`, with the app's own
 * collection name in a field. This lists those names like collections: counts, users, size, and the
 * fields inside `data` (from the most recently saved documents), as the App view shows them.
 */
export function appTables(db: DatabaseRecord): Promise<AppTable[]> {
  if (db.engine === "postgres") return pgAppTables(db);
  return withMongo(db, async (database) => {
    const docs = database.collection("documents");
    const [groups, samples] = await Promise.all([
      docs.aggregate([
        { $match: { deleted: false } },
        { $group: { _id: { c: "$collection", o: "$owner" }, n: { $sum: 1 }, bytes: { $sum: "$bytes" } } },
        { $group: { _id: "$_id.c", rows: { $sum: "$n" }, bytes: { $sum: "$bytes" }, users: { $sum: 1 } } },
        { $sort: { _id: 1 } },
        { $limit: 1000 },
      ]).toArray(),
      docs.aggregate([
        { $match: { deleted: false } },
        { $group: { _id: "$collection", sample: { $topN: { n: SAMPLE_DOCS, sortBy: { updatedAt: -1 }, output: "$data" } } } },
      ]).toArray(),
    ]);
    const sampleOf = new Map(samples.map((s) => [s._id as string, (s.sample as Document[]).filter((d) => d && typeof d === "object")]));
    return groups.map((g) => {
      // _id (the document id) and _owner come from App Data itself, as the App view's preview shows them.
      return appTable(g._id as string, g.rows as number, g.bytes as number, g.users as number, sampleOf.get(g._id) ?? []);
    });
  });
}

/** One of the app's collections: _id and _owner from App Data, then the app's fields from a sample. */
function appTable(name: string, rows: number, bytes: number, users: number, sample: Document[]): AppTable {
  // _id (the document id) and _owner come from App Data itself, as the App view's preview shows them.
  const fields = sampleColumns(sample).filter((c) => c.name !== "_id" && c.name !== "_owner");
  const own = (n: string, type: string, pk: boolean): Column => ({ name: n, type, nullable: false, default: null, pk, unique: pk, fk: null, presence: 100 });
  return { name, kind: "collection", rows, bytes, users, columns: [own("_id", "string", true), own("_owner", "string", false), ...fields] };
}

/** The same for a PostgreSQL app: its rows in `documents`, with the app's JSON in the jsonb column `data`. */
async function pgAppTables(db: DatabaseRecord): Promise<AppTable[]> {
  const client = await pgClient(db);
  try {
    const [{ rows: groups }, { rows: samples }] = await Promise.all([
      client.query(`
        SELECT collection, count(*)::int AS rows, coalesce(sum(bytes), 0)::bigint AS bytes, count(DISTINCT owner)::int AS users
        FROM documents WHERE NOT deleted GROUP BY collection ORDER BY collection LIMIT 1000`),
      client.query(`
        SELECT collection, data FROM (
          SELECT collection, data, row_number() OVER (PARTITION BY collection ORDER BY updated_at DESC) AS n
          FROM documents WHERE NOT deleted) s
        WHERE n <= $1 ORDER BY collection, n`, [SAMPLE_DOCS]), // newest first, as in MongoDB
    ]);
    const sampleOf = new Map<string, Document[]>();
    for (const r of samples) {
      if (!r.data || typeof r.data !== "object") continue;
      const list = sampleOf.get(r.collection) ?? [];
      list.push(r.data);
      sampleOf.set(r.collection, list);
    }
    return groups.map((g) => appTable(g.collection, g.rows, Number(g.bytes), g.users, sampleOf.get(g.collection) ?? []));
  } finally {
    await client.end().catch(() => {});
  }
}

async function mongoSchema(db: DatabaseRecord): Promise<Schema> {
  return withMongo(db, async (database) => {
    const infos = (await database.listCollections({}, { nameOnly: false }).toArray()).filter((c) => !c.name.startsWith("system."));
    const tables: Table[] = [];
    for (const info of infos.sort((a, b) => a.name.localeCompare(b.name))) {
      const coll = database.collection(info.name);
      const isView = info.type === "view";
      const [count, sample] = await Promise.all([
        isView ? Promise.resolve(null) : coll.estimatedDocumentCount(),
        coll.aggregate([{ $sample: { size: SAMPLE_DOCS } }]).toArray(),
      ]);
      const columns = sampleColumns(sample);
      tables.push({ name: info.name, kind: isView ? "view" : "collection", rows: count, bytes: null, columns });
    }

    // MongoDB has no foreign keys: guess links from names like userId / user_id -> "users"._id
    const names = new Map(tables.map((t) => [t.name.toLowerCase(), t.name]));
    const relations: Relation[] = [];
    for (const t of tables) {
      for (const c of t.columns) {
        if (c.name === "_id" || !/objectId/.test(c.type)) continue;
        const base = c.name.replace(/(_ids?|Ids?)$/, "").toLowerCase();
        if (!base || base === c.name.toLowerCase()) continue;
        const target = [base, `${base}s`, `${base}es`, base.replace(/y$/, "ies")].map((n) => names.get(n)).find(Boolean);
        if (!target) continue;
        c.fk = { table: target, column: "_id" };
        relations.push({ name: `${t.name}.${c.name}`, from: { table: t.name, columns: [c.name] }, to: { table: target, columns: ["_id"] }, guessed: true });
      }
    }
    return { engine: "mongo", tables, relations };
  });
}

const ejson = (v: unknown) => BSON.EJSON.serialize({ v } as BSON.Document, { relaxed: true }).v;

async function mongoQuery(db: DatabaseRecord, input: string): Promise<QueryResult[]> {
  const op = parseMongo(input);
  return withMongo(db, async (database) => {
    if (op.kind === "showCollections" || (op.kind === "db" && op.method === "getCollectionNames")) {
      const names = (await database.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
      return [{ command: "show collections", rowCount: names.length, value: names }];
    }
    if (op.kind === "db") {
      if (op.method === "createCollection") {
        if (typeof op.args[0] !== "string") throw new ParseError("createCollection needs a name in quotes");
        await database.createCollection(op.args[0], (op.args[1] as Document) ?? {});
        return [{ command: "createCollection", rowCount: null, value: { ok: 1 } }];
      }
      return [{ command: "runCommand", rowCount: null, value: ejson(await database.command((op.args[0] as Document) ?? {})) }];
    }

    const coll = database.collection(op.collection);
    const [a0, a1, a2] = op.call.args as [Document | undefined, Document | undefined, Document | undefined];
    const docs = (list: unknown[], truncated = false): QueryResult[] => [
      { command: op.call.method, rowCount: list.length, documents: list.map(ejson), truncated },
    ];
    const value = (v: unknown): QueryResult[] => [{ command: op.call.method, rowCount: null, value: ejson(v) }];

    switch (op.call.method) {
      case "find":
      case "aggregate": {
        const cursor = op.call.method === "find" ? coll.find(a0 ?? {}, { projection: a1 }) : coll.aggregate((a0 as unknown as Document[]) ?? []);
        let limit = 100;
        for (const c of op.chain) {
          const arg = c.args[0];
          if (c.method === "limit" && typeof arg === "number") limit = Math.min(Math.max(arg, 1), MAX_ROWS);
          else if (c.method === "skip" && typeof arg === "number") cursor.skip(arg);
          else if (c.method === "sort" && op.call.method === "find") (cursor as ReturnType<typeof coll.find>).sort(arg as Document);
          else if (c.method === "project" || c.method === "projection") (cursor as ReturnType<typeof coll.find>).project(arg as Document);
          else if (c.method === "toArray" || c.method === "pretty") continue;
          else if (c.method === "count" && op.call.method === "find") return value(await coll.countDocuments(a0 ?? {}));
          else throw new ParseError(`.${c.method}() is not supported here; use limit, skip, sort, project`);
        }
        const list = await cursor.limit(limit + 1).toArray();
        return docs(list.slice(0, limit), list.length > limit);
      }
      case "findOne":
        return docs([await coll.findOne(a0 ?? {}, { projection: a1 })].filter((d) => d !== null));
      case "insertOne":
        return value(await coll.insertOne(a0 ?? {}));
      case "insertMany":
        return value(await coll.insertMany((a0 as unknown as Document[]) ?? []));
      case "updateOne":
        return value(await coll.updateOne(a0 ?? {}, a1 ?? {}, a2));
      case "updateMany":
        return value(await coll.updateMany(a0 ?? {}, a1 ?? {}, a2));
      case "replaceOne":
        return value(await coll.replaceOne(a0 ?? {}, a1 ?? {}, a2));
      case "deleteOne":
        return value(await coll.deleteOne(a0 ?? {}));
      case "deleteMany":
        return value(await coll.deleteMany(a0 ?? {}));
      case "countDocuments":
        return value(await coll.countDocuments(a0 ?? {}));
      case "estimatedDocumentCount":
        return value(await coll.estimatedDocumentCount());
      case "distinct":
        if (typeof a0 !== "string") throw new ParseError("distinct needs a field name in quotes");
        return value(await coll.distinct(a0, (a1 as Document) ?? {}));
      case "createIndex":
        return value(await coll.createIndex((a0 as Document) ?? {}, a1));
      case "getIndexes":
        return docs(await coll.listIndexes().toArray());
      case "drop":
        return value(await coll.drop());
      default:
        throw new ParseError(
          `${op.call.method}() is not supported. Try find, findOne, aggregate, insertOne, insertMany, updateOne, updateMany, ` +
            "replaceOne, deleteOne, deleteMany, countDocuments, distinct, createIndex, getIndexes, drop",
        );
    }
  });
}

// ======================= Redis =======================

const MAX_KEYS = 500;

async function redisSchema(db: DatabaseRecord): Promise<Schema> {
  // The app user may not SCAN (it would see other apps' key names), so list with the admin
  // connection, restricted to this database's prefix.
  const a = await redisAdmin();
  const prefix = keyPrefix(db.name);
  const names: string[] = [];
  let cursor = "0";
  do {
    const [next, batch] = (await a.sendCommand(["SCAN", cursor, "MATCH", `${prefix}*`, "COUNT", "1000"])) as [string, string[]];
    names.push(...batch);
    cursor = next;
  } while (cursor !== "0" && names.length < MAX_KEYS);
  const unique = [...new Set(names)].sort().slice(0, MAX_KEYS);
  const keys = await Promise.all(unique.map(async (key): Promise<RedisKey> => {
    const [type, pttl, bytes] = await Promise.all([
      a.sendCommand(["TYPE", key]) as Promise<string>,
      a.sendCommand(["PTTL", key]) as Promise<number>,
      (a.sendCommand(["MEMORY", "USAGE", key]) as Promise<number | null>).catch(() => null),
    ]);
    return { key, type, ttl: pttl >= 0 ? Math.ceil(pttl / 1000) : null, bytes };
  }));
  return { engine: "redis", tables: [], relations: [], keyPrefix: prefix, keys, keysTruncated: cursor !== "0" || names.length > MAX_KEYS };
}

/** Make a Redis reply JSON-friendly and keep huge replies small. */
function redisValue(v: unknown): { value: unknown; truncated: boolean } {
  let truncated = false;
  const walk = (x: unknown): unknown => {
    if (Buffer.isBuffer(x)) return x.toString("utf8");
    if (Array.isArray(x)) {
      if (x.length > MAX_ROWS) truncated = true;
      return x.slice(0, MAX_ROWS).map(walk);
    }
    if (x instanceof Map) return Object.fromEntries([...x.entries()].map(([k, val]) => [String(k), walk(val)]));
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, walk(val)]));
    return x;
  };
  return { value: walk(v), truncated };
}

async function redisQuery(db: DatabaseRecord, text: string): Promise<QueryResult[]> {
  const commands = parseRedisScript(text);
  const client = await redisUser(db, decrypt(db.passwordEnc));
  try {
    const results: QueryResult[] = [];
    for (const { line, args } of commands) {
      let reply: unknown;
      try {
        reply = await Promise.race([
          client.sendCommand(args),
          new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${TIMEOUT_MS / 1000} s`)), TIMEOUT_MS)),
        ]);
      } catch (err) {
        const msg = (err as Error).message;
        const hint = /NOPERM.*key/i.test(msg) ? ` (keys in this database must start with "${keyPrefix(db.name)}")` : "";
        // Earlier lines already ran (and may have changed data): return their results with the error.
        throw Object.assign(new Error(`Line ${line}, ${args[0].toUpperCase()}: ${msg}${hint}`), { statusCode: 400, partialResults: results });
      }
      const { value, truncated } = redisValue(reply);
      results.push({ command: args.slice(0, 2).join(" "), rowCount: Array.isArray(value) ? value.length : null, value, truncated });
    }
    return results;
  } finally {
    await Promise.resolve(client.destroy()).catch(() => {});
  }
}

// ======================= public API =======================

export function getSchema(db: DatabaseRecord): Promise<Schema> {
  if (db.engine === "redis") return redisSchema(db);
  return db.engine === "postgres" ? pgSchema(db) : mongoSchema(db);
}

export async function runQuery(db: DatabaseRecord, text: string): Promise<{ results: QueryResult[]; durationMs: number }> {
  const start = performance.now();
  const results =
    db.engine === "postgres" ? await pgQuery(db, text) : db.engine === "mongo" ? await mongoQuery(db, text) : await redisQuery(db, text);
  return { results, durationMs: Math.round((performance.now() - start) * 10) / 10 };
}
