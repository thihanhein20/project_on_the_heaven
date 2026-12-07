import pg from "pg";
import { externalHost, tlsParams } from "../certificate.js";
import { config } from "../config.js";
import type { DatabaseRecord } from "../meta.js";
import { guardClient, guardPool } from "../pg-errors.js";
import type { Engine } from "./types.js";

const { escapeIdentifier, escapeLiteral } = pg;

/** Superuser pool on the maintenance database, used for CREATE/DROP. */
const admin = guardPool(new pg.Pool({
  host: config.postgres.host,
  port: config.postgres.port,
  user: config.postgres.user,
  password: config.postgres.password,
  database: "postgres",
  max: 2,
}), "postgres admin");

/** Has PostgreSQL load its certificate files again (a renewed certificate). New connections get the new one. */
export async function reloadPostgresTls(): Promise<void> {
  await admin.query("SELECT pg_reload_conf()");
}

/** One small persistent pool per app database, connecting as the app's own user. */
const probes = new Map<string, pg.Pool>();

function probeFor(db: DatabaseRecord, password: string, timeoutMs: number): pg.Pool {
  let pool = probes.get(db.id);
  if (!pool) {
    pool = new pg.Pool({
      host: config.postgres.host,
      port: config.postgres.port,
      user: db.username,
      password,
      database: db.name,
      max: 1,
      idleTimeoutMillis: 0,
      connectionTimeoutMillis: timeoutMs,
      query_timeout: timeoutMs,
      ssl: config.postgres.ssl ? { rejectUnauthorized: false } : undefined,
    });
    // Broken connections are expected here (password rotation ends them): the next ping reconnects.
    guardPool(pool, `postgres probe ${db.name}`, "debug");
    probes.set(db.id, pool);
  }
  return pool;
}

export const postgresEngine: Engine = {
  async create(name, username, password) {
    const db = escapeIdentifier(name);
    const user = escapeIdentifier(username);
    await admin.query(`CREATE ROLE ${user} LOGIN PASSWORD ${escapeLiteral(password)}`);
    try {
      // CREATE DATABASE cannot run inside a transaction, so roll back by hand on failure.
      await admin.query(`CREATE DATABASE ${db} OWNER ${user}`);
      // By default every role may connect to every database; lock it to the owner.
      await admin.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
    } catch (err) {
      await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${user}`).catch(() => {});
      throw err;
    }
  },

  async drop(name, username) {
    await admin.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(name)} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${escapeIdentifier(username)}`);
  },

  async setPassword(_name, username, password) {
    await admin.query(`ALTER ROLE ${escapeIdentifier(username)} PASSWORD ${escapeLiteral(password)}`);
    // Sessions opened with the old password stay logged in otherwise.
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1", [username]);
  },

  async pause(_name, username) {
    await admin.query(`ALTER ROLE ${escapeIdentifier(username)} NOLOGIN`);
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1", [username]);
  },

  async resume(_name, username) {
    await admin.query(`ALTER ROLE ${escapeIdentifier(username)} LOGIN`);
  },

  async size(name) {
    const { rows } = await admin.query("SELECT pg_database_size($1)::bigint AS bytes", [name]);
    // Counting tables needs a connection to that database; the admin pool is on "postgres".
    const client = guardClient(new pg.Client({
      host: config.postgres.host, port: config.postgres.port,
      user: config.postgres.user, password: config.postgres.password, database: name,
    }), `postgres size ${name}`);
    let items: number | undefined;
    try {
      await client.connect();
      const r = await client.query(
        "SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'",
      );
      items = r.rows[0].n;
    } catch {
      /* size alone is still useful */
    } finally {
      await client.end().catch(() => {});
    }
    return { bytes: Number(rows[0].bytes), items };
  },

  async ping(db, password, timeoutMs) {
    const pool = probeFor(db, password, timeoutMs);
    const client = await pool.connect();
    try {
      const start = performance.now();
      await client.query("SELECT 1");
      const ms = performance.now() - start;
      client.release();
      return ms;
    } catch (err) {
      client.release(true); // destroy the connection, don't reuse it
      throw err;
    }
  },

  async forget(dbId) {
    const pool = probes.get(dbId);
    probes.delete(dbId);
    await pool?.end().catch(() => {});
  },

  connectionInfo(db, password) {
    const auth = `${encodeURIComponent(db.username)}:${encodeURIComponent(password)}`;
    return {
      external: `postgresql://${auth}@${externalHost()}:${config.publicPostgresPort}/${db.name}?${tlsParams().postgres}`,
      internal: `postgresql://${auth}@postgres:5432/${db.name}`,
    };
  },

  async close() {
    await Promise.allSettled([...probes.values()].map((p) => p.end()));
    probes.clear();
    await admin.end();
  },
};
