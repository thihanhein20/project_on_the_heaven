import type { FastifyBaseLogger } from "fastify";
import type pg from "pg";

/**
 * Keeps a broken Postgres connection from taking the whole panel down.
 *
 * When Postgres restarts, or terminates a connection, `pg` emits an "error" event: on the pool for an
 * idle connection, and on the client itself for one that is checked out (`pool.connect()`). With no
 * listener Node treats it as an unhandled 'error' event and the process exits. The listeners here log
 * it and carry on: pg-pool has already dropped the idle connection, a checked-out one fails its query
 * and is dropped when it is released, and the next query opens a new connection.
 */

type Level = "warn" | "debug";
let log: Pick<FastifyBaseLogger, Level> | null = null;

/** Sends these messages to the Fastify logger (before this, they go to stderr). */
export function setPgLogger(l: Pick<FastifyBaseLogger, Level>) {
  log = l;
}

function report(level: Level, err: Error, label: string) {
  const msg = `${label}: lost a Postgres connection (${err.message}); the next query reconnects`;
  if (log) log[level]({ err }, msg);
  else if (level === "warn") console.warn(msg);
}

/** Logs a pool's connection errors instead of crashing. `debug` for pools whose errors are expected. */
export function guardPool<P extends pg.Pool>(pool: P, label: string, level: Level = "warn"): P {
  pool.on("error", (err) => report(level, err, label));
  // A checked-out client has no pool listener: its query rejects, so the caller sees the error.
  pool.on("connect", (client) => {
    client.on("error", () => {});
  });
  return pool;
}

/** Same for a client opened on its own (`new pg.Client`). Its queries still reject. */
export function guardClient<C extends pg.Client>(client: C, label: string, level: Level = "debug"): C {
  client.on("error", (err) => report(level, err, label));
  return client;
}
