// Small helpers shared by the dashboard modules.
export const $ = (id) => document.getElementById(id);

let unauthorizedHandler = () => {};
export function onUnauthorized(fn) {
  unauthorizedHandler = fn;
}

let gateHandler = () => {};
/** Called when the server says the account must change its password or set up 2FA first. */
export function onGate(fn) {
  gateHandler = fn;
}

// ---------- the logged-in account and what its role allows ----------
let me = null;
export function setMe(user) {
  me = user;
  applyPerms();
}
export const currentUser = () => me;
export const can = (perm) => !!me && me.permissions.includes(perm);

/** Elements with data-perm="databases.create" (etc.) are hidden for roles without that permission. */
export function applyPerms(root = document) {
  root.querySelectorAll("[data-perm]").forEach((el) => el.classList.toggle("no-perm", !can(el.dataset.perm)));
}

// ---------- inactivity: only real clicks and typing count, not the automatic refresh ----------
const INPUT_KEY = "heaven.lastInput"; // shared between tabs
let lastInput = Date.now();

// The mouse only passing over the window doesn't count: with Heaven open beside another app, every trip of
// the cursor across it would restart the timer. Neither does scrolling a window that isn't focused (macOS
// scrolls whatever is under the pointer), for the same reason.
function noteInput(e) {
  if (e.type === "wheel" && !document.hasFocus()) return;
  const now = Date.now();
  if (now - lastInput < 2000) return; // scrolling fires many events
  lastInput = now;
  try { localStorage.setItem(INPUT_KEY, String(now)); } catch { /* this tab still counts */ }
}
for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) {
  window.addEventListener(ev, noteInput, { capture: true, passive: true });
}

/** Milliseconds since the last click or key press in any Heaven tab. */
export function idleMs() {
  let shared = 0;
  try { shared = Number(localStorage.getItem(INPUT_KEY)) || 0; } catch { /* ignore */ }
  return Math.max(0, Date.now() - Math.max(lastInput, shared));
}

export async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    // The server uses this to log out people who walked away, even if this page keeps refreshing.
    headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), "X-Heaven-Idle": String(idleMs()) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (res.status === 401 && !path.startsWith("/api/login") && !path.startsWith("/api/me/")) {
    const data = await res.json().catch(() => ({}));
    unauthorizedHandler(data);
    throw new Error(data.error || "Not logged in");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 403 && data.gate) {
    gateHandler(data.gate);
    throw new Error(data.error);
  }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export function fmtBytes(n) {
  if (n == null) return "–";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** Copy text and briefly show "Copied" on the button. */
export async function copyWithFeedback(btn, text) {
  await navigator.clipboard.writeText(text);
  const old = btn.textContent;
  btn.textContent = "Copied";
  setTimeout(() => (btn.textContent = old), 1200);
}

/** Small confirmation message in the corner. kind: "ok" | "error" */
export function toast(message, kind = "ok") {
  const box = document.getElementById("toasts");
  if (!box) return;
  const el = document.createElement("div");
  el.className = `toast${kind === "error" ? " error" : ""}`;
  el.textContent = message;
  box.append(el);
  setTimeout(() => {
    el.classList.add("leaving");
    setTimeout(() => el.remove(), 250);
  }, 2600);
}

// ---------- theme: "light" | "dark" | "system" (stored per browser) ----------
export function currentTheme() {
  try { return localStorage.getItem("heaven.theme") || "system"; } catch { return "system"; }
}

export function setTheme(choice) {
  if (choice === "light" || choice === "dark") document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
  try { localStorage.setItem("heaven.theme", choice); } catch { /* not saved, still applied */ }
  document.querySelectorAll("[data-theme-choice]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeChoice === choice)));
  document.dispatchEvent(new CustomEvent("themechange"));
}

/** Buttons with data-open="<dialog id>" open that dialog; [data-close] inside a dialog closes it. */
export function initDialogs() {
  document.addEventListener("click", (e) => {
    const opener = e.target.closest("[data-open]");
    if (opener) {
      const dialog = document.getElementById(opener.dataset.open);
      if (dialog && !dialog.open) {
        dialog.showModal();
        dialog.querySelector("input:not([type=radio]):not([type=checkbox])")?.focus();
      }
      return;
    }
    const closer = e.target.closest("dialog [data-close]");
    if (closer) closer.closest("dialog").close();
  });
  // Clicking the dimmed backdrop closes modals too.
  document.querySelectorAll("dialog.modal").forEach((d) => d.addEventListener("click", (e) => { if (e.target === d) d.close(); }));
}

// ---------- stat tiles ----------

/**
 * A tile's state: a colored dot and a word when all is well; a warning or error icon instead of the dot when
 * something needs a look. `kind` is "up", "slow" or "down", as for the .status pills.
 */
export const tileState = (kind, word, title = "") =>
  `<span class="state ${kind}"${title ? ` title="${esc(title)}"` : ""}>${kind === "up" ? `<i class="dot"></i>` : `<svg class="ic"><use href="#i-${kind === "down" ? "error" : "alert"}"/></svg>`}<span>${esc(word)}</span></span>`;

/** A stat tile: an icon and a label, a big value, and a line under it. `badge` sits at the end of the label row. */
export const statTile = ({ icon, label, value, sub = "", extra = "", badge = "" }) =>
  `<div class="stat"><div class="label">${icon ? `<span class="chip-ic"><svg class="ic"><use href="#i-${icon}"/></svg></span>` : ""}<span class="label-text">${label}</span></div>${badge ? `<div class="badge-slot">${badge}</div>` : ""}<div class="value">${value}</div>${extra ? `<div class="extra">${extra}</div>` : ""}<div class="sub">${sub}</div></div>`;

// ---------- "All systems normal" in the sidebar ----------

const sysProblems = new Map(); // source → [{ level: "warn" | "critical", text }]

/** Each source (server checks, database checks) reports its problems; the sidebar shows the worst. */
export function setSystemStatus(source, problems) {
  sysProblems.set(source, problems);
  const all = [...sysProblems.values()].flat();
  const pill = $("sys-pill");
  if (!pill) return;
  pill.hidden = false;
  const worst = all.find((p) => p.level === "critical") ?? all[0];
  pill.dataset.level = worst ? worst.level : "ok";
  pill.textContent = !worst ? "All systems normal" : all.length > 1 ? `${all.length} problems need attention` : worst.text;
  pill.title = all.map((p) => p.text).join("\n");
}
