/**
 * Browser tests: click through the dashboard like a person would.
 *   BASE_URL=http://localhost:8080 ADMIN_PASSWORD=... npm run test:e2e
 * On failure a screenshot is saved to test-results/.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { encryptRecord, sealForBrowser } from "../link-phone.js";

const BASE = process.env.BASE_URL ?? "http://localhost:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
if (!PASSWORD) throw new Error("Set ADMIN_PASSWORD (e.g. source the stack's .env)");
const RUN = Date.now().toString(36);
const DB = `e2e_pg_${RUN}`;
const BUCKET = `e2e-files-${RUN}`;
const REDIS = `e2e_cache_${RUN}`;
const APP = `e2e_app_${RUN}`;
const LINK_APP = `e2e_link_${RUN}`;
const PG_APP = `e2e_pg_${RUN}`;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "admin@heaven.local";
const ROLE = `E2E role ${RUN}`;
const MEMBER = `member-${RUN}@example.com`;

let browser: Browser;
let page: Page;
const pageErrors: string[] = [];

async function shot(name: string) {
  mkdirSync("test-results", { recursive: true });
  await page.screenshot({ path: `test-results/${name}.png`, fullPage: true }).catch(() => {});
}

/** Wraps a step so a failing step leaves a screenshot behind. */
function step(name: string, fn: () => Promise<void>) {
  return test(name, async () => {
    try {
      await fn();
    } catch (err) {
      await shot(name.replace(/\W+/g, "-"));
      throw err;
    }
  });
}

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("console", (m) => {
    // 4xx responses we trigger on purpose show up as console errors; real script errors don't contain a status.
    if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) pageErrors.push(m.text());
  });
});

after(async () => {
  // Clean up through the API in case a test stopped halfway.
  const headers = { Authorization: `Bearer ${PASSWORD}`, "Content-Type": "application/json" };
  const dbs = await (await fetch(`${BASE}/api/databases`, { headers })).json().catch(() => []);
  for (const d of dbs as { id: string; name: string }[]) {
    if (d.name === DB || d.name === REDIS) await fetch(`${BASE}/api/databases/${d.id}`, { method: "DELETE", headers, body: JSON.stringify({ confirm: d.name }) });
  }
  await fetch(`${BASE}/api/buckets/${BUCKET}`, { method: "DELETE", headers, body: JSON.stringify({ confirm: BUCKET }) }).catch(() => {});
  const auth = { Authorization: headers.Authorization }; // no body, so no JSON content type
  const team = await (await fetch(`${BASE}/api/team`, { headers: auth })).json().catch(() => null);
  const member = team?.users?.find((u: { email: string }) => u.email === MEMBER);
  if (member) assert.equal((await fetch(`${BASE}/api/users/${member.id}`, { method: "DELETE", headers: auth })).status, 200);
  const role = team?.roles?.find((r: { name: string }) => r.name === ROLE);
  if (role) assert.equal((await fetch(`${BASE}/api/roles/${role.id}`, { method: "DELETE", headers: auth })).status, 200);
  await browser?.close();
});

describe("dashboard", () => {
  step("wrong password shows an error", async () => {
    await page.goto(`${BASE}/`);
    await page.fill("#email", ADMIN_EMAIL);
    await page.fill("#password", "not-the-password");
    await page.press("#password", "Enter");
    await page.locator("#login-error", { hasText: "Wrong email or password" }).waitFor();
  });

  step("log in", async () => {
    await page.fill("#password", PASSWORD!);
    await page.press("#password", "Enter");
    await page.locator("#home-stats .stat").first().waitFor();
    assert.equal(await page.locator("#home-stats .stat").count(), 4);
  });

  step("the sidebar shows the version and its nickname", async () => {
    const r = JSON.parse(readFileSync(new URL("../../release.json", import.meta.url), "utf8"));
    assert.equal((await page.locator("#release").textContent())?.trim(), `v${r.version} · ${r.name}`);
  });

  step("create a PostgreSQL database from the New database dialog", async () => {
    await page.click('#db-home .page-header [data-open="create-db-dialog"]');
    await page.fill("#db-name", DB);
    await page.check('input[name="engine"][value="postgres"]');
    await page.click('#create-form button[type="submit"]');
    await page.locator("#d-name", { hasText: DB }).waitFor();
    await page.locator(".toast", { hasText: `Created ${DB}` }).waitFor();
    assert.equal(await page.evaluate(() => (document.getElementById("create-db-dialog") as HTMLDialogElement).open), false);
    await page.locator("#d-stats .stat").first().waitFor();
    assert.match((await page.textContent("#d-ext")) ?? "", /postgresql:\/\/.*••••/); // password hidden by default
    assert.equal((await page.textContent("#d-source"))?.trim(), "Direct"); // created here, not by an app
  });

  step("query console: create tables and read them back", async () => {
    await page.click('#d-tabs a[data-sub="query"]');
    await page.fill("#q-input", `CREATE TABLE authors (id serial PRIMARY KEY, name text);
CREATE TABLE books (id serial PRIMARY KEY, author_id int REFERENCES authors(id), title text);
INSERT INTO authors (name) VALUES ('Aye');
INSERT INTO books (author_id, title) VALUES (1, 'Heaven');`);
    await page.press("#q-input", "Control+Enter");
    await page.locator("#q-status", { hasText: "4 statements" }).waitFor();
    await page.fill("#q-input", "SELECT b.title, a.name FROM books b JOIN authors a ON a.id = b.author_id;");
    await page.click("#q-run");
    await page.locator("#q-results .data-grid td", { hasText: "Heaven" }).waitFor();
  });

  step("query console shows errors with their position", async () => {
    await page.fill("#q-input", "SELECT titel FROM books;");
    await page.click("#q-run");
    await page.locator(".q-error", { hasText: 'column "titel" does not exist' }).waitFor();
    assert.match((await page.textContent(".q-error .caret")) ?? "", /line 1, column 8/);
  });

  step("tables tab lists the tables with their relationship", async () => {
    await page.click('#d-tabs a[data-sub="tables"]');
    await page.click('.t-item[data-table="books"]');
    await page.locator("#t-detail .key.fk", { hasText: "authors" }).waitFor();
    await page.locator("#t-preview .data-grid td", { hasText: "Heaven" }).waitFor();
  });

  step("diagram draws both tables and the foreign key", async () => {
    await page.click('#d-tabs a[data-sub="diagram"]');
    await page.locator('#er-svg .er-table[data-name="books"]').waitFor();
    assert.equal(await page.locator("#er-svg .er-table").count(), 2);
    assert.equal(await page.locator("#er-svg .er-edge").count(), 1);
  });

  step("theme choice is remembered", async () => {
    await page.click('[data-theme-choice="dark"]');
    await page.reload();
    await page.locator("#d-name").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
    await page.click('[data-theme-choice="system"]');
  });

  step("rotate the password from the connection panel", async () => {
    await page.click('#d-tabs a[data-sub="overview"]');
    const before = await page.evaluate(async (id) => (await (await fetch(`/api/databases/${id}`)).json()).connection.external, await page.evaluate(() => location.hash.split("/")[1]));
    await page.click("#d-rotate");
    await page.locator("#rotate-dialog[open]").waitFor();
    assert.equal(await page.textContent("#r-name"), DB);
    await page.click('#rotate-form button[type="submit"]');
    await page.locator(".toast", { hasText: `New password for ${DB}` }).waitFor();
    const shown = (await page.textContent("#d-ext")) ?? "";
    assert.doesNotMatch(shown, /••••/); // the new connection string is shown in full, ready to copy
    assert.notEqual(shown, before);
  });

  step("pause the database, then resume it", async () => {
    await page.click("#d-pause");
    await page.locator(".toast", { hasText: `Paused ${DB}` }).waitFor();
    await page.locator("#d-status.status.paused").waitFor();
    assert.equal(await page.textContent("#d-pause-title"), "Database paused");
    assert.ok(await page.isDisabled("#d-check"));
    assert.ok(await page.isDisabled("#d-rotate"));
    assert.equal(await page.locator('#d-tabs a.is-off[data-sub="query"]').count(), 1); // the console signs in as the paused user
    await page.click('.tabs a[href="#databases"]');
    await page.locator(".card.is-paused .status.paused").waitFor();
    await page.locator("#home-stats", { hasText: "1 paused" }).waitFor(); // not counted as down
    await page.click(".card.is-paused");
    await page.click("#d-pause");
    await page.locator(".toast", { hasText: `Resumed ${DB}` }).waitFor();
    await page.locator("#d-status.status.up").waitFor();
    assert.equal(await page.locator("#d-tabs a.is-off").count(), 0);
  });

  step("server page: CPU, disk, memory, containers and the size of each database", async () => {
    await page.click('.tabs a[href="#server"]');
    await page.locator("#sv-stats .stat .meter").first().waitFor();
    await page.click("#sv-refresh");
    await page.locator(".usage-row", { hasText: DB }).waitFor();
    assert.match((await page.textContent(`.usage-row:has-text("${DB}") .u-size`)) ?? "", /\d+(\.\d)? (KB|MB)/);
    assert.match((await page.textContent("#sv-stats")) ?? "", /CPU[\s\S]*Disk[\s\S]*Memory[\s\S]*Redis memory[\s\S]*Last backup/);
    // The CPU chart: a drawing once a minute has passed, a note before that.
    await page.locator("#sv-cpu-chart svg, #sv-cpu-chart p").first().waitFor();
    await page.click('#sv-cpu-range [data-hours="1"]');
    await page.locator('#sv-cpu-range [data-hours="1"].active').waitFor();
    // Containers: Heaven's own, each with its state, CPU and memory.
    await page.locator('.ct-row[data-service="panel"]').waitFor(); // "Starting" for up to 30 s after a restart
    assert.match((await page.textContent('.ct-row[data-service="postgres"]')) ?? "", /Running[\s\S]*CPU[\s\S]*\d[\s\S]*Memory[\s\S]*\d+(\.\d)? (KB|MB|GB)/);
    assert.match((await page.textContent("#sv-ct-note")) ?? "", /\d+ of \d+ running/);
  });

  step("activity page lists what just happened, and filters problems", async () => {
    await page.click('.tabs a[href="#activity"]');
    await page.locator(`.act[data-kind="database.created"]`, { hasText: DB }).waitFor();
    await page.locator(`.act[data-kind="database.password_rotated"]`, { hasText: DB }).waitFor();
    await page.locator(`.act[data-kind="auth.login_failed"]`).first().waitFor(); // the wrong password at the start
    await page.click('#ac-filter [data-filter="problems"]');
    await page.waitForFunction(() => !document.querySelector('.act[data-level="info"]'));
    assert.ok((await page.locator(".act").count()) > 0);
    await page.click('#ac-filter [data-filter="all"]');
    await page.goto(`${BASE}/#databases`);
  });

  step("team: a new account with a limited role sees only its database", async () => {
    await page.click('.tabs a[href="#team"]');
    await page.locator(".tm-row").first().waitFor();
    await page.click("#tm-new-role");
    await page.fill("#ro-name", ROLE);
    await page.check('input[name="ro-scope"][value="some"]');
    await page.locator(`#ro-resources label:has-text("${DB}") input`).check();
    await page.click("#ro-save");
    await page.locator(".role-card", { hasText: ROLE }).waitFor();

    await page.click("#tm-new-user");
    await page.fill("#u-name", "E2E Member");
    await page.fill("#u-email", MEMBER);
    await page.selectOption("#u-role", { label: ROLE });
    await page.click("#u-save");
    await page.locator("#u-secret:not([hidden])").waitFor();
    const temp = (await page.textContent("#u-secret-value"))!;
    await page.click("#user-dialog [data-close]");
    await page.locator(".tm-row", { hasText: MEMBER }).waitFor();

    // The new person, in their own browser: choose a password, then see only that database.
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const p2 = await ctx.newPage();
    p2.on("pageerror", (e) => pageErrors.push(e.message));
    try {
      await p2.goto(`${BASE}/`);
      await p2.fill("#email", MEMBER);
      await p2.fill("#password", temp);
      await p2.press("#password", "Enter");
      await p2.locator("#gate-password:not([hidden])").waitFor();
      await p2.fill("#gp-current", temp);
      await p2.fill("#gp-next", "member-password-123");
      await p2.fill("#gp-confirm", "member-password-123");
      await p2.click('#gate-password button[type="submit"]');
      await p2.locator("#db-list .card").first().waitFor();
      assert.deepEqual(await p2.locator("#db-list .card .card-name").allTextContents(), [DB]);
      assert.equal(await p2.locator('.tabs a[href="#team"]').isVisible(), false);
      assert.equal(await p2.locator('#db-home .page-header [data-open="create-db-dialog"]').isVisible(), false);
      assert.equal(await p2.locator("#me-name").textContent(), "E2E Member");
    } finally {
      await ctx.close();
    }
    await page.goto(`${BASE}/#databases`);
  });

  step("delete the database from the danger zone", async () => {
    await page.goto(`${BASE}/#databases`);
    await page.locator(`#db-list .card:has-text("${DB}")`).click();
    await page.locator("#d-name", { hasText: DB }).waitFor();
    await page.fill("#d-confirm", DB);
    await page.click('#delete-form button[type="submit"]');
    await page.locator(".toast", { hasText: `Deleted ${DB}` }).waitFor();
    await page.locator("#db-home").waitFor();
    // The card must be gone straight away, and stay gone after the list reloads.
    assert.equal(await page.locator(`#db-list .card:has-text("${DB}")`).count(), 0);
    await page.waitForFunction(() => document.getElementById("refresh-note")?.textContent?.startsWith("Updated"));
    await page.waitForTimeout(500);
    assert.equal(await page.locator(`#db-list .card:has-text("${DB}")`).count(), 0);
  });

  step("Redis: create, use the console, see the key, delete", async () => {
    await page.goto(`${BASE}/#databases`);
    await page.click('#db-home .page-header [data-open="create-db-dialog"]');
    await page.fill("#db-name", REDIS);
    await page.check('input[name="engine"][value="redis"]');
    await page.click('#create-form button[type="submit"]');
    await page.locator("#d-name", { hasText: REDIS }).waitFor();
    assert.equal(await page.textContent("#d-engine"), "Redis");
    assert.match((await page.textContent("#d-conn-note")) ?? "", new RegExp(`${REDIS}:`));
    assert.equal(await page.locator('#d-tabs a[data-sub="diagram"]').isHidden(), true);
    assert.equal(await page.textContent("#tab-label-tables"), "Keys");

    await page.click('#d-tabs a[data-sub="query"]');
    await page.fill("#q-input", `SET ${REDIS}:greeting "hello heaven"\nGET ${REDIS}:greeting`);
    await page.click("#q-run");
    await page.locator("#q-results pre.doc", { hasText: "hello heaven" }).waitFor();

    await page.click('#d-tabs a[data-sub="tables"]');
    await page.locator(`.t-item[data-key="${REDIS}:greeting"]`).waitFor();
    await page.locator("#t-preview pre.doc", { hasText: "hello heaven" }).waitFor();

    await page.click('#d-tabs a[data-sub="overview"]');
    await page.fill("#d-confirm", REDIS);
    await page.click('#delete-form button[type="submit"]');
    await page.locator(".toast", { hasText: `Deleted ${REDIS}` }).waitFor();
  });

  step("storage: create a bucket, upload a file, delete the bucket", async () => {
    await page.click('.tabs a[href="#storage"]');
    await page.click('#buckets-view [data-open="create-bucket-dialog"]');
    await page.fill("#bucket-name", BUCKET);
    await page.click('#bucket-form button[type="submit"]');
    await page.locator("#bucket-settings[open] #s-name", { hasText: BUCKET }).waitFor();
    assert.match((await page.textContent("#s-key")) ?? "", /^hvn_/);
    await page.click("[data-close-settings]");

    await page.setInputFiles("#file-input", { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
    await page.locator('#file-list .fname', { hasText: "notes.txt" }).waitFor();

    await page.click("#open-settings");
    await page.fill("#s-confirm", BUCKET);
    await page.click("#bucket-delete-form button");
    await page.locator(".toast", { hasText: `Deleted bucket ${BUCKET}` }).waitFor();
  });

  step("apps: create an app, a phone registers and saves a document, then delete the app", async () => {
    await page.click('.tabs a[href="#apps"]');
    await page.click('#apps-home [data-open="create-app-dialog"]');
    await page.fill("#app-name", APP);
    await page.check('input[name="app-engine"][value="mongo"]');
    await page.click('#app-form button[type="submit"]');
    await page.locator("#ap-name", { hasText: APP }).waitFor();
    await page.locator('#ap-engine[data-engine="mongo"]', { hasText: "MongoDB" }).waitFor();
    assert.equal(await page.textContent("#ap-id"), APP);
    const apiUrl = (await page.textContent("#ap-url"))!;
    assert.match(apiUrl, new RegExp(`/data/v1/${APP}$`));

    // What the iPhone app does: register once, then save documents with its key.
    const reg = await (await fetch(`${apiUrl}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: "E2E phone" }) })).json();
    const put = await fetch(`${apiUrl}/collections/expenses/e1`, {
      method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${reg.secret}` }, body: JSON.stringify({ amount: 9.5 }),
    });
    assert.equal(put.status, 200);

    await page.reload();
    await page.locator(".au-row", { hasText: "E2E phone" }).waitFor();

    // Browse data opens the app's database in the App view: its own collection names and fields.
    await page.click("#ap-browse");
    await page.locator('#t-mode [data-mode="app"].active').waitFor();
    await page.locator("a#d-source.src-pill.app", { hasText: APP }).waitFor(); // labelled as the app's database
    await page.locator('.t-item[data-table="expenses"]').waitFor();
    await page.locator("#t-preview pre.doc", { hasText: "amount: 9.5" }).waitFor();
    await page.click('#t-mode [data-mode="raw"]');
    await page.locator('.t-item[data-table="documents"]').waitFor();
    await page.click('#t-mode [data-mode="app"]');
    await page.locator('.t-item.active[data-table="expenses"]').waitFor();
    await page.goBack();
    await page.locator(".au-row", { hasText: "E2E phone" }).waitFor();
    await page.uncheck("#ap-registration");
    await page.click('#ap-settings button[type="submit"]');
    await page.locator("#ap-open", { hasText: "Closed" }).waitFor();

    // Pausing: the app's API answers 503 "paused" until it is resumed.
    await page.click("#ap-pause");
    await page.locator("#ap-paused.status.paused").waitFor();
    const paused = await fetch(`${apiUrl}/me`, { headers: { Authorization: `Bearer ${reg.secret}` } });
    assert.equal(paused.status, 503);
    await page.click("#ap-pause");
    await page.locator("#ap-paused").waitFor({ state: "hidden" });
    assert.equal((await fetch(`${apiUrl}/me`, { headers: { Authorization: `Bearer ${reg.secret}` } })).status, 200);

    await page.fill("#ap-confirm", APP);
    await page.click("#ap-delete-form button");
    await page.locator(".toast", { hasText: `Deleted app ${APP}` }).waitFor();
    await page.locator("#apps-home").waitFor();
  });

  step("apps: a PostgreSQL app (the default) is tagged as such and its data shows as rows", async () => {
    await page.click('.tabs a[href="#apps"]');
    await page.locator("#apps-home").waitFor();
    await page.click('#apps-home [data-open="create-app-dialog"]');
    assert.ok(await page.isChecked('input[name="app-engine"][value="postgres"]'));
    await page.fill("#app-name", PG_APP);
    await page.click('#app-form button[type="submit"]');
    await page.locator("#ap-name", { hasText: PG_APP }).waitFor();
    await page.locator('#ap-engine[data-engine="postgres"]', { hasText: "PostgreSQL" }).waitFor();
    const apiUrl = (await page.textContent("#ap-url"))!;

    // The phone's code is the same as for a MongoDB app.
    const reg = await (await fetch(`${apiUrl}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: "PG phone" }) })).json();
    const put = await fetch(`${apiUrl}/collections/expenses/e1`, {
      method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${reg.secret}` }, body: JSON.stringify({ amount: 9.5, note: "lunch" }),
    });
    assert.equal(put.status, 200);

    // The list tags each app with where its data is.
    await page.click('#app-page a.back');
    await page.locator(`#app-list a.card:has-text("${PG_APP}") .badge.engine[data-engine="postgres"]`).waitFor();

    // Browse data: the App view's preview is SQL rows, one column per field.
    await page.click(`#app-list a.card:has-text("${PG_APP}")`);
    await page.locator(".au-row", { hasText: "PG phone" }).waitFor();
    await page.click("#ap-browse");
    await page.locator('#t-mode [data-mode="app"].active').waitFor();
    await page.locator('.t-item[data-table="expenses"]').waitFor();
    await page.locator("#t-preview table.data-grid th", { hasText: "amount" }).waitFor();
    await page.locator("#t-preview table.data-grid td", { hasText: "9.5" }).waitFor();
    await page.locator("#t-preview table.data-grid td", { hasText: "lunch" }).waitFor();
    await page.click('#t-mode [data-mode="raw"]');
    await page.locator('.t-item[data-table="documents"]').waitFor();
    await page.click('#t-mode [data-mode="app"]');

    await page.goBack();
    await page.locator(".au-row", { hasText: "PG phone" }).waitFor();
    await page.fill("#ap-confirm", PG_APP);
    await page.click("#ap-delete-form button");
    await page.locator(".toast", { hasText: `Deleted app ${PG_APP}` }).waitFor();
    await page.locator("#apps-home").waitFor();
  });

  step("encrypted data: link the viewer with a phone, read the decrypted records, lock", async () => {
    const auth = { Authorization: `Bearer ${PASSWORD}`, "Content-Type": "application/json" };
    const created = await (await fetch(`${BASE}/api/apps`, { method: "POST", headers: auth, body: JSON.stringify({ name: LINK_APP }) })).json();
    try {
      // The phone app saves records it encrypted itself.
      const api = `${BASE}/data/v1/${LINK_APP}`;
      const { secret } = await (await fetch(`${api}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: "E2E phone" }) })).json();
      const phone = { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" };
      const rawKey = crypto.getRandomValues(new Uint8Array(32));
      const rows = [["m1", { k: "moneyEntry", f: { amount: 12.5, note: "lunch", date: 1764892800 } }], ["m2", { k: "moneyEntry", f: { amount: 40, note: "fuel", date: 1764979200 } }], ["j1", { k: "job", f: { name: "Cafe" } }]] as const;
      for (const [id, value] of rows) {
        const put = await fetch(`${api}/collections/records/${id}`, { method: "PUT", headers: phone, body: JSON.stringify(await encryptRecord(rawKey, "e2e-v1:", id, { ...value, id })) });
        assert.equal(put.status, 200);
      }

      await page.goto(`${BASE}/#apps/${created.id}`);
      await page.locator("#ap-name", { hasText: LINK_APP }).waitFor();
      const href = await page.getAttribute("#ap-unlock", "href");
      assert.equal(href, `/viewer/?app=${created.id}`);
      const res = await page.goto(`${BASE}${href}`);
      assert.match(res!.headers()["content-security-policy"] ?? "", /script-src 'self'/);
      await page.locator("#v-link:not([hidden]) #qr svg").waitFor();
      const linkId = (await page.textContent("#link-id"))!;
      const shownCode = (await page.textContent("#check-code"))!.replace(/\s/g, "");

      // The phone scans the code, checks the number and approves.
      const request = await (await fetch(`${api}/links/${linkId}`, { headers: phone })).json();
      assert.equal(request.checkCode, shownCode);
      const sealed = await sealForBrowser({ browserPublicKey: request.publicKey, linkId: request.linkId, app: LINK_APP, scope: "read", rawKey, aadPrefix: "e2e-v1:" });
      const ok = await fetch(`${api}/links/${request.linkId}/approve`, { method: "POST", headers: phone, body: JSON.stringify({ ...sealed, expiresIn: 300 }) });
      assert.equal(ok.status, 200);

      await page.locator("#v-data:not([hidden]) table").waitFor();
      await page.locator("#grant-by", { hasText: "E2E phone" }).waitFor();
      await page.click('#tabs [data-tab="moneyEntry"]');
      await page.locator("tbody tr", { hasText: "lunch" }).waitFor();
      assert.equal(await page.locator("tbody tr").count(), 2);
      await page.fill("#search", "fuel");
      await page.locator("tbody tr").first().filter({ hasText: "fuel" }).waitFor();
      assert.equal(await page.locator("tbody tr").count(), 1);

      // Query the decrypted records like MongoDB, in the page.
      await page.click('#modes [data-mode="query"]');
      await page.locator("#query-pane:not([hidden]) #examples .chip").first().waitFor();
      await page.fill("#query", `aggregate([{ $match: { k: "moneyEntry" } }, { $group: { _id: null, total: { $sum: "$f.amount" }, n: { $sum: 1 } } }])`);
      await page.press("#query", "Control+Enter");
      await page.locator("#query-table tbody tr", { hasText: "52.5" }).waitFor();
      assert.equal(await page.textContent("#query-summary").then((s) => s!.split(" · ")[0]), "1 result");
      await page.fill("#query", `find({ "f.amount": { $gt: 20 } }, { "f.note": 1 })`);
      await page.click("#run-query");
      await page.locator("#query-table tbody tr", { hasText: "fuel" }).waitFor();
      assert.equal(await page.locator("#query-table tbody tr").count(), 1);
      const download = page.waitForEvent("download");
      await page.click("#export-csv");
      const csv = readFileSync((await (await download).path())!, "utf8");
      assert.equal(csv, "_id,f.note\r\nm2,fuel\r\n");
      await page.fill("#query", `db.records.drop()`);
      await page.click("#run-query");
      await page.locator("#query-error:not([hidden])", { hasText: "Unknown command drop" }).waitFor();
      assert.equal(await page.isDisabled("#export-csv"), true);

      await page.click("#lock-now");
      await page.locator("#v-locked:not([hidden])").waitFor();
      assert.equal(await page.innerHTML("#table"), "");
      assert.equal(await page.innerHTML("#query-table"), "");
      // Locking ended the grant on the server too.
      for (let i = 0; i < 20; i++) {
        const listed = await (await fetch(`${api}/links`, { headers: phone })).json();
        if (!listed.links.length) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.equal((await (await fetch(`${api}/links`, { headers: phone })).json()).links.length, 0);
    } finally {
      await fetch(`${BASE}/api/apps/${created.id}`, { method: "DELETE", headers: auth, body: JSON.stringify({ confirm: LINK_APP }) });
      await page.goto(`${BASE}/`);
      await page.locator("#me-name").waitFor();
    }
  });

  step("logs out after 15 minutes without activity, with a warning first", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const p = await ctx.newPage();
    p.on("pageerror", (e) => pageErrors.push(e.message));
    await p.clock.install(); // fake time, so the test doesn't wait 15 minutes
    try {
      await p.goto(`${BASE}/`);
      await p.fill("#email", ADMIN_EMAIL);
      await p.fill("#password", PASSWORD!);
      await p.press("#password", "Enter");
      await p.locator("#me-name").waitFor();
      await p.clock.fastForward("14:10");
      await p.locator("#idle-warning:not([hidden])").waitFor();
      await p.click("#idle-stay"); // a click counts as activity
      await p.locator("#idle-warning").waitFor({ state: "hidden" });
      await p.clock.fastForward("14:10");
      await p.locator("#idle-warning:not([hidden])").waitFor();
      // The mouse passing over the window is not activity.
      await p.mouse.move(300, 300);
      await p.mouse.move(700, 500, { steps: 5 });
      await p.clock.fastForward("01:10");
      await p.locator("#login-view:not([hidden])").waitFor();
      await p.locator("#login-note", { hasText: "away for a while" }).waitFor();
      // The server ended the session too: reloading doesn't log back in.
      await p.reload();
      await p.locator("#login-view:not([hidden])").waitFor();
    } finally {
      await ctx.close();
    }
  });

  step("the docs open, switch code tabs everywhere and search", async () => {
    await page.goto(`${BASE}/docs/postgresql`);
    await page.locator(".tabs .tab-bar button", { hasText: "Python" }).first().click();
    assert.ok((await page.locator(".tabs .code[data-tab='Python']:not([hidden])").count()) > 0);
    assert.equal(await page.locator(".tabs .code[data-tab='Node.js']:not([hidden])").count(), 0, "every group switched to Python");
    await page.fill("#search", "signed link");
    await page.locator("#search-results a").first().waitFor();
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/docs\/storage/);
    await page.goto(`${BASE}/`);
  });

  test("no JavaScript errors on any page", () => {
    assert.deepEqual(pageErrors, []);
  });
});
