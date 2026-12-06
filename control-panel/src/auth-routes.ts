import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import QRCode from "qrcode";
import { z } from "zod";
import {
  createSession, deleteSession, deleteSessionsOf, encryptSecret, findUserByEmail, getSettings, getUser,
  normalizeEmail, type Principal, resetTwoFactor, setPassword, totpSecretOf, type UserRow,
} from "./accounts.js";
import { record } from "./activity.js";
import { release } from "./release.js";
import {
  accountThrottle, actorOf, blockedReason, clearLoginFailures, issueTicket, loginBlocked, principalFromCookie,
  readTicket, recordLoginFailure, requireAuth, SESSION_COOKIE, setSessionCookie,
} from "./auth.js";
import { DUMMY_PASSWORD_HASH, sha256, verifyPassword } from "./crypto.js";
import { endLinksOfSession } from "./link-routes.js";
import { meta } from "./meta.js";
import { newRecoveryCodes, newTotpSecret, normalizeRecoveryCode, otpauthUri, verifyTotp } from "./totp.js";

export const passwordRule = z.string().min(10, "Use at least 10 characters").max(200, "That password is too long");

/** What the dashboard needs to know about the logged-in account. */
export function meView(p: Principal) {
  return {
    id: p.userId,
    email: p.email,
    name: p.name,
    kind: p.kind,
    role: p.role,
    permissions: [...p.permissions],
    scopeAll: p.scopeAll,
    totpEnabled: p.totpEnabled,
  };
}

const tooMany = (reply: FastifyReply) => reply.code(429).send({ error: "Too many attempts, try again in 15 minutes" });

async function finishLogin(req: FastifyRequest, reply: FastifyReply, user: UserRow, how: string) {
  const { token, expires } = await createSession(user.id, req.ip, req.headers["user-agent"]);
  setSessionCookie(reply, token, expires);
  clearLoginFailures(req.ip, user.email);
  await record({ kind: "auth.login", message: `Logged in${how}`, ip: req.ip, actor: { id: user.id, label: user.email } });
  return { ok: true };
}

async function hashedRecoveryCodes(userId: string): Promise<string[]> {
  const codes = newRecoveryCodes();
  await meta.query("UPDATE users SET recovery_codes = $2 WHERE id = $1", [userId, codes.map((c) => sha256(c))]);
  return codes;
}

export async function registerAuthRoutes(app: FastifyInstance) {
  // ---- step 1: email + password ----
  app.post("/api/login", async (req, reply) => {
    const { email, password } = z.object({ email: z.string().max(200), password: z.string().max(200) }).parse(req.body);
    const account = normalizeEmail(email);
    if (loginBlocked(req.ip) || accountThrottle.blocked(account)) return tooMany(reply);
    const user = await findUserByEmail(account);
    // Always run the slow hash, so the response time doesn't reveal whether the email exists.
    const passwordOk = verifyPassword(password, user?.password_hash ?? DUMMY_PASSWORD_HASH);
    if (!user || !passwordOk || !user.active) {
      await recordLoginFailure(req.ip, "dashboard", account);
      return reply.code(401).send({ error: "Wrong email or password" });
    }
    if (user.totp_enabled) return { twoFactor: true, ticket: issueTicket(user.id) };
    return finishLogin(req, reply, user, "");
  });

  // ---- step 2 (accounts with 2FA): the code from the authenticator app, or a recovery code ----
  app.post("/api/login/2fa", async (req, reply) => {
    const { ticket, code } = z.object({ ticket: z.string().max(500), code: z.string().max(40) }).parse(req.body);
    if (loginBlocked(req.ip)) return tooMany(reply);
    const userId = readTicket(ticket);
    if (!userId) return reply.code(401).send({ error: "The login took too long. Enter your password again.", restart: true });
    const user = await getUser(userId);
    const secret = user && user.active && user.totp_enabled ? totpSecretOf(user) : null;
    if (!user || !secret) return reply.code(401).send({ error: "Enter your password again.", restart: true });
    if (accountThrottle.blocked(user.email)) return tooMany(reply);

    const step = verifyTotp(secret, code, user.totp_last_step === null ? null : Number(user.totp_last_step));
    if (step !== null) {
      await meta.query("UPDATE users SET totp_last_step = $2 WHERE id = $1", [user.id, step]);
      return finishLogin(req, reply, user, "");
    }
    const hashed = sha256(normalizeRecoveryCode(code));
    if (user.recovery_codes.includes(hashed)) {
      // Each recovery code works once.
      await meta.query("UPDATE users SET recovery_codes = array_remove(recovery_codes, $2) WHERE id = $1", [user.id, hashed]);
      const left = user.recovery_codes.length - 1;
      await record({ kind: "account.recovery_code_used", level: "warn", ip: req.ip, actor: { id: user.id, label: user.email },
        message: `${user.email} logged in with a recovery code (${left} left)` });
      return finishLogin(req, reply, user, " with a recovery code");
    }
    await recordLoginFailure(req.ip, "2fa", user.email);
    return reply.code(401).send({ error: "That code is not right. Codes change every 30 seconds." });
  });

  app.post("/api/logout", async (req, reply) => {
    const p = await principalFromCookie(req);
    // The dashboard logs itself out after the inactivity time and says so.
    const idle = (req.body as { reason?: string } | undefined)?.reason === "idle";
    const message = idle ? `Logged out after ${(await getSettings()).idleMinutes} minutes without activity` : "Logged out";
    if (p) await record({ kind: idle ? "auth.idle_logout" : "auth.logout", message, ip: req.ip, actor: { id: p.userId, label: p.email } });
    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      await endLinksOfSession(sha256(token), idle ? "logged out after inactivity" : "logged out");
      await deleteSession(token);
    }
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/session", async (req) => {
    const p = await principalFromCookie(req);
    if (!p) return { loggedIn: false, reason: req.sessionEnded };
    const settings = await getSettings();
    return { loggedIn: true, user: meView(p), gate: await blockedReason(p), require2fa: settings.require2fa, idleMinutes: settings.idleMinutes, release };
  });

  // ---- your own account (allowed even before changing a temporary password or setting up 2FA) ----
  app.register(async (api) => {
    api.addHook("preHandler", requireAuth);
    api.addHook("preHandler", async (req, reply) => {
      if (req.principal!.kind !== "user") return reply.code(400).send({ error: "The server key has no profile" });
    });

    const me = async (req: FastifyRequest) => (await getUser(req.principal!.userId!))!;

    /** Re-checks the password before sensitive changes, with the usual limit on wrong tries. */
    const passwordCheck = async (req: FastifyRequest, reply: FastifyReply, user: UserRow, password: string) => {
      if (loginBlocked(req.ip)) {
        await tooMany(reply);
        return false;
      }
      if (verifyPassword(password, user.password_hash)) return true;
      await recordLoginFailure(req.ip, "dashboard", user.email);
      await reply.code(401).send({ error: "Your current password is not right" });
      return false;
    };

    api.get("/api/me", async (req) => {
      const settings = await getSettings();
      return { user: meView(req.principal!), gate: await blockedReason(req.principal!), require2fa: settings.require2fa, idleMinutes: settings.idleMinutes };
    });

    api.patch("/api/me", async (req) => {
      const { name } = z.object({ name: z.string().trim().min(1).max(80) }).parse(req.body);
      await meta.query("UPDATE users SET name = $2 WHERE id = $1", [req.principal!.userId, name]);
      return { ok: true };
    });

    api.post("/api/me/password", async (req, reply) => {
      const body = z.object({ current: z.string().max(200), next: passwordRule }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "Invalid input" });
      const user = await me(req);
      if (!(await passwordCheck(req, reply, user, body.data.current))) return;
      if (body.data.next === body.data.current) return reply.code(400).send({ error: "Choose a password different from the current one" });
      await setPassword(user.id, body.data.next, false);
      // Log out every other browser: if the old password leaked, those sessions might not be yours.
      await deleteSessionsOf(user.id, req.cookies[SESSION_COOKIE]);
      await record({ kind: "account.password_changed", ip: req.ip, actor: actorOf(req), target: user.email,
        message: `${user.email} changed their password${user.must_change_password ? " (first login)" : ""}` });
      return { ok: true };
    });

    // 2FA setup: 1) get a secret + QR code, 2) confirm with a code from the app, 3) get recovery codes.
    api.post("/api/me/2fa/setup", async (req, reply) => {
      const user = await me(req);
      if (user.totp_enabled) return reply.code(409).send({ error: "Two-factor login is already on" });
      const secret = newTotpSecret();
      await meta.query("UPDATE users SET totp_secret_enc = $2 WHERE id = $1", [user.id, encryptSecret(secret)]);
      const uri = otpauthUri(secret, user.email);
      const qr = await QRCode.toString(uri, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
      return { secret, uri, qr };
    });

    api.post("/api/me/2fa/enable", async (req, reply) => {
      const { code } = z.object({ code: z.string().max(20) }).parse(req.body);
      const user = await me(req);
      const secret = totpSecretOf(user);
      if (user.totp_enabled) return reply.code(409).send({ error: "Two-factor login is already on" });
      if (!secret) return reply.code(400).send({ error: "Start the setup first" });
      if (loginBlocked(req.ip)) return tooMany(reply);
      const step = verifyTotp(secret, code, null);
      if (step === null) {
        await recordLoginFailure(req.ip, "2fa", user.email);
        return reply.code(400).send({ error: "That code is not right. Check the phone's clock and try the newest code." });
      }
      await meta.query("UPDATE users SET totp_enabled = true, totp_last_step = $2 WHERE id = $1", [user.id, step]);
      const recoveryCodes = await hashedRecoveryCodes(user.id);
      await deleteSessionsOf(user.id, req.cookies[SESSION_COOKIE]);
      await record({ kind: "account.2fa_enabled", ip: req.ip, actor: actorOf(req), target: user.email, message: `${user.email} turned on two-factor login` });
      return { recoveryCodes };
    });

    api.post("/api/me/2fa/disable", async (req, reply) => {
      const { password } = z.object({ password: z.string().max(200) }).parse(req.body);
      if ((await getSettings()).require2fa) return reply.code(400).send({ error: "Two-factor login is required on this server" });
      const user = await me(req);
      if (!(await passwordCheck(req, reply, user, password))) return;
      await resetTwoFactor(user.id);
      await record({ kind: "account.2fa_disabled", level: "warn", ip: req.ip, actor: actorOf(req), target: user.email,
        message: `${user.email} turned off two-factor login` });
      return { ok: true };
    });

    api.post("/api/me/2fa/recovery-codes", async (req, reply) => {
      const { password } = z.object({ password: z.string().max(200) }).parse(req.body);
      const user = await me(req);
      if (!user.totp_enabled) return reply.code(400).send({ error: "Turn on two-factor login first" });
      if (!(await passwordCheck(req, reply, user, password))) return;
      const recoveryCodes = await hashedRecoveryCodes(user.id);
      await record({ kind: "account.recovery_codes", ip: req.ip, actor: actorOf(req), target: user.email,
        message: `${user.email} made new recovery codes (the old ones stopped working)` });
      return { recoveryCodes };
    });
  });
}
