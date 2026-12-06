// Server page (disk, memory, space used), Activity page and the warning banner.
import { $, api, esc, fmtBytes, setSystemStatus, statTile, toast } from "./common.js";

const engineLabel = (e) => ({ postgres: "PostgreSQL", mongo: "MongoDB", redis: "Redis" })[e] ?? e;
const LEVEL_CLASS = { ok: "", warn: "slow", critical: "down" };
const levelBadge = (level) => `<span class="status ${LEVEL_CLASS[level] || "up"}">${{ ok: "Normal", warn: "High", critical: "Nearly full" }[level] ?? "Normal"}</span>`;

export function ago(date) {
  if (!date) return "never";
  const s = Math.round((Date.now() - new Date(date).getTime()) / 1000);
  if (s < 60) return `${Math.max(s, 0)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function meter(pct, level) {
  const p = Math.max(0, Math.min(100, pct ?? 0));
  return `<div class="meter" data-level="${level ?? "ok"}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p}"><span style="width:${p}%"></span></div>`;
}

const tile = (label, value, sub, extra = "", icon = "", badge = "") => statTile({ icon, label, value, sub, extra, badge });

// ---------------- banner (every page) ----------------

/** Shows a warning across the top while the disk or Redis memory is nearly full. */
export function renderBanner(sys) {
  const problems = [];
  if (sys?.disk && sys.disk.level !== "ok") problems.push({ level: sys.disk.level, text: `Server disk is ${sys.disk.usedPct}% full (${fmtBytes(sys.disk.freeBytes)} free).` });
  if (sys?.redis && sys.redis.level !== "ok") problems.push({ level: sys.redis.level, text: `Redis memory is ${sys.redis.usedPct}% full: writes fail when it reaches 100%.` });
  setSystemStatus("server", problems.map((p) => ({ level: p.level, text: p.level === "critical" ? "Server needs attention" : "Server warning" })));
  const el = $("sys-banner");
  el.hidden = problems.length === 0;
  if (!problems.length) return;
  el.dataset.level = problems.some((p) => p.level === "critical") ? "critical" : "warn";
  el.innerHTML = `<svg class="ic"><use href="#i-alert"/></svg><span>${problems.map((p) => esc(p.text)).join(" ")}</span><a href="#server">Details</a>`;
}

export async function refreshBanner() {
  try { renderBanner(await api("/api/system")); } catch { /* banner is optional */ }
}

// ---------------- Server page ----------------

export async function showServer(fresh = false) {
  $("sv-error").textContent = "";
  try {
    const sys = await api(`/api/system${fresh ? "?fresh=1" : ""}`);
    renderServer(sys);
    renderBanner(sys);
  } catch (err) {
    $("sv-error").textContent = err.message;
  }
}

function renderServer(sys) {
  const tiles = [];
  if (sys.disk) {
    const d = sys.disk;
    tiles.push(tile("Disk", `${d.usedPct}<small>%</small>`, `${fmtBytes(d.usedBytes)} of ${fmtBytes(d.totalBytes)} · ${fmtBytes(d.freeBytes)} free`, meter(d.usedPct, d.level), "server", levelBadge(d.level)));
  }
  const m = sys.memory;
  const swap = m.swapTotalBytes ? `swap ${fmtBytes(m.swapUsedBytes)} of ${fmtBytes(m.swapTotalBytes)}` : "no swap";
  const memLevel = m.usedPct >= 95 ? "critical" : m.usedPct >= 85 ? "warn" : "ok";
  tiles.push(tile("Memory", `${m.usedPct}<small>%</small>`, `${fmtBytes(m.totalBytes - m.availableBytes)} of ${fmtBytes(m.totalBytes)} · ${swap}`,
    meter(m.usedPct, memLevel), "memory", levelBadge(memLevel)));
  if (sys.redis) {
    const r = sys.redis;
    tiles.push(r.maxBytes
      ? tile("Redis memory", `${r.usedPct}<small>%</small>`, `${fmtBytes(r.usedBytes)} of ${fmtBytes(r.maxBytes)} limit`, meter(r.usedPct, r.level), "db", levelBadge(r.level))
      : tile("Redis memory", fmtBytes(r.usedBytes), "No limit set", "", "db"));
  }
  const b = sys.lastBackup;
  tiles.push(tile("Last backup", b ? ago(b.at) : "–",
    b ? esc(new Date(b.at).toLocaleString()) : "None reported yet. See scripts/backup.sh", "", "archive",
    b ? `<span class="status ${{ info: "up", warn: "slow", error: "down" }[b.level]}">${{ info: "OK", warn: "Not uploaded", error: "Failed" }[b.level]}</span>` : ""));
  $("sv-stats").innerHTML = tiles.join("");

  const rows = [
    ...sys.databases.map((d) => ({
      href: `#databases/${d.id}`, name: d.name, kind: engineLabel(d.engine), mark: `<span class="engine-mark sm" data-engine="${d.engine}"><svg class="ic"><use href="#i-db"/></svg></span>`,
      bytes: d.bytes, error: d.error,
      items: d.items == null ? "" : `${d.approximate ? "over " : ""}${d.items.toLocaleString()} ${{ postgres: "table", mongo: "collection", redis: "key" }[d.engine]}${d.items === 1 ? "" : "s"}`,
    })),
    ...sys.buckets.map((bk) => ({
      href: `#storage/${encodeURIComponent(bk.name)}`, name: bk.name, kind: "Bucket", mark: `<span class="engine-mark sm bucket"><svg class="ic"><use href="#i-folder"/></svg></span>`,
      bytes: bk.bytes, items: `${bk.files.toLocaleString()} file${bk.files === 1 ? "" : "s"}`,
    })),
  ].sort((a, c) => (c.bytes ?? 0) - (a.bytes ?? 0));
  const max = Math.max(1, ...rows.map((r) => r.bytes ?? 0));
  $("sv-usage").innerHTML = rows.length
    ? rows.map((r) => `<a class="usage-row" href="${r.href}">
        ${r.mark}
        <span class="u-name"><b>${esc(r.name)}</b><small>${esc(r.kind)}${r.items ? ` · ${esc(r.items)}` : ""}</small></span>
        <span class="u-bar"><span style="width:${((r.bytes ?? 0) / max) * 100}%"></span></span>
        <span class="u-size">${r.bytes == null ? `<span class="muted" title="${esc(r.error ?? "")}">unknown</span>` : fmtBytes(r.bytes)}</span>
      </a>`).join("")
    : `<p class="muted pad">No databases or buckets yet.</p>`;
  const total = rows.reduce((n, r) => n + (r.bytes ?? 0), 0);
  $("sv-note").textContent = `${fmtBytes(total)} in total · measured ${ago(sys.measuredAt)} · Redis sizes are memory, the rest is disk`;
}

// ---------------- Activity page ----------------

let filter = "all";
let oldestId = null;
let extended = false; // older pages loaded: don't reset the list on auto-refresh

const KIND_LABEL = {
  auth: "Login", database: "Database", bucket: "Storage", server: "Server", backup: "Backup", deploy: "Deploy",
};

function dayLabel(d) {
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - day) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric", year: day.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

let lastDay = null;
function itemHtml(it) {
  const at = new Date(it.at);
  const day = dayLabel(at);
  const head = day !== lastDay ? `<li class="act-day">${esc(day)}</li>` : "";
  lastDay = day;
  const group = KIND_LABEL[it.kind.split(".")[0]] ?? it.kind.split(".")[0];
  return `${head}<li class="act" data-level="${it.level}" data-kind="${esc(it.kind)}">
    <span class="act-dot" aria-label="${it.level}"></span>
    <div class="act-body"><div class="act-msg">${esc(it.message)}</div>
      <div class="act-meta"><span class="badge tiny">${esc(group)}</span>${it.ip ? `<span>${esc(it.ip)}</span>` : ""}</div></div>
    <time datetime="${at.toISOString()}" title="${esc(at.toLocaleString())}">${at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
  </li>`;
}

export async function showActivity(more = false) {
  $("ac-error").textContent = "";
  try {
    const q = new URLSearchParams({ limit: "50", filter });
    if (more && oldestId) q.set("before", String(oldestId));
    extended = more;
    const { items, more: hasMore } = await api(`/api/activity?${q}`);
    if (!more) lastDay = null;
    const html = items.map(itemHtml).join("");
    if (more) $("ac-list").insertAdjacentHTML("beforeend", html);
    else $("ac-list").innerHTML = html;
    if (items.length) oldestId = items[items.length - 1].id;
    const empty = !more && items.length === 0;
    $("ac-empty").hidden = !empty;
    $("ac-panel").hidden = empty;
    $("ac-empty-text").textContent = filter === "problems" ? "No warnings or errors. Everything is fine." : "Events appear here as they happen.";
    $("ac-more").hidden = !hasMore;
  } catch (err) {
    $("ac-error").textContent = err.message;
  }
}

export function autoRefreshActivity() {
  if (!extended) showActivity();
}

export function initServer() {
  $("sv-refresh").addEventListener("click", async () => {
    $("sv-refresh").disabled = true;
    try { await showServer(true); toast("Measured just now"); } finally { $("sv-refresh").disabled = false; }
  });
  $("ac-filter").addEventListener("click", (e) => {
    const b = e.target.closest("[data-filter]");
    if (!b) return;
    filter = b.dataset.filter;
    document.querySelectorAll("#ac-filter [data-filter]").forEach((x) => x.classList.toggle("active", x === b));
    showActivity();
  });
  $("ac-more").addEventListener("click", () => showActivity(true));
}
