import pg from "pg";
import { config } from "../config.js";
import type { DatabaseRecord } from "../meta.js";
import type { Engine } from "./types.js";

const { escapeIdentifier, escapeLiteral } = pg;

/** Superuser pool on the maintenance database, used for CREATE/DROP. */
const admin = new pg.Pool({
  host: config.postgres.host,
  port: config.postgres.port,
  user: config.postgres.user,
  password: config.postgres.password,
  database: "postgres",
  max: 2,
});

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
    pool.on("error", () => {
      /* broken idle connection: the next ping reconnects */
    });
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
      external: `postgresql://${auth}@${config.publicHost}:${config.publicPostgresPort}/${db.name}?sslmode=require`,
      internal: `postgresql://${auth}@postgres:5432/${db.name}`,
    };
  },

  async close() {
    await Promise.allSettled([...probes.values()].map((p) => p.end()));
    probes.clear();
    await admin.end();
  },
};
