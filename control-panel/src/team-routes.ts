import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  type Builtin, CUSTOM_ROLE_PERMISSIONS, deleteRole, deleteSessionsOf, getRole, getSettings, isSuperAdmin,
  IDLE_CHOICES, listRoles, newTemporaryPassword, normalizeEmail, otherActiveSuperAdmins, type Permission, PERMISSIONS, type Principal,
  resetTwoFactor, saveRole, saveSettings, setPassword,
} from "./accounts.js";
import { record } from "./activity.js";
import { actorOf, need, requireAuth } from "./auth.js";
import { hashPassword } from "./crypto.js";
import { listBuckets, listDatabases, meta } from "./meta.js";

const idParams = z.object({ id: z.string().uuid() });
const emailRule = z.string().trim().toLowerCase().email("Enter a valid email address").max(200);
const nameRule = z.string().trim().min(1, "Enter a name").max(80);

/** Only super admins may touch super admin accounts or hand out the super admin role. */
const mayHandle = (actor: Principal, builtin: Builtin | null) => builtin !== "super_admin" || isSuperAdmin(actor);

const refuse = (reply: FastifyReply, error: string, code = 403) => reply.code(code).send({ error });

/** Permissions that only make sense together: anything on databases needs "view", and so on. */
function withImplied(perms: Permission[]): Permission[] {
  const set = new Set(perms);
  if ([...set].some((p) => p.startsWith("databases.") && p !== "databases.create")) set.add("databases.view");
  if (set.has("buckets.write") || set.has("buckets.manage")) set.add("buckets.view");
  if (set.has("apps.manage") || set.has("apps.unlock")) set.add("apps.view");
  return CUSTOM_ROLE_PERMISSIONS.filter((p) => set.has(p));
}

const roleBody = z.object({
  name: z.string().trim().min(2, "Give the role a name").max(60),
  description: z.string().trim().max(200).default(""),
  permissions: z.array(z.enum(CUSTOM_ROLE_PERMISSIONS as [Permission, ...Permission[]])).max(50),
  scopeAll: z.boolean(),
  databases: z.array(z.string().uuid()).max(1000).default([]),
  buckets: z.array(z.string().uuid()).max(1000).default([]),
});

async function userView(id: string) {
  const { rows } = await meta.query(
    `SELECT u.id, u.email, u.name, u.active, u.totp_enabled, u.must_change_password, u.created_at, u.last_login_at,
            r.id AS role_id, r.name AS role_name, r.builtin
     FROM users u JOIN roles r ON r.id = u.role_id ${id ? "WHERE u.id = $1" : ""} ORDER BY u.created_at`,
    id ? [id] : [],
  );
  return rows.map((r) => ({
    id: r.id, email: r.email, name: r.name, active: r.active, totpEnabled: r.totp_enabled,
    mustChangePassword: r.must_change_password, createdAt: r.created_at, lastLoginAt: r.last_login_at,
    role: { id: r.role_id, name: r.role_name, builtin: r.builtin },
  }));
}

/** Everything the Team page needs, in one request. */
async function teamView(actor: Principal) {
  const [users, roles, settings, dbs, buckets] = await Promise.all([userView(""), listRoles(), getSettings(), listDatabases(), listBuckets()]);
  return {
    users, roles, settings,
    permissions: Object.entries(PERMISSIONS).map(([id, label]) => ({ id, label, custom: id !== "users.manage" })),
    resources: {
      databases: dbs.map((d) => ({ id: d.id, name: d.name, engine: d.engine })),
      buckets: buckets.map((b) => ({ id: b.id, name: b.name })),
    },
    you: { id: actor.userId, superAdmin: isSuperAdmin(actor) },
  };
}

/** Would this change leave the server without an active super admin? */
async function wouldRemoveLastSuperAdmin(targetId: string, targetBuiltin: Builtin | null): Promise<boolean> {
  return targetBuiltin === "super_admin" && (await otherActiveSuperAdmins(targetId)) === 0;
}

const isUniqueViolation = (err: unknown) => (err as { code?: string }).code === "23505";

export async function registerTeamRoutes(app: FastifyInstance) {
  app.register(async (api) => {
    api.addHook("preHandler", requireAuth);
    api.addHook("preHandler", need("users.manage"));

    api.get("/api/team", async (req) => teamView(req.principal!));

    // ---------- accounts ----------
    api.post("/api/users", async (req, reply) => {
      const body = z.object({ email: emailRule, name: nameRule, roleId: z.string().uuid() }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "Invalid input" });
      const role = await getRole(body.data.roleId);
      if (!role) return reply.code(400).send({ error: "That role doesn't exist" });
      if (!mayHandle(req.principal!, role.builtin)) return refuse(reply, "Only a super admin can create super admin accounts");
      // A temporary password, shown once. The person must choose their own at first login.
      const temporaryPassword = newTemporaryPassword();
      try {
        const { rows } = await meta.query(
          `INSERT INTO users (email, name, password_hash, role_id, must_change_password) VALUES ($1, $2, $3, $4, true) RETURNING id`,
          [normalizeEmail(body.data.email), body.data.name, hashPassword(temporaryPassword), role.id],
        );
        await record({ kind: "account.created", level: "warn", target: body.data.email, ip: req.ip, actor: actorOf(req),
          message: `Created account ${body.data.email} (${role.name})` });
        return reply.code(201).send({ user: (await userView(rows[0].id))[0], temporaryPassword });
      } catch (err) {
        if (isUniqueViolation(err)) return reply.code(409).send({ error: "An account with that email already exists" });
        throw err;
      }
    });

    api.patch("/api/users/:id", async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const body = z.object({ name: nameRule.optional(), email: emailRule.optional(), roleId: z.string().uuid().optional(), active: z.boolean().optional() })
        .safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "Invalid input" });
      const actor = req.principal!;
      const target = (await userView(id))[0];
      if (!target) return reply.code(404).send({ error: "Account not found" });
      if (!mayHandle(actor, target.role.builtin)) return refuse(reply, "Only a super admin can change super admin accounts");
      const self = target.id === actor.userId;

      const changes: string[] = [];
      if (body.data.roleId && body.data.roleId !== target.role.id) {
        if (self) return refuse(reply, "You can't change your own role", 400);
        const role = await getRole(body.data.roleId);
        if (!role) return reply.code(400).send({ error: "That role doesn't exist" });
        if (!mayHandle(actor, role.builtin)) return refuse(reply, "Only a super admin can give the super admin role");
        if (await wouldRemoveLastSuperAdmin(id, target.role.builtin)) return refuse(reply, "This is the last super admin. Make someone else super admin first.", 400);
        await meta.query("UPDATE users SET role_id = $2 WHERE id = $1", [id, role.id]);
        changes.push(`role ${target.role.name} → ${role.name}`);
      }
      if (body.data.active !== undefined && body.data.active !== target.active) {
        if (self) return refuse(reply, "You can't deactivate your own account", 400);
        if (!body.data.active && (await wouldRemoveLastSuperAdmin(id, target.role.builtin))) {
          return refuse(reply, "This is the last super admin. Make someone else super admin first.", 400);
        }
        await meta.query("UPDATE users SET active = $2 WHERE id = $1", [id, body.data.active]);
        if (!body.data.active) await deleteSessionsOf(id);
        changes.push(body.data.active ? "reactivated" : "deactivated");
      }
      if (body.data.name && body.data.name !== target.name) {
        await meta.query("UPDATE users SET name = $2 WHERE id = $1", [id, body.data.name]);
        changes.push("name");
      }
      if (body.data.email && body.data.email !== target.email) {
        try {
          await meta.query("UPDATE users SET email = $2 WHERE id = $1", [id, normalizeEmail(body.data.email)]);
        } catch (err) {
          if (isUniqueViolation(err)) return reply.code(409).send({ error: "An account with that email already exists" });
          throw err;
        }
        changes.push(`email → ${body.data.email}`);
      }
      if (changes.length) {
        await record({ kind: "account.updated", level: "warn", target: target.email, ip: req.ip, actor: actorOf(req),
          message: `Changed account ${target.email}: ${changes.join(", ")}` });
      }
      return (await userView(id))[0];
    });

    /** Shared checks for actions on someone else's account. */
    const otherAccount = async (req: FastifyRequest, reply: FastifyReply) => {
      const { id } = idParams.parse(req.params);
      const target = (await userView(id))[0];
      if (!target) {
        await reply.code(404).send({ error: "Account not found" });
        return null;
      }
      if (target.id === req.principal!.userId) {
        await refuse(reply, "Use your own profile for your account", 400);
        return null;
      }
      if (!mayHandle(req.principal!, target.role.builtin)) {
        await refuse(reply, "Only a super admin can change super admin accounts");
        return null;
      }
      return target;
    };

    api.post("/api/users/:id/reset-password", async (req, reply) => {
      const target = await otherAccount(req, reply);
      if (!target) return;
      const temporaryPassword = newTemporaryPassword();
      await setPassword(target.id, temporaryPassword, true);
      await deleteSessionsOf(target.id);
      await record({ kind: "account.password_reset", level: "warn", target: target.email, ip: req.ip, actor: actorOf(req),
        message: `Reset the password of ${target.email}` });
      return { temporaryPassword };
    });

    api.post("/api/users/:id/reset-2fa", async (req, reply) => {
      const target = await otherAccount(req, reply);
      if (!target) return;
      await resetTwoFactor(target.id);
      await deleteSessionsOf(target.id);
      await record({ kind: "account.2fa_reset", level: "warn", target: target.email, ip: req.ip, actor: actorOf(req),
        message: `Turned off two-factor login for ${target.email} (lost phone)` });
      return { ok: true };
    });

    api.delete("/api/users/:id", async (req, reply) => {
      const target = await otherAccount(req, reply);
      if (!target) return;
      if (await wouldRemoveLastSuperAdmin(target.id, target.role.builtin)) return refuse(reply, "This is the last super admin.", 400);
      await meta.query("DELETE FROM users WHERE id = $1", [target.id]);
      await record({ kind: "account.deleted", level: "warn", target: target.email, ip: req.ip, actor: actorOf(req),
        message: `Deleted account ${target.email}` });
      return { ok: true };
    });

    // ---------- roles ----------
    const parseRole = async (req: FastifyRequest, reply: FastifyReply) => {
      const body = roleBody.safeParse(req.body);
      if (!body.success) {
        await reply.code(400).send({ error: body.error.issues[0]?.message ?? "Invalid input" });
        return null;
      }
      const [dbs, buckets] = await Promise.all([listDatabases(), listBuckets()]);
      const dbIds = new Set(dbs.map((d) => d.id));
      const bucketIds = new Set(buckets.map((b) => b.id));
      return {
        ...body.data,
        permissions: withImplied(body.data.permissions),
        databases: body.data.scopeAll ? [] : [...new Set(body.data.databases)].filter((d) => dbIds.has(d)),
        buckets: body.data.scopeAll ? [] : [...new Set(body.data.buckets)].filter((b) => bucketIds.has(b)),
      };
    };

    api.post("/api/roles", async (req, reply) => {
      const input = await parseRole(req, reply);
      if (!input) return;
      try {
        const id = await saveRole(input);
        await record({ kind: "role.created", level: "warn", target: input.name, ip: req.ip, actor: actorOf(req),
          message: `Created role ${input.name}: ${input.permissions.join(", ") || "no permissions"}` });
        return reply.code(201).send((await listRoles()).find((r) => r.id === id));
      } catch (err) {
        if (isUniqueViolation(err)) return reply.code(409).send({ error: "A role with that name already exists" });
        throw err;
      }
    });

    api.put("/api/roles/:id", async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const role = await getRole(id);
      if (!role) return reply.code(404).send({ error: "Role not found" });
      if (role.builtin) return refuse(reply, "Built-in roles can't be changed", 400);
      const input = await parseRole(req, reply);
      if (!input) return;
      try {
        await saveRole(input, id);
      } catch (err) {
        if (isUniqueViolation(err)) return reply.code(409).send({ error: "A role with that name already exists" });
        throw err;
      }
      await record({ kind: "role.updated", level: "warn", target: input.name, ip: req.ip, actor: actorOf(req),
        message: `Changed role ${input.name}: ${input.permissions.join(", ") || "no permissions"}` });
      return (await listRoles()).find((r) => r.id === id);
    });

    api.delete("/api/roles/:id", async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const role = (await listRoles()).find((r) => r.id === id);
      if (!role) return reply.code(404).send({ error: "Role not found" });
      if (role.builtin) return refuse(reply, "Built-in roles can't be deleted", 400);
      if (role.users > 0) return refuse(reply, `${role.users} account${role.users === 1 ? " has" : "s have"} this role. Give them another role first.`, 409);
      await deleteRole(id);
      await record({ kind: "role.deleted", level: "warn", target: role.name, ip: req.ip, actor: actorOf(req), message: `Deleted role ${role.name}` });
      return { ok: true };
    });

    // ---------- security settings (super admin only) ----------
    api.patch("/api/settings", async (req, reply) => {
      if (!isSuperAdmin(req.principal!)) return refuse(reply, "Only a super admin can change security settings");
      const body = z.object({
        require2fa: z.boolean().optional(),
        idleMinutes: z.number().int().refine((n) => (IDLE_CHOICES as readonly number[]).includes(n), `Choose one of ${IDLE_CHOICES.join(", ")} minutes`).optional(),
      }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "Invalid input" });
      const before = await getSettings();
      const after = await saveSettings(body.data);
      if (after.require2fa !== before.require2fa) {
        await record({ kind: "settings.require_2fa", level: "warn", ip: req.ip, actor: actorOf(req),
          message: after.require2fa ? "Two-factor login is now required for every account" : "Two-factor login is now optional" });
      }
      if (after.idleMinutes !== before.idleMinutes) {
        await record({ kind: "settings.idle_logout", level: after.idleMinutes ? "info" : "warn", ip: req.ip, actor: actorOf(req),
          message: after.idleMinutes ? `Accounts are now logged out after ${after.idleMinutes} minutes without activity` : "Accounts are no longer logged out when inactive" });
      }
      return after;
    });
  });
}
