import type { DatabaseRecord } from "../meta.js";

export interface ConnectionInfo {
  /** For apps on the internet (uses PUBLIC_HOST). */
  external: string;
  /** For apps running on the same server inside the Docker network "heaven_net". */
  internal: string;
  /** Redis only: every key the app uses must start with this. */
  keyPrefix?: string;
}

export interface Engine {
  /** Create the database and a user that can only access that database. */
  create(name: string, username: string, password: string): Promise<void>;
  /** Drop the database and its user. Safe to call if they are already gone. */
  drop(name: string, username: string): Promise<void>;
  /** Run a trivial query as the app user; resolves to round-trip time in ms. */
  ping(db: DatabaseRecord, password: string, timeoutMs: number): Promise<number>;
  /** Forget any cached connection for this database. */
  forget(dbId: string): Promise<void>;
  connectionInfo(db: DatabaseRecord, password: string): ConnectionInfo;
  close(): Promise<void>;
}
