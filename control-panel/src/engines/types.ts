import type { DatabaseRecord } from "../meta.js";

export interface ConnectionInfo {
  /** For apps on the internet (uses PUBLIC_HOST). */
  external: string;
  /** For apps running on the same server inside the Docker network "heaven_net". */
  internal: string;
  /** Redis only: every key the app uses must start with this. */
  keyPrefix?: string;
}

export interface SizeInfo {
  /** Space the database takes: on disk for Postgres/MongoDB, in memory for Redis. */
  bytes: number;
  /** Tables, collections or keys. */
  items?: number;
  /** True when only part of the data was measured (very many Redis keys). */
  approximate?: boolean;
}

export interface Engine {
  /** Create the database and a user that can only access that database. */
  create(name: string, username: string, password: string): Promise<void>;
  /** Drop the database and its user. Safe to call if they are already gone. */
  drop(name: string, username: string): Promise<void>;
  /** Give the app user a new password. Postgres and Redis also disconnect its current sessions. */
  setPassword(name: string, username: string, password: string): Promise<void>;
  /** Stop the user from logging in and end its sessions. The data is not touched. Safe to repeat. */
  pause(name: string, username: string): Promise<void>;
  /** Let the user log in again with the same password. Safe to repeat. */
  resume(name: string, username: string, password: string): Promise<void>;
  /** How much space the database uses (measured as the admin user). */
  size(name: string): Promise<SizeInfo>;
  /** Run a trivial query as the app user; resolves to round-trip time in ms. */
  ping(db: DatabaseRecord, password: string, timeoutMs: number): Promise<number>;
  /** Forget any cached connection for this database. */
  forget(dbId: string): Promise<void>;
  connectionInfo(db: DatabaseRecord, password: string): ConnectionInfo;
  close(): Promise<void>;
}
