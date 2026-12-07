import { MongoClient } from "mongodb";
import { externalHost, tlsParams } from "../certificate.js";
import { config } from "../config.js";
import type { DatabaseRecord } from "../meta.js";
import type { Engine } from "./types.js";

function url(user: string, password: string, authSource: string): string {
  return `mongodb://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${config.mongo.host}:${config.mongo.port}/?authSource=${authSource}`;
}

const tlsOptions = config.mongo.tls ? { tls: true, tlsAllowInvalidCertificates: true } : {};

/** Root client, used for createUser / dropDatabase. */
const admin = new MongoClient(url(config.mongo.user, config.mongo.password, "admin"), {
  maxPoolSize: 2,
  serverSelectionTimeoutMS: 10_000,
  ...tlsOptions,
});

/** Has MongoDB load its certificate files again (a renewed certificate), without dropping connections. */
export async function reloadMongoTls(): Promise<void> {
  await admin.db("admin").command({ rotateCertificates: 1 });
}

/** One persistent client per app database, authenticating as the app's own user. */
const probes = new Map<string, MongoClient>();

function probeFor(db: DatabaseRecord, password: string, timeoutMs: number): MongoClient {
  let client = probes.get(db.id);
  if (!client) {
    client = new MongoClient(url(db.username, password, db.name), {
      maxPoolSize: 1,
      serverSelectionTimeoutMS: timeoutMs,
      connectTimeoutMS: timeoutMs,
      socketTimeoutMS: timeoutMs,
      ...tlsOptions,
    });
    probes.set(db.id, client);
  }
  return client;
}

export const mongoEngine: Engine = {
  async create(name, username, password) {
    // In MongoDB a database exists as soon as it has a user or data; the user lives in that database.
    await admin.db(name).command({
      createUser: username,
      pwd: password,
      roles: [{ role: "dbOwner", db: name }],
    });
  },

  async drop(name, username) {
    const db = admin.db(name);
    await db.command({ dropUser: username }).catch((err) => {
      if (err?.codeName !== "UserNotFound") throw err;
    });
    await db.dropDatabase();
  },

  async setPassword(name, username, password) {
    // Connections already logged in stay open until they close; new ones need the new password.
    await admin.db(name).command({ updateUser: username, pwd: password });
  },

  async pause(name, username) {
    // MongoDB can't switch a user off, so remove it (its data stays) and end its sessions.
    // Resume creates it again with the same password, stored encrypted by Heaven.
    await admin.db(name).command({ dropUser: username }).catch((err) => {
      if (err?.codeName !== "UserNotFound") throw err;
    });
    await admin.db("admin").command({ killAllSessionsByPattern: [{ users: [{ user: username, db: name }] }] }).catch(() => {});
  },

  async resume(name, username, password) {
    await admin.db(name).command({ createUser: username, pwd: password, roles: [{ role: "dbOwner", db: name }] }).catch(async (err) => {
      if (err?.code !== 51003) throw err; // already there: make sure it has the stored password
      await admin.db(name).command({ updateUser: username, pwd: password, roles: [{ role: "dbOwner", db: name }] });
    });
  },

  async size(name) {
    const s = await admin.db(name).command({ dbStats: 1 });
    return { bytes: Number(s.storageSize ?? 0) + Number(s.indexSize ?? 0), items: Number(s.collections ?? 0) };
  },

  async ping(db, password, timeoutMs) {
    const client = probeFor(db, password, timeoutMs);
    await client.connect(); // no-op once connected
    const start = performance.now();
    await client.db(db.name).command({ ping: 1 }, { timeoutMS: timeoutMs });
    return performance.now() - start;
  },

  async forget(dbId) {
    const client = probes.get(dbId);
    probes.delete(dbId);
    await client?.close().catch(() => {});
  },

  connectionInfo(db, password) {
    const auth = `${encodeURIComponent(db.username)}:${encodeURIComponent(password)}`;
    return {
      external: `mongodb://${auth}@${externalHost()}:${config.publicMongoPort}/${db.name}?authSource=${db.name}&${tlsParams().mongo}`,
      internal: `mongodb://${auth}@mongo:27017/${db.name}?authSource=${db.name}&tls=true&tlsAllowInvalidCertificates=true`,
    };
  },

  async close() {
    await Promise.allSettled([...probes.values()].map((c) => c.close()));
    probes.clear();
    await admin.close();
  },
};
