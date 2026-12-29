import { config } from "./config.js";
import { decrypt, encrypt, hashPassword, randomToken, sha256 } from "./crypto.js";
import { meta } from "./meta.js";

/**
 * Accounts, roles and permissions.
 *
 *  - Super admin: everything, including other super admins and security settings (require 2FA).
 *  - Admin: everything except super admin accounts and security settings.
 *  - Custom roles: a chosen set of permissions, on all databases and buckets or only chosen ones.
 */
export const PERMISSIONS = {
  "databases.view": "See databases, their health and connection details (passwords hidden)",
  "databases.credentials": "See database passwords in the connection strings",
  "databases.query": "Browse tables and keys, view diagrams and run queries",
  "databases.create": "Create new databases",
  "databases.rotate": "Give a database user a new password",
  "databases.delete": "Pause, resume and delete databases",
  "buckets.view": "See buckets and download their files",
  "buckets.write": "Upload, move and delete files",
  "buckets.create": "Create new buckets",
  "buckets.manage": "See and replace a bucket's API key, change visibility, delete buckets",
  "apps.view": "See apps, their users and usage",
  "apps.unlock": "Ask an app user's phone to unlock their encrypted data, to view it read-only for a few minutes",
  "apps.manage": "Create, pause and delete apps, change their limits, block or delete their users",
  "server.view": "See the Server page (CPU, disk, memory, containers, sizes, backups)",
  "activity.view": "See the Activity history",
  "users.manage": "Manage accounts and roles",
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];
/** Only built-in roles can manage accounts: a custom role can't hand out more than it has. */
export const CUSTOM_ROLE_PERMISSIONS = ALL_PERMISSIONS.filter((p) => p !== "users.manage");

export type Builtin = "super_admin" | "admin";

/** Who is making a request, with everything needed to check what they may do. */
export interface Principal {
  kind: "user" | "server-key";
  userId: string | null;
  email: string;
  name: string;
  role: { id: string | null; name: string; builtin: Builtin | null };
  permissions: Set<Permission>;
  /** True: every database and bucket. False: only the ids below. */
  scopeAll: boolean;
  databases: Set<string>;
  buckets: Set<string>;
  totpEnabled: boolean;
  mustChangePassword: boolean;
}

export const isSuperAdmin = (p: Principal) => p.role.builtin === "super_admin";

export function can(p: Principal, perm: Permission): boolean {
  return p.permissions.has(perm);
}

export function canDatabase(p: Principal, perm: Permission, dbId: string): boolean {
  return p.permissions.has(perm) && (p.scopeAll || p.databases.has(dbId));
}

export function canBucket(p: Principal, perm: Permission, bucketId: string): boolean {
  return p.permissions.has(perm) && (p.scopeAll || p.buckets.has(bucketId));
}

/** The admin password from .env, used by scripts (backup.sh, deploys) as a Bearer token. */
export function serverKeyPrincipal(): Principal {
  return {
    kind: "server-key", userId: null, email: "server key", name: "Server key (scripts)",
    role: { id: null, name: "Super admin", builtin: "super_admin" },
    permissions: new Set(ALL_PERMISSIONS), scopeAll: true, databases: new Set(), buckets: new Set(),
    totpEnabled: false, mustChangePassword: false,
  };
}

// ---------- schema ----------

export async function migrateAccounts(): Promise<void> {
  await meta.query(`
    CREATE TABLE IF NOT EXISTS roles (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name        text NOT NULL UNIQUE,
      description text NOT NULL DEFAULT '',
      builtin     text UNIQUE CHECK (builtin IN ('super_admin', 'admin')),
      permissions text[] NOT NULL DEFAULT '{}',
      scope_all   boolean NOT NULL DEFAULT true,
      created_at  timestamptz NOT NULL DEFAULT now()
    );

    -- Which databases / buckets a role covers when scope_all is false.
    CREATE TABLE IF NOT EXISTS role_resources (
      role_id     uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      database_id uuid REFERENCES databases(id) ON DELETE CASCADE,
      bucket_id   uuid REFERENCES buckets(id) ON DELETE CASCADE,
      CHECK ((database_id IS NULL) <> (bucket_id IS NULL))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS role_resources_db ON role_resources (role_id, database_id) WHERE database_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS role_resources_bucket ON role_resources (role_id, bucket_id) WHERE bucket_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS users (
      id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email                text NOT NULL UNIQUE,
      name                 text NOT NULL,
      password_hash        text NOT NULL,
      role_id              uuid NOT NULL REFERENCES roles(id),
      active               boolean NOT NULL DEFAULT true,
      must_change_password boolean NOT NULL DEFAULT false,
      totp_secret_enc      text,
      totp_enabled         boolean NOT NULL DEFAULT false,
      totp_last_step       bigint,
      recovery_codes       text[] NOT NULL DEFAULT '{}',
      created_at           timestamptz NOT NULL DEFAULT now(),
      last_login_at        timestamptz
    );

    -- Logged-in browsers. Only a hash of the cookie is stored.
    CREATE TABLE IF NOT EXISTS sessions (
      id_hash    text PRIMARY KEY,
      user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      ip         text,
      user_agent text
    );
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
    -- Last time the person actually did something (not the dashboard's automatic refresh).
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at timestamptz NOT NULL DEFAULT now();

    CREATE TABLE IF NOT EXISTS settings (
      key   text PRIMARY KEY,
      value jsonb NOT NULL
    );
  `);

  // Built-in roles always have every permission (also ones added in later versions).
  for (const [builtin, name, description] of [
    ["super_admin", "Super admin", "Everything, including other super admins and security settings"],
    ["admin", "Admin", "Everything except super admin accounts and security settings"],
  ] as const) {
    await meta.query(
      `INSERT INTO roles (name, description, builtin, permissions, scope_all) VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (builtin) DO UPDATE SET permissions = EXCLUDED.permissions, scope_all = true`,
      [name, description, builtin, ALL_PERMISSIONS],
    );
  }
}

/** On a fresh install, the first super admin is created from ADMIN_EMAIL / ADMIN_PASSWORD. */
export async function ensureFirstSuperAdmin(): Promise<string | null> {
  const { rows } = await meta.query("SELECT count(*)::int AS n FROM users");
  if (rows[0].n > 0) return null;
  const email = config.adminEmail;
  await meta.query(
    `INSERT INTO users (email, name, password_hash, role_id)
     VALUES ($1, 'Super admin', $2, (SELECT id FROM roles WHERE builtin = 'super_admin'))`,
    [email, hashPassword(config.adminPassword)],
  );
  return email;
}

// ---------- settings ----------

export interface Settings {
  require2fa: boolean;
  /** Log out after this many minutes without clicks or typing (0 = never). */
  idleMinutes: number;
}

export const IDLE_CHOICES = [0, 5, 10, 15, 30, 60] as const;
const DEFAULT_SETTINGS: Settings = { require2fa: false, idleMinutes: 15 };

// Read on every request, so keep them for a few seconds.
let settingsCache: { value: Settings; at: number } | null = null;

export async function getSettings(): Promise<Settings> {
  if (settingsCache && Date.now() - settingsCache.at < 5000) return settingsCache.value;
  const { rows } = await meta.query("SELECT key, value FROM settings");
  const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const value: Settings = {
    require2fa: stored.require_2fa === true,
    idleMinutes: IDLE_CHOICES.includes(stored.idle_minutes) ? stored.idle_minutes : DEFAULT_SETTINGS.idleMinutes,
  };
  settingsCache = { value, at: Date.now() };
  return value;
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const keys: [string, unknown][] = [];
  if (patch.require2fa !== undefined) keys.push(["require_2fa", patch.require2fa]);
  if (patch.idleMinutes !== undefined) keys.push(["idle_minutes", patch.idleMinutes]);
  for (const [key, value] of keys) {
    await meta.query(
      "INSERT INTO settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [key, JSON.stringify(value)],
    );
  }
  settingsCache = null;
  return getSettings();
}

// ---------- users ----------

export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  role_id: string;
  active: boolean;
  must_change_password: boolean;
  totp_secret_enc: string | null;
  totp_enabled: boolean;
  totp_last_step: string | null;
  recovery_codes: string[];
  created_at: Date;
  last_login_at: Date | null;
}

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export async function findUserByEmail(email: string): Promise<UserRow | null> {
  const { rows } = await meta.query("SELECT * FROM users WHERE email = $1", [normalizeEmail(email)]);
  return rows[0] ?? null;
}

export async function getUser(id: string): Promise<UserRow | null> {
  const { rows } = await meta.query("SELECT * FROM users WHERE id = $1", [id]);
  return rows[0] ?? null;
}

/** Loads an account with its role and scope; null if it doesn't exist or is deactivated. */
export async function loadPrincipal(userId: string): Promise<Principal | null> {
  const { rows } = await meta.query(
    `SELECT u.id, u.email, u.name, u.active, u.totp_enabled, u.must_change_password,
            r.id AS role_id, r.name AS role_name, r.builtin, r.permissions, r.scope_all,
            coalesce((SELECT array_agg(database_id) FROM role_resources WHERE role_id = r.id AND database_id IS NOT NULL), '{}') AS dbs,
            coalesce((SELECT array_agg(bucket_id) FROM role_resources WHERE role_id = r.id AND bucket_id IS NOT NULL), '{}') AS bkts
     FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1`,
    [userId],
  );
  const r = rows[0];
  if (!r || !r.active) return null;
  return {
    kind: "user", userId: r.id, email: r.email, name: r.name,
    role: { id: r.role_id, name: r.role_name, builtin: r.builtin },
    permissions: new Set((r.permissions as string[]).filter((p): p is Permission => p in PERMISSIONS)),
    scopeAll: r.scope_all,
    databases: new Set(r.dbs), buckets: new Set(r.bkts),
    totpEnabled: r.totp_enabled, mustChangePassword: r.must_change_password,
  };
}

/** Number of active super admins other than `exceptUserId`. */
export async function otherActiveSuperAdmins(exceptUserId: string): Promise<number> {
  const { rows } = await meta.query(
    `SELECT count(*)::int AS n FROM users u JOIN roles r ON r.id = u.role_id
     WHERE r.builtin = 'super_admin' AND u.active AND u.id <> $1`,
    [exceptUserId],
  );
  return rows[0].n;
}

export async function setPassword(userId: string, password: string, mustChange: boolean): Promise<void> {
  await meta.query("UPDATE users SET password_hash = $2, must_change_password = $3 WHERE id = $1", [userId, hashPassword(password), mustChange]);
}

export async function resetTwoFactor(userId: string): Promise<void> {
  await meta.query(
    "UPDATE users SET totp_enabled = false, totp_secret_enc = NULL, totp_last_step = NULL, recovery_codes = '{}' WHERE id = $1",
    [userId],
  );
}

export const totpSecretOf = (u: UserRow) => (u.totp_secret_enc ? decrypt(u.totp_secret_enc) : null);
export const encryptSecret = encrypt;

// ---------- sessions ----------

export const SESSION_HOURS = 12;

export async function createSession(userId: string, ip: string, userAgent: string | undefined): Promise<{ token: string; expires: Date }> {
  const token = randomToken();
  const expires = new Date(Date.now() + SESSION_HOURS * 3600 * 1000);
  await meta.query(
    "INSERT INTO sessions (id_hash, user_id, expires_at, ip, user_agent) VALUES ($1, $2, $3, $4, $5)",
    [sha256(token), userId, expires, ip, (userAgent ?? "").slice(0, 300)],
  );
  await meta.query("UPDATE users SET last_login_at = now() WHERE id = $1", [userId]);
  return { token, expires };
}

const LAST_SEEN_STEP_MS = 30_000;

/**
 * Whether a session has been inactive for longer than the "log out after inactivity" setting (0 = never).
 * Two clocks count, and either one ends the session:
 * - `lastSeenAt`, the server's own record of the session's last activity. It covers clients that report
 *   nothing (the API, apps), a dashboard tab closed overnight and opened again, and a stolen cookie.
 * - `idleMs`, how long ago the person last clicked or typed, as reported by the dashboard. It covers a
 *   dashboard left open, whose automatic refresh keeps sending requests.
 */
export function inactiveTooLong(lastSeenAt: number, idleMs: number, idleMinutes: number, now = Date.now()): boolean {
  if (idleMinutes <= 0) return false;
  const limit = idleMinutes * 60_000;
  // lastSeenAt is written at most every LAST_SEEN_STEP_MS, so it can be that much behind.
  return now - lastSeenAt > limit + LAST_SEEN_STEP_MS || idleMs > limit;
}

/**
 * The account behind a session cookie, or why there is none.
 * `idleMs` is how long ago the person last clicked or typed, as reported by the dashboard
 * (requests without it, like the API or opening a file link, count as activity).
 */
export async function sessionUser(token: string, idleMs = 0): Promise<{ userId: string } | { ended: "idle"; userId: string } | null> {
  const hash = sha256(token);
  const { rows } = await meta.query("SELECT user_id, last_seen_at FROM sessions WHERE id_hash = $1 AND expires_at > now()", [hash]);
  const s = rows[0];
  if (!s) return null;
  const { idleMinutes } = await getSettings();
  const now = Date.now();
  const reportedIdle = Math.min(Math.max(0, idleMs), 24 * 3600 * 1000);
  const lastSeenAt = (s.last_seen_at as Date).getTime();
  if (inactiveTooLong(lastSeenAt, reportedIdle, idleMinutes, now)) {
    await meta.query("DELETE FROM sessions WHERE id_hash = $1", [hash]);
    return { ended: "idle", userId: s.user_id };
  }
  // Only moves forward: an automatic refresh that reports an older click doesn't turn the clock back.
  // Written when it moved noticeably, so most requests don't write.
  const activeAt = now - reportedIdle;
  if (activeAt - lastSeenAt > LAST_SEEN_STEP_MS) {
    await meta.query("UPDATE sessions SET last_seen_at = $2 WHERE id_hash = $1", [hash, new Date(activeAt)]);
  }
  return { userId: s.user_id };
}

export async function deleteSession(token: string): Promise<void> {
  await meta.query("DELETE FROM sessions WHERE id_hash = $1", [sha256(token)]);
}

/** Logs an account out everywhere, optionally keeping the current browser. */
export async function deleteSessionsOf(userId: string, keepToken?: string): Promise<void> {
  await meta.query("DELETE FROM sessions WHERE user_id = $1 AND id_hash <> $2", [userId, keepToken ? sha256(keepToken) : ""]);
}

export async function pruneSessions(): Promise<number> {
  const { rowCount } = await meta.query("DELETE FROM sessions WHERE expires_at < now()");
  return rowCount ?? 0;
}

// ---------- roles ----------

export interface RoleView {
  id: string;
  name: string;
  description: string;
  builtin: Builtin | null;
  permissions: Permission[];
  scopeAll: boolean;
  databases: { id: string; name: string; engine: string }[];
  buckets: { id: string; name: string }[];
  users: number;
}

export async function listRoles(): Promise<RoleView[]> {
  const { rows } = await meta.query(`
    SELECT r.*,
      (SELECT count(*)::int FROM users u WHERE u.role_id = r.id) AS users,
      coalesce((SELECT json_agg(json_build_object('id', d.id, 'name', d.name, 'engine', d.engine) ORDER BY d.name)
                FROM role_resources rr JOIN databases d ON d.id = rr.database_id WHERE rr.role_id = r.id), '[]') AS dbs,
      coalesce((SELECT json_agg(json_build_object('id', b.id, 'name', b.name) ORDER BY b.name)
                FROM role_resources rr JOIN buckets b ON b.id = rr.bucket_id WHERE rr.role_id = r.id), '[]') AS bkts
    FROM roles r
    ORDER BY CASE r.builtin WHEN 'super_admin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, r.name`);
  return rows.map((r) => ({
    id: r.id, name: r.name, description: r.description, builtin: r.builtin,
    permissions: r.permissions, scopeAll: r.scope_all, databases: r.dbs, buckets: r.bkts, users: r.users,
  }));
}

export async function getRole(id: string): Promise<{ id: string; name: string; builtin: Builtin | null } | null> {
  const { rows } = await meta.query("SELECT id, name, builtin FROM roles WHERE id = $1", [id]);
  return rows[0] ?? null;
}

export interface RoleInput {
  name: string;
  description: string;
  permissions: Permission[];
  scopeAll: boolean;
  databases: string[];
  buckets: string[];
}

/** Creates or replaces a custom role and its databases/buckets in one transaction. */
export async function saveRole(input: RoleInput, id?: string): Promise<string> {
  const client = await meta.connect();
  try {
    await client.query("BEGIN");
    let roleId = id;
    if (roleId) {
      await client.query(
        "UPDATE roles SET name = $2, description = $3, permissions = $4, scope_all = $5 WHERE id = $1 AND builtin IS NULL",
        [roleId, input.name, input.description, input.permissions, input.scopeAll],
      );
      await client.query("DELETE FROM role_resources WHERE role_id = $1", [roleId]);
    } else {
      const { rows } = await client.query(
        "INSERT INTO roles (name, description, permissions, scope_all) VALUES ($1, $2, $3, $4) RETURNING id",
        [input.name, input.description, input.permissions, input.scopeAll],
      );
      roleId = rows[0].id as string;
    }
    if (!input.scopeAll) {
      for (const db of input.databases) await client.query("INSERT INTO role_resources (role_id, database_id) VALUES ($1, $2)", [roleId, db]);
      for (const b of input.buckets) await client.query("INSERT INTO role_resources (role_id, bucket_id) VALUES ($1, $2)", [roleId, b]);
    }
    await client.query("COMMIT");
    return roleId!;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Someone with a limited role who creates a database or bucket can see it afterwards. */
export async function grantToRole(roleId: string, kind: "database" | "bucket", resourceId: string): Promise<void> {
  await meta.query(
    `INSERT INTO role_resources (role_id, ${kind === "database" ? "database_id" : "bucket_id"}) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [roleId, resourceId],
  );
}

export async function deleteRole(id: string): Promise<void> {
  await meta.query("DELETE FROM roles WHERE id = $1 AND builtin IS NULL", [id]);
}

export function newTemporaryPassword(): string {
  return randomToken(12);
}
