/**
 * Emergency access, run on the server (see scripts/reset-login.sh):
 *   node dist/cli.js reset-login you@example.com
 * Gives the account a new temporary password, turns off its two-factor login and reactivates it.
 * Whoever can run this already controls the server, so it needs no other check.
 */
import { deleteSessionsOf, findUserByEmail, newTemporaryPassword, resetTwoFactor, setPassword } from "./accounts.js";
import { record } from "./activity.js";
import { meta } from "./meta.js";

const [command, email] = process.argv.slice(2);

async function main(): Promise<number> {
  if (command !== "reset-login" || !email) {
    console.error("usage: cli.js reset-login <email>");
    return 2;
  }
  const user = await findUserByEmail(email);
  if (!user) {
    const { rows } = await meta.query("SELECT email FROM users ORDER BY created_at");
    console.error(`No account with the email ${email}. Accounts: ${rows.map((r) => r.email).join(", ") || "none"}`);
    return 1;
  }
  const password = newTemporaryPassword();
  await setPassword(user.id, password, true);
  await resetTwoFactor(user.id);
  await meta.query("UPDATE users SET active = true WHERE id = $1", [user.id]);
  await deleteSessionsOf(user.id);
  await record({
    kind: "account.password_reset", level: "warn", target: user.email, actor: { id: null, label: "server console" },
    message: `Reset the login of ${user.email} from the server console (new password, two-factor login off)`,
  });
  console.log(`Login reset for ${user.email}.`);
  console.log(`Temporary password: ${password}`);
  console.log("Two-factor login is off. Log in, choose a new password, then turn 2FA on again under your profile.");
  return 0;
}

const code = await main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  return 1;
});
await meta.end();
process.exit(code);
