// Encrypted data viewer: links this browser with a phone, then decrypts an app's records in this page.
// The data key only ever exists here, in memory. Heaven's server never sees it.
// The crypto helpers are exported so tests can check them against the documented format.

const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------- encoding ----------

export function toBase64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export const toBase64Url = (bytes) => toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Standard base64 or base64url, with or without padding. */
export function fromBase64(s) {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b + "===".slice((b.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------- the link ----------

/** A one-time P-256 key pair. The private key can't be exported, and lives only in this page. */
export async function newBrowserKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, publicRaw };
}

/** Six digits from SHA-256 of the public key: the first 4 bytes as a big-endian number, mod 1,000,000. */
export async function checkCode(publicRaw) {
  const h = new DataView(await crypto.subtle.digest("SHA-256", publicRaw));
  return String(h.getUint32(0) % 1_000_000).padStart(6, "0");
}

export const linkAad = (linkId, app, scope) => enc.encode(`heaven-link-v1:${linkId}:${app}:${scope}`);

/** ECDH with the phone's one-time key, then HKDF-SHA256 (salt = link id, info = "heaven-link-v1") to an AES-256-GCM key. */
export async function linkKey(privateKey, peerPublicRaw, linkId, usage) {
  const peer = await crypto.subtle.importKey("raw", peerPublicRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, privateKey, 256);
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode(linkId), info: enc.encode("heaven-link-v1") },
    hkdf, { name: "AES-GCM", length: 256 }, false, [usage],
  );
}

/** Splits base64 of nonce (12 bytes) ‖ ciphertext ‖ tag (16 bytes). */
function envelope(b64) {
  const all = fromBase64(b64);
  if (all.length < 12 + 16) throw new Error("too short");
  return { iv: all.subarray(0, 12), data: all.subarray(12) };
}

/**
 * Opens what the phone sealed for this browser: JSON {"v": 1, "key": base64 of 32 bytes, "aadPrefix": "..."}.
 * Returns the data key (AES-256-GCM, not extractable) and the prefix each record's AAD starts with.
 */
export async function openSealedKey({ privateKey, linkId, app, scope, ephemeralPublicKey, sealedKey }) {
  const key = await linkKey(privateKey, fromBase64(ephemeralPublicKey), linkId, "decrypt");
  const { iv, data } = envelope(sealedKey);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: linkAad(linkId, app, scope) }, key, data));
  const payload = JSON.parse(dec.decode(plain));
  plain.fill(0);
  if (payload.v !== 1 || typeof payload.key !== "string") throw new Error("Unknown sealed key format");
  const raw = fromBase64(payload.key);
  if (raw.length !== 32) throw new Error("The data key must be 32 bytes");
  const dataKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
  raw.fill(0);
  return { dataKey, aadPrefix: typeof payload.aadPrefix === "string" ? payload.aadPrefix : "" };
}

/** Opens one stored record {v, kid, enc}: AES-256-GCM with AAD = aadPrefix + document id. Returns the parsed JSON. */
export async function openRecord(dataKey, aadPrefix, documentId, stored) {
  const { iv, data } = envelope(stored.enc);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aadPrefix + documentId) }, dataKey, data);
  return JSON.parse(dec.decode(plain));
}

// ---------- showing records ----------

const DAY_MIN = 946684800; // 2000-01-01
const DAY_MAX = 4102444800; // 2100-01-01
const DATE_FIELD = /(date|time|day|due|start|end|^at$|At$|_at$)/i;

/** Flattens nested objects into "a.b" paths (arrays stay as values). */
export function flatten(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj ?? {})) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, path, out);
    else out[path] = v;
  }
  return out;
}

/** A top-level text field with a few repeating values ("kind", "type"...), to group records by. */
export function groupField(values) {
  if (!values.length) return null;
  const counts = new Map();
  for (const v of values) {
    for (const [k, x] of Object.entries(v)) {
      if (typeof x !== "string") continue;
      const c = counts.get(k) ?? new Set();
      c.add(x);
      counts.set(k, c);
    }
  }
  const candidates = [...counts.entries()]
    .filter(([k, set]) => set.size <= 40 && values.filter((v) => typeof v[k] === "string").length >= values.length * 0.9 && (set.size > 1 || values.length > 1))
    .filter(([k]) => k !== "id");
  const preferred = ["kind", "type", "k"];
  candidates.sort((a, b) => (preferred.indexOf(a[0]) + 1 || 99) - (preferred.indexOf(b[0]) + 1 || 99) || a[1].size - b[1].size);
  return candidates[0]?.[0] ?? null;
}

export function formatValue(path, v) {
  if (v === null || v === undefined) return "—";
  if (typeof v === "number" && Number.isFinite(v) && v >= DAY_MIN && v <= DAY_MAX && DATE_FIELD.test(path.split(".").pop())) {
    return new Date(v * 1000).toLocaleString();
  }
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

// ---------- the page ----------

const IDLE_MS = 15 * 60_000;
const POLL_MS = 2000;

const state = {
  appId: null, app: null, scope: "read",
  key: null, // { privateKey, publicRaw }: this link's key pair
  link: null, // POST .../links response
  dataKey: null, aadPrefix: "",
  grant: null,
  records: new Map(), // "collection/id" → { collection, id, updatedAt, value | null, error }
  group: null, tab: null, search: "",
  timers: [],
  lastInput: Date.now(),
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), "X-Heaven-Idle": String(Date.now() - state.lastInput) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) {
    lock("You were logged out of Heaven.");
    show("signed-out");
    throw new Error(body.error ?? "Not logged in");
  }
  if (!res.ok) throw Object.assign(new Error(body.error ?? `HTTP ${res.status}`), { status: res.status, body });
  return body;
}

function show(view) {
  for (const v of ["loading", "signed-out", "link", "data", "locked", "problem"]) $(`v-${v}`).hidden = v !== view;
}

function problem(message) {
  $("problem-text").textContent = message;
  show("problem");
}

function clearTimers() {
  for (const t of state.timers) clearInterval(t);
  state.timers = [];
}

const mmss = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

// ---------- step 1: ask for a link and show the QR code ----------

async function startLink() {
  lock(null);
  show("loading");
  state.key = await newBrowserKey();
  try {
    state.link = await api(`/api/apps/${state.appId}/links`, { method: "POST", body: { publicKey: toBase64Url(state.key.publicRaw) } });
  } catch (err) {
    if (err.status !== undefined) problem(err.message);
    return;
  }
  const code = await checkCode(state.key.publicRaw);
  $("qr").innerHTML = state.link.qr; // made by Heaven from this page's own public key
  $("check-code").textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
  $("link-id").textContent = state.link.display;
  $("link-expired").hidden = true;
  $("link-waiting").hidden = false;
  show("link");
  const expires = new Date(state.link.expiresAt).getTime();
  const tick = () => { $("link-countdown").textContent = mmss(expires - Date.now()); };
  tick();
  state.timers.push(setInterval(tick, 1000));
  state.timers.push(setInterval(() => void poll(), POLL_MS));
}

async function poll() {
  if (!state.link) return;
  let s;
  try {
    s = await api(`/api/apps/${state.appId}/links/${state.link.linkId}`);
  } catch {
    return; // shown by api() when logged out; otherwise try again on the next tick
  }
  if (s.status === "waiting") return;
  clearTimers();
  if (s.status === "approved" && s.grant?.sealedKey) return unlock(s.grant);
  $("link-waiting").hidden = true;
  $("link-expired").hidden = false;
  $("link-expired-text").textContent = s.status === "denied" ? "The phone declined this request." : "This code expired.";
}

// ---------- step 2: open the sealed key, then read and decrypt ----------

async function unlock(grant) {
  show("loading");
  $("loading-text").textContent = "Unlocking…";
  try {
    const opened = await openSealedKey({
      privateKey: state.key.privateKey, linkId: state.link.linkId, app: state.app.name, scope: grant.scope,
      ephemeralPublicKey: grant.ephemeralPublicKey, sealedKey: grant.sealedKey,
    });
    state.dataKey = opened.dataKey;
    state.aadPrefix = opened.aadPrefix;
  } catch {
    await endLink();
    return problem("The phone's answer couldn't be opened in this browser. Try linking again.");
  }
  state.key = null; // the link's key pair isn't needed any more
  state.grant = grant;
  $("loading-text").textContent = "Decrypting…";
  try {
    await loadRecords();
  } catch (err) {
    if (err.status !== undefined) problem(err.message);
    return;
  }
  $("grant-by").textContent = grant.appUser.label ? `Unlocked by ${grant.appUser.label}` : "Unlocked on a phone";
  show("data");
  render();
  const ends = new Date(grant.expiresAt).getTime();
  const tick = () => {
    const left = ends - Date.now();
    const idleLeft = IDLE_MS - (Date.now() - state.lastInput);
    $("grant-countdown").textContent = mmss(Math.min(left, idleLeft));
    if (left <= 0) return lockAndShow("Its time is up.");
    if (idleLeft <= 0) return lockAndShow("Nothing happened for 15 minutes.");
  };
  tick();
  state.timers.push(setInterval(tick, 1000));
}

async function loadRecords() {
  const latest = new Map();
  let since = 0;
  for (;;) {
    const page = await api(`/api/apps/${state.appId}/links/${state.link.linkId}/documents?since=${since}&limit=500`);
    for (const d of page.changes) latest.set(`${d.collection}/${d.id}`, d);
    since = page.cursor;
    if (!page.more) break;
  }
  state.records.clear();
  for (const [k, d] of latest) {
    if (d.deleted) continue;
    const row = { collection: d.collection, id: d.id, updatedAt: d.updatedAt, value: null, error: null };
    if (d.data && typeof d.data.enc === "string") {
      try {
        row.value = await openRecord(state.dataKey, state.aadPrefix, d.id, d.data);
      } catch {
        row.error = "locked";
      }
    } else {
      row.value = d.data;
      row.error = "plain";
    }
    state.records.set(k, row);
  }
}

// ---------- step 3: show ----------

function render() {
  const rows = [...state.records.values()];
  const opened = rows.filter((r) => r.value && r.error !== "locked");
  const failed = rows.filter((r) => r.error === "locked").length;
  const plain = rows.filter((r) => r.error === "plain").length;
  state.group = groupField(opened.map((r) => r.value));
  const groups = new Map();
  for (const r of opened) {
    const g = state.group ? String(r.value[state.group] ?? "other") : r.collection;
    groups.set(g, (groups.get(g) ?? 0) + 1);
  }
  const names = [...groups.keys()].sort();
  if (state.tab !== "*" && !groups.has(state.tab)) state.tab = names[0] ?? "*";
  $("tabs").innerHTML = [["*", opened.length], ...names.map((n) => [n, groups.get(n)])].map(([n, c]) =>
    `<button type="button" class="tab${state.tab === n ? " active" : ""}" data-tab="${esc(n)}">${n === "*" ? "All" : esc(n)}<span class="count">${c}</span></button>`).join("");

  const notes = [];
  notes.push(`${opened.length.toLocaleString()} record${opened.length === 1 ? "" : "s"}`);
  if (failed) notes.push(`${failed.toLocaleString()} couldn't be opened with this key`);
  if (plain) notes.push(`${plain.toLocaleString()} not encrypted`);
  $("summary").textContent = notes.join(" · ");

  const q = state.search.trim().toLowerCase();
  let shown = opened.filter((r) => state.tab === "*" || (state.group ? String(r.value[state.group] ?? "other") : r.collection) === state.tab);
  const flat = shown.map((r) => ({ r, f: flatten(r.value) }));
  const filtered = q ? flat.filter(({ f }) => Object.values(f).some((v) => formatValue("", v).toLowerCase().includes(q))) : flat;
  filtered.sort((a, b) => String(b.r.updatedAt).localeCompare(String(a.r.updatedAt)));

  const skip = new Set(["id", state.group].filter(Boolean));
  const columns = [];
  for (const { f } of filtered.slice(0, 500)) for (const k of Object.keys(f)) if (!skip.has(k) && !columns.includes(k)) columns.push(k);
  // "f.amount" → "amount" when every column sits inside the same object.
  const parents = new Set(columns.map((c) => (c.includes(".") ? c.split(".")[0] : "")));
  const strip = parents.size === 1 && !parents.has("") ? `${[...parents][0]}.` : "";
  const label = (c) => (strip && c.startsWith(strip) ? c.slice(strip.length) : c);

  const limit = 500;
  $("table").innerHTML = filtered.length
    ? `<table><thead><tr>${columns.map((c) => `<th>${esc(label(c))}</th>`).join("")}<th>Updated</th></tr></thead><tbody>${
      filtered.slice(0, limit).map(({ r, f }) => `<tr title="${esc(r.collection)}/${esc(r.id)}">${columns.map((c) => `<td>${esc(formatValue(c, f[c]))}</td>`).join("")}<td class="muted">${esc(new Date(r.updatedAt).toLocaleString())}</td></tr>`).join("")
    }</tbody></table>`
    : `<p class="empty">${q ? "Nothing matches." : "No records here."}</p>`;
  $("table-note").textContent = filtered.length > limit ? `Showing the ${limit} newest of ${filtered.length.toLocaleString()}. Search to narrow it down.` : "";
}

// ---------- ending ----------

/** Forgets the key and every decrypted record. */
function lock(_reason) {
  clearTimers();
  state.dataKey = null;
  state.aadPrefix = "";
  state.grant = null;
  state.records.clear();
  if ($("table")) $("table").innerHTML = "";
  if ($("qr")) $("qr").innerHTML = "";
}

async function endLink() {
  const link = state.link;
  if (!link) return;
  state.link = null;
  await fetch(`/api/apps/${state.appId}/links/${link.linkId}/end`, { method: "POST" }).catch(() => {});
}

function lockAndShow(reason) {
  lock(reason);
  void endLink();
  $("locked-text").textContent = `${reason} The key was removed from this page.`;
  show("locked");
}

// ---------- start ----------

async function start() {
  state.appId = new URLSearchParams(location.search).get("app");
  for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) {
    addEventListener(ev, () => { state.lastInput = Date.now(); }, { capture: true, passive: true });
  }
  // Closing or leaving the page ends the grant on the server too.
  addEventListener("pagehide", () => {
    if (state.link) navigator.sendBeacon(`/api/apps/${state.appId}/links/${state.link.linkId}/end`);
    lock(null);
  });
  $("new-code").addEventListener("click", () => void startLink());
  $("relink").addEventListener("click", () => void startLink());
  $("lock-now").addEventListener("click", () => lockAndShow("You locked it."));
  $("tabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-tab]");
    if (!b) return;
    state.tab = b.dataset.tab;
    render();
  });
  $("search").addEventListener("input", (e) => {
    state.search = e.target.value;
    render();
  });

  if (!state.appId || !/^[0-9a-f-]{36}$/.test(state.appId)) return problem("Open this page from an app's page in the dashboard.");
  if (!window.isSecureContext || !crypto.subtle) return problem("This page needs a secure connection (HTTPS) for its encryption.");
  try {
    const session = await api("/api/session");
    if (!session.loggedIn) return show("signed-out");
    state.app = await api(`/api/apps/${state.appId}`);
  } catch (err) {
    if (err.status !== undefined) problem(err.status === 404 ? "This app doesn't exist, or your role can't see it." : err.message);
    return;
  }
  document.title = `${state.app.name} · Encrypted data · Heaven`;
  $("app-name").textContent = state.app.name;
  await startLink();
}

if (typeof document !== "undefined" && document.getElementById("viewer")) void start();
