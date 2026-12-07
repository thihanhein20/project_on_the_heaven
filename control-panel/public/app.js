import { enter, initAccount, showGate, showLogin } from "./account.js";
import { $, api, can, copyWithFeedback, currentTheme, esc, fmtBytes, initDialogs, onGate, onUnauthorized, setSystemStatus, setTheme, statTile, toast } from "./common.js";
import { initTeam, showTeam } from "./team.js";
import { initExplorer, showExplorer } from "./explorer.js";
import { initStorage, showStorage } from "./storage.js";
import { refreshApps, setAppsCount, showApps } from "./apps.js";
import { ago, autoRefreshActivity, initServer, refreshBanner, showActivity, showServer } from "./server.js";

const SLOW_MS = 100;
const REFRESH_MS = 15000;

let refreshTimer = null;
let current = null; // database whose page is open
let currentSub = "overview";
let currentHours = 24;
let revealed = false;

// ---------- helpers ----------
const fmtMs = (v) => (v == null ? "–" : v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v).toString());
const fmtPct = (v) => (v == null ? "–" : `${v >= 99.95 ? 100 : v.toFixed(1)}%`);
const engineLabel = (e) => ({ postgres: "PostgreSQL", mongo: "MongoDB", redis: "Redis" })[e] ?? e;

function statusOf(lat, paused = false) {
  if (paused) return { cls: "paused", text: "paused" };
  if (!lat || lat.lastOk == null) return { cls: "", text: "waiting for first check" };
  if (!lat.lastOk) return { cls: "down", text: "down" };
  if (lat.lastLatencyMs >= SLOW_MS) return { cls: "slow", text: "slow" };
  return { cls: "up", text: "up" };
}

function sizeText(size, engine) {
  if (!size || size.bytes == null) return null;
  const unit = { postgres: "table", mongo: "collection", redis: "key" }[engine];
  const items = size.items == null ? "" : `${size.approximate ? "over " : ""}${size.items.toLocaleString()} ${unit}${size.items === 1 ? "" : "s"}`;
  return { bytes: fmtBytes(size.bytes), items };
}

// ---------- views ----------
function showApp() {
  $("host-name").textContent = location.host;
  if (can("apps.view")) api("/api/apps").then((apps) => setAppsCount(apps.length), () => {});
  route();
  clearInterval(refreshTimer);
  refreshTimer = setInterval(refresh, REFRESH_MS);
}

function stopRefresh() {
  clearInterval(refreshTimer);
}

// Everything lives in the URL hash:
//   #databases, #databases/<id>/<overview|tables|diagram|query>, #storage, #storage/<bucket>/<folder...>,
//   #apps, #apps/<id>, #server, #activity, #team
const TABS = ["databases", "storage", "apps", "server", "activity", "team"];
const TAB_PERM = { databases: "databases.view", storage: "buckets.view", apps: "apps.view", server: "server.view", activity: "activity.view", team: "users.manage" };

function route() {
  let [tab, ...rest] = (location.hash.slice(1) || "databases").split("/");
  if (!TABS.includes(tab)) tab = "databases";
  // Pages the role can't see fall back to the first one it can.
  if (!can(TAB_PERM[tab])) {
    tab = TABS.find((t) => can(TAB_PERM[t])) ?? "none";
    rest = [];
  }
  for (const t of TABS) $(`tab-${t}`).hidden = t !== tab;
  $("tab-none").hidden = tab !== "none";
  document.querySelectorAll(".tabs a").forEach((a) =>
    a.setAttribute("aria-current", a.getAttribute("href") === `#${tab}` ? "page" : "false"),
  );
  if (can("server.view")) refreshBanner(); else $("sys-banner").hidden = true;
  if (tab === "storage") return showStorage(rest.map(decodeURIComponent));
  if (tab === "apps") return showApps(rest);
  if (tab === "server") return showServer();
  if (tab === "activity") return showActivity();
  if (tab === "team") return showTeam();
  if (tab === "none") return;
  if (rest[0]) return showDbPage(rest[0], rest[1] || "overview");
  showHome();
}

function showHome() {
  current = null;
  $("db-page").hidden = true;
  $("db-home").hidden = false;
  refresh();
}

const SUBS = ["overview", "tables", "diagram", "query"];

async function showDbPage(id, sub) {
  if (!SUBS.includes(sub)) sub = "overview";
  const fresh = current?.id !== id;
  if (!fresh && current.paused && sub !== "overview") { location.hash = `databases/${id}`; return; }
  currentSub = sub;
  $("db-home").hidden = true;
  $("db-page").hidden = false;
  document.querySelectorAll("#d-tabs a").forEach((a) => {
    a.href = `#databases/${id}/${a.dataset.sub}`;
    a.setAttribute("aria-current", a.dataset.sub === sub ? "page" : "false");
  });
  for (const s of SUBS) $(`pane-${s}`).hidden = s !== sub;
  if (fresh) {
    revealed = false;
    currentHours = 24;
    $("d-confirm").value = "";
    $("d-error").textContent = "";
    document.querySelectorAll("#d-range [data-hours]").forEach((b) => b.classList.toggle("active", b.dataset.hours === "24"));
    $("d-name").textContent = "";
    await loadDetail(id);
  } else if (sub === "overview") {
    await loadDetail(id);
  }
  if (current && sub !== "overview" && !current.paused) showExplorer(sub, current);
}

window.addEventListener("hashchange", () => {
  if (!$("app-view").hidden) route();
});
onUnauthorized((data) => { stopRefresh(); showLogin(data?.reason); });
onGate((gate) => { stopRefresh(); showGate(gate); });
initAccount({ entered: showApp, left: stopRefresh });
initTeam();
initDialogs();
setTheme(currentTheme());
document.querySelectorAll("[data-theme-choice]").forEach((b) => b.addEventListener("click", () => setTheme(b.dataset.themeChoice)));
// Charts read colors from CSS variables at draw time: redraw when the theme changes.
document.addEventListener("themechange", () => { if (current && currentSub === "overview") loadChart(); });
initStorage();
initExplorer();
initServer();

// ---------- sparkline / chart ----------
function sparkline(points) {
  const vals = points.map((p) => p.avgMs).filter((v) => v != null);
  if (vals.length < 2) return `<svg class="spark" viewBox="0 0 100 36"></svg>`;
  const max = Math.max(...vals) * 1.1 || 1;
  const step = 100 / (points.length - 1);
  let d = "";
  points.forEach((p, i) => {
    if (p.avgMs == null) return;
    d += `${d ? "L" : "M"}${(i * step).toFixed(2)},${(34 - (p.avgMs / max) * 32).toFixed(2)} `;
  });
  return `<svg class="spark" viewBox="0 0 100 36" preserveAspectRatio="none">
    <path d="${d}" fill="none" stroke="var(--accent)" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>`;
}

function chart(points, hours) {
  if (!points.length) return `<p class="muted">No data for this period yet.</p>`;
  // Size the drawing to the real container so text stays readable on phones.
  const W = Math.max(300, Math.round($("d-chart").clientWidth || 600)), H = 220, L = 44, R = 10, T = 12, B = 26;
  const end = Date.now();
  // If there is less history than the selected range, zoom to the data we have.
  const firstT = new Date(points[0].t).getTime();
  const start = Math.max(end - hours * 3600 * 1000, Math.min(firstT, end - 5 * 60 * 1000));
  const x = (t) => L + ((new Date(t).getTime() - start) / (end - start)) * (W - L - R);
  const vals = points.flatMap((p) => (p.avgMs == null ? [] : [p.avgMs]));
  const max = niceMax(vals.length ? Math.max(...vals) : 1);
  const y = (v) => T + (1 - v / max) * (H - T - B);

  let grid = "";
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i;
    grid += `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/>
             <text class="axis" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${fmtMs(v)}</text>`;
  }
  const fmtT = (t) => new Date(t).toLocaleString([], end - start > 36 * 3600 * 1000 ? { month: "short", day: "numeric" } : { hour: "2-digit", minute: "2-digit" });
  for (let i = 0; i <= 3; i++) {
    const t = start + ((end - start) / 3) * i;
    grid += `<text class="axis" x="${x(t)}" y="${H - 6}" text-anchor="${i === 0 ? "start" : i === 3 ? "end" : "middle"}">${fmtT(t)}</text>`;
  }

  // Break the line where there is no successful data, and across time gaps with no checks at all
  // (server off): a straight line over hours without data would invent values.
  const times = points.map((p) => new Date(p.t).getTime());
  const steps = times.slice(1).map((t, i) => t - times[i]).sort((m, n) => m - n);
  const gapMs = Math.max(3 * (steps[Math.floor(steps.length / 2)] ?? 0), 90 * 1000);
  const joined = (i) => i > 0 && i < points.length && points[i - 1].avgMs != null && points[i].avgMs != null && times[i] - times[i - 1] <= gapMs;
  let line = "", area = "", dots = "", segStart = null, lastX = null;
  points.forEach((p, i) => {
    if (p.avgMs != null && !joined(i) && !joined(i + 1)) dots += `<circle cx="${x(p.t)}" cy="${y(p.avgMs)}" r="2.5" fill="var(--accent)"/>`;
  });
  points.forEach((p, i) => {
    if (segStart !== null && !joined(i)) {
      area += `L${lastX},${y(0)} L${segStart},${y(0)} Z `;
      segStart = null;
    }
    if (p.avgMs == null) return;
    const px = x(p.t).toFixed(1), py = y(p.avgMs).toFixed(1);
    if (segStart === null) { line += `M${px},${py} `; area += `M${px},${y(0)} L${px},${py} `; segStart = px; }
    else { line += `L${px},${py} `; area += `L${px},${py} `; }
    lastX = px;
  });
  if (segStart !== null) area += `L${lastX},${y(0)} L${segStart},${y(0)} Z`;

  const fails = points.filter((p) => p.failures > 0)
    .map((p) => `<rect class="fail" x="${x(p.t) - 1.5}" y="${T}" width="3" height="${H - T - B}" opacity=".35"><title>${p.failures} failed check(s)</title></rect>`).join("");

  chartData = { points, x, y, W, T };
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Latency over time, in milliseconds">
    <defs><linearGradient id="chart-fill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" style="stop-color: var(--accent); stop-opacity: .22"/><stop offset="1" style="stop-color: var(--accent); stop-opacity: 0"/>
    </linearGradient></defs>
    ${grid}${fails}<path class="area" d="${area}"/><path class="line" d="${line}"/>${dots}
    <g class="xhair-layer" visibility="hidden"><line class="xhair" y1="${T}" y2="${H - B}"/><circle class="xhair-dot" r="4.5"/></g>
    <rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent"/></svg>
    <div class="chart-tip" hidden></div>`;
}

let chartData = null;

/** Crosshair + tooltip: snaps to the nearest time bucket under the pointer. */
function bindChartHover() {
  const box = $("d-chart");
  const svg = box.querySelector("svg");
  if (!svg || !chartData) return;
  const layer = svg.querySelector(".xhair-layer");
  const [line, dot] = [layer.querySelector("line"), layer.querySelector("circle")];
  const tip = box.querySelector(".chart-tip");
  const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  svg.addEventListener("pointermove", (e) => {
    const { points, x, y, W, T } = chartData;
    const px = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse()).x;
    let best = points[0];
    for (const p of points) if (Math.abs(x(p.t) - px) < Math.abs(x(best.t) - px)) best = p;
    const bx = x(best.t);
    line.setAttribute("x1", bx);
    line.setAttribute("x2", bx);
    dot.style.display = best.avgMs == null ? "none" : "";
    if (best.avgMs != null) { dot.setAttribute("cx", bx); dot.setAttribute("cy", y(best.avgMs)); }
    layer.setAttribute("visibility", "visible");
    tip.innerHTML = `<div class="t">${esc(when(best.t))}</div>` +
      (best.avgMs != null ? `<div class="r"><span>Average</span><b>${fmtMs(best.avgMs)} ms</b></div><div class="r"><span>Slowest</span><b>${fmtMs(best.maxMs)} ms</b></div>` : "") +
      `<div class="r"><span>Checks</span><b>${best.total}</b></div>` +
      (best.failures ? `<div class="r bad"><span>Failed</span><b>${best.failures}</b></div>` : "");
    tip.hidden = false;
    const scale = svg.getBoundingClientRect().width / W;
    let left = bx * scale + 14;
    if (left + tip.offsetWidth > box.clientWidth) left = bx * scale - tip.offsetWidth - 14;
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = `${T * scale}px`;
  });
  svg.addEventListener("pointerleave", () => { layer.setAttribute("visibility", "hidden"); tip.hidden = true; });
}


function niceMax(v) {
  const exp = Math.pow(10, Math.floor(Math.log10(v || 1)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * exp >= v * 1.1) return m * exp;
  return 10 * exp;
}

// ---------- list ----------
async function renderHomeStats(dbs, seq) {
  let buckets = [];
  try { buckets = await api("/api/buckets"); } catch { /* storage tile shows 0 */ }
  if (seq !== refreshSeq) return;
  // Paused databases are switched off on purpose: they are not counted as down.
  const paused = dbs.filter((d) => d.paused).length;
  const running = dbs.filter((d) => !d.paused);
  const up = running.filter((d) => d.latency?.lastOk).length;
  const down = running.filter((d) => d.latency?.lastOk === false).length;
  const avgs = dbs.map((d) => d.latency?.avgMs).filter((v) => v != null);
  const avg = avgs.length ? avgs.reduce((a, b) => a + b, 0) / avgs.length : null;
  const perEngine = ["postgres", "mongo", "redis"]
    .map((e) => [e, dbs.filter((d) => d.engine === e).length]).filter(([, n]) => n > 0)
    .map(([e, n]) => `${n} ${engineLabel(e)}`).join(" · ");
  const bytes = buckets.reduce((n, b) => n + b.usage.bytes, 0);
  const files = buckets.reduce((n, b) => n + b.usage.files, 0);
  const tiles = [
    ["db", "Databases", `${dbs.length}`, perEngine || "None yet"],
    ["check", "Healthy", `${up}<small>/ ${running.length}</small>`,
      down ? `<span class="status down">${down} not responding</span>`
        : running.length ? `<span class="ok-text">All responding</span>${paused ? ` · ${paused} paused` : ""}`
        : paused ? `${paused} paused` : "Nothing to check yet"],
    ["gauge", "Average latency", avg == null ? "–" : `${fmtMs(avg)}<small>ms</small>`, "Last 24 hours, all databases"],
    ["folder", "Storage used", fmtBytes(bytes), `${files.toLocaleString()} file${files === 1 ? "" : "s"} in ${buckets.length} bucket${buckets.length === 1 ? "" : "s"}`],
  ];
  $("home-stats").innerHTML = tiles.map(([icon, label, value, sub]) => statTile({ icon, label, value, sub })).join("");
  setSystemStatus("databases", down ? [{ level: "critical", text: `${down} database${down === 1 ? "" : "s"} not responding` }] : []);
}

let refreshSeq = 0; // only the newest refresh may draw: a slow, older one must not overwrite it

async function refresh() {
  if (can("server.view")) refreshBanner();
  if (!$("tab-team").hidden) return showTeam(true);
  if (!$("tab-server").hidden) return showServer();
  if (!$("tab-apps").hidden) return refreshApps();
  if (!$("tab-activity").hidden) return autoRefreshActivity();
  if ($("tab-databases").hidden) return;
  if (!$("db-page").hidden) {
    if (current && currentSub === "overview") loadDetail(current.id); // keep latency fresh
    return;
  }
  const seq = ++refreshSeq;
  let dbs;
  try { dbs = await api("/api/databases"); } catch { return; }
  if (seq !== refreshSeq) return;
  $("empty").hidden = dbs.length > 0;
  $("db-list").hidden = dbs.length === 0;
  renderHomeStats(dbs, seq);
  $("refresh-note").textContent = `Updated ${new Date().toLocaleTimeString()} · refreshes every ${REFRESH_MS / 1000}s`;

  const sparks = await Promise.all(
    dbs.map((db) => api(`/api/databases/${db.id}/latency?hours=1`).then((r) => r.points).catch(() => [])),
  );
  if (seq !== refreshSeq || !$("db-page").hidden) return;

  lastDbs = dbs;
  lastSparks = new Map(dbs.map((db, i) => [db.id, sparks[i]]));
  renderDbList();
}

/** "Direct": created on this page, apps use its connection string. "App": holds an App Data app's data. */
function sourcePill(db, { link = false } = {}) {
  if (db.source === "app" && db.app) {
    const tip = `Holds the data of the app ${db.app.name}. Apps reach it with the app's URL and keys, not a connection string.`;
    const inner = `<svg class="ic"><use href="#i-apps"/></svg>App${link ? ` · ${esc(db.app.name)}` : ""}`;
    return link && can("apps.view")
      ? `<a class="src-pill app" href="#apps/${db.app.id}" title="${esc(tip)}">${inner}</a>`
      : `<span class="src-pill app" title="${esc(tip)}">${inner}</span>`;
  }
  return `<span class="src-pill direct" title="Created on the Databases page. Apps connect with its connection string."><svg class="ic"><use href="#i-key"/></svg>Direct</span>`;
}

let lastDbs = [];
let lastSparks = new Map();
let dbFilter = (() => { try { return localStorage.getItem("heaven.dbFilter") || "all"; } catch { return "all"; } })();

function renderDbList() {
  const dbs = lastDbs;
  const counts = { all: dbs.length, direct: dbs.filter((d) => d.source !== "app").length, app: dbs.filter((d) => d.source === "app").length };
  if (!counts[dbFilter]) dbFilter = "all";
  document.querySelectorAll("#db-filter [data-source]").forEach((b) => {
    const k = b.dataset.source;
    b.classList.toggle("active", k === dbFilter);
    b.setAttribute("aria-pressed", String(k === dbFilter));
    b.innerHTML = `${{ all: "All", direct: "Direct", app: "App" }[k]} <span class="seg-count">${counts[k]}</span>`;
    b.disabled = k !== "all" && !counts[k];
  });
  $("db-filter").hidden = !counts.app || !counts.direct; // nothing to tell apart
  const shown = dbs.filter((d) => dbFilter === "all" || (dbFilter === "app") === (d.source === "app"));
  $("db-list").innerHTML = shown.map((db) => {
    const lat = db.latency;
    const st = statusOf(lat, db.paused);
    return `<button class="card${db.paused ? " is-paused" : ""}" data-id="${db.id}">
      <div class="card-top">
        <span class="engine-mark" data-engine="${db.engine}"><svg class="ic"><use href="#i-db"/></svg></span>
        <span class="card-title"><span class="card-name">${esc(db.name)}</span><span class="card-sub">${engineLabel(db.engine)}${sizeText(db.size, db.engine) ? ` · ${sizeText(db.size, db.engine).bytes}` : ""}</span><span class="card-tags">${sourcePill(db)}</span></span>
        <span class="status ${st.cls}">${st.cls ? st.text : "pending"}</span>
      </div>
      <div class="card-metric">
        <span class="card-latency">${lat?.lastOk ? fmtMs(lat.lastLatencyMs) : "–"}</span><span class="unit">ms</span>
        <span class="muted small">latest check</span>
      </div>
      ${sparkline(lastSparks.get(db.id) ?? [])}
      <div class="card-meta">
        <span>24h avg <b>${fmtMs(lat?.avgMs)}</b> ms</span>
        <span>p95 <b>${fmtMs(lat?.p95Ms)}</b> ms</span>
        <span>uptime <b>${fmtPct(lat?.uptimePct)}</b></span>
      </div>
    </button>`;
  }).join("");
}

$("db-filter").addEventListener("click", (e) => {
  const b = e.target.closest("[data-source]");
  if (!b || b.disabled) return;
  dbFilter = b.dataset.source;
  try { localStorage.setItem("heaven.dbFilter", dbFilter); } catch { /* private window */ }
  renderDbList();
});

$("db-list").addEventListener("click", (e) => {
  const card = e.target.closest(".card");
  if (card) location.hash = `databases/${card.dataset.id}`;
});

// ---------- overview ----------
function mask(url) {
  return revealed ? url : url.replace(/(:\/\/[^:]+:)[^@]+@/, "$1••••••••@");
}

async function loadDetail(id) {
  try {
    const db = await api(`/api/databases/${id}`);
    current = db;
    const lat = db.latency;
    const st = statusOf(lat, db.paused);
    $("d-name").textContent = db.name;
    $("d-engine").textContent = engineLabel(db.engine);
    $("d-engine").dataset.engine = db.engine;
    $("d-source").outerHTML = sourcePill(db, { link: true }).replace(/^<(a|span) /, '<$1 id="d-source" ');
    $("tab-label-tables").textContent = { mongo: "Collections", redis: "Keys" }[db.engine] ?? "Tables";
    // Redis keys have no relationships to draw.
    const diagramTab = document.querySelector('#d-tabs a[data-sub="diagram"]');
    diagramTab.hidden = db.engine === "redis";
    if (db.engine === "redis" && currentSub === "diagram") location.hash = `databases/${db.id}/tables`;
    $("d-status").className = `status ${st.cls}`;
    $("d-status").textContent = db.paused ? `paused ${pausedAgo(db.pausedAt)}` : `${st.text} · checked ${ago(lat?.lastCheckedAt)}`;
    renderPause(db);
    const ms = (v) => (v == null ? "–" : `${fmtMs(v)}<small>ms</small>`);
    const size = sizeText(db.size, db.engine);
    $("d-stats").innerHTML = [
      ["Latest check", lat?.lastOk ? ms(lat.lastLatencyMs) : "–", ago(lat?.lastCheckedAt)],
      ["Average", ms(lat?.avgMs), "Last 24 hours"],
      ["95th percentile", ms(lat?.p95Ms), "95% of checks were faster"],
      ["Uptime", fmtPct(lat?.uptimePct), `${(lat?.checks ?? 0).toLocaleString()} checks in 24 hours`],
      ["Size", size?.bytes ?? "–", size ? `${size.items}${db.engine === "redis" ? " · in memory" : ""}` : "Measured every 5 minutes"],
    ].map(([label, value, sub]) => statTile({ label, value, sub })).join("");
    renderConn();
    $("d-failures").innerHTML = db.recentFailures.length
      ? `<div class="panel-head"><div><h2>Recent failures</h2><p class="muted small">The last checks that did not get an answer.</p></div></div><ul class="failures">${db.recentFailures.map((f) =>
          `<li><time>${new Date(f.checkedAt).toLocaleString()}</time>${esc(f.error)}</li>`).join("")}</ul>`
      : "";
    await loadChart();
  } catch (err) {
    $("d-error").textContent = err.message;
  }
}

function renderConn() {
  if (!current) return;
  $("d-ext").textContent = mask(current.connection.external);
  $("d-int").textContent = mask(current.connection.internal);
  const prefix = current.connection.keyPrefix;
  $("d-conn-note").hidden = !prefix;
  if (prefix) $("d-conn-note").innerHTML = `Every key must start with <code>${esc(prefix)}</code>, e.g. <code>${esc(prefix)}session:42</code>. Many clients can add it for you (ioredis: <code>keyPrefix</code>).`;
  renderCertNote(current.connection.certificate);
  $("d-reveal").innerHTML = `<svg class="ic"><use href="#i-key"/></svg>${revealed ? "Hide passwords" : "Show passwords"}`;
  // Roles without "see passwords" get connection strings with the password left out.
  $("d-reveal").hidden = !!current.connection.passwordHidden;
}

/** Which TLS certificate apps on the internet get, and whether they can verify it. */
function renderCertNote(cert) {
  const note = $("d-cert-note");
  note.hidden = !cert;
  if (!cert) return;
  const until = cert.expires ? new Date(cert.expires).toLocaleDateString() : "";
  note.classList.toggle("is-verified", cert.kind === "public");
  note.innerHTML = cert.kind === "public"
    ? `<svg class="ic"><use href="#i-shield"/></svg><span><b>Verified certificate.</b> ${esc(cert.issuer)} for <code>${esc(cert.host)}</code>${until ? `, valid until ${esc(until)}` : ""}, renewed automatically. Apps check it with the settings already in the string.</span>`
    : `<svg class="ic"><use href="#i-alert"/></svg><span><b>Encrypted, but not verifiable.</b> The certificate is Heaven's own, so apps can't check they reached this server. Point a domain at the server and set <code>DASHBOARD_DOMAIN</code> to get a verified one. <a href="/docs/databases#tls-certificates" target="_blank" rel="noopener">How</a></span>`;
}

async function loadChart() {
  if (!current) return;
  const { points } = await api(`/api/databases/${current.id}/latency?hours=${currentHours}`);
  $("d-chart").innerHTML = chart(points, currentHours);
  bindChartHover();
}

$("d-range").addEventListener("click", (e) => {
  const b = e.target.closest("[data-hours]");
  if (!b) return;
  currentHours = Number(b.dataset.hours);
  document.querySelectorAll("#d-range [data-hours]").forEach((x) => x.classList.toggle("active", x === b));
  loadChart();
});

$("d-check").addEventListener("click", async () => {
  if (!current) return;
  $("d-check").disabled = true;
  try {
    await api(`/api/databases/${current.id}/check`, { method: "POST" });
    await loadDetail(current.id);
    refresh();
  } catch (err) { $("d-error").textContent = err.message; }
  finally { $("d-check").disabled = false; }
});

// ---------- pause ----------
function pausedAgo(at) { return Date.now() - new Date(at).getTime() < 60_000 ? "just now" : ago(at); }
/** A paused database keeps its data, but its user can't log in: apps get "authentication failed". */
function renderPause(db) {
  const fromApp = db.source === "app";
  // Tables, Diagram and Query sign in as the database's user, so they can't work while it is paused.
  document.querySelectorAll('#d-tabs a[data-sub]:not([data-sub="overview"])').forEach((a) => a.classList.toggle("is-off", db.paused));
  if (db.paused && currentSub !== "overview") location.hash = `databases/${db.id}`;
  $("d-check").disabled = db.paused;
  $("d-rotate").disabled = db.paused;
  $("d-pause-panel").classList.toggle("is-paused", db.paused);
  $("d-stats").classList.toggle("is-paused", db.paused);
  $("d-chart").classList.toggle("is-paused", db.paused);
  $("d-pause-error").textContent = "";
  const btn = $("d-pause");
  if (fromApp && !db.paused) {
    $("d-pause-title").textContent = "Pause database";
    $("d-pause-text").innerHTML = `This database holds the data of the app <b>${esc(db.app?.name ?? "")}</b>. Pause the app on its page instead: its users get a clear "paused" message rather than errors.`;
    btn.hidden = !db.app || !can("apps.view");
    btn.innerHTML = `<svg class="ic"><use href="#i-apps"/></svg>Open app`;
    btn.dataset.act = "app";
    return;
  }
  btn.hidden = false;
  if (db.paused) {
    $("d-pause-title").textContent = "Database paused";
    $("d-pause-text").textContent = `Paused ${pausedAgo(db.pausedAt)}. The data is kept, but apps can't connect and Heaven doesn't check it. Resume to let apps connect again with the same connection string.`;
    btn.innerHTML = `<svg class="ic fill"><use href="#i-play"/></svg>Resume`;
    btn.className = "small-btn primary";
    btn.dataset.act = "resume";
  } else {
    $("d-pause-title").textContent = "Pause database";
    $("d-pause-text").textContent = "Stops apps from connecting and disconnects them now, without deleting anything. Resume any time: the connection string stays the same.";
    btn.innerHTML = `<svg class="ic"><use href="#i-pause"/></svg>Pause`;
    btn.className = "small-btn";
    btn.dataset.act = "pause";
  }
}

$("d-pause").addEventListener("click", async () => {
  if (!current) return;
  const btn = $("d-pause");
  if (btn.dataset.act === "app") { location.hash = `apps/${current.app.id}`; return; }
  const act = btn.dataset.act;
  btn.disabled = true;
  $("d-pause-error").textContent = "";
  try {
    await api(`/api/databases/${current.id}/${act}`, { method: "POST" });
    toast(act === "pause" ? `Paused ${current.name}` : `Resumed ${current.name}`);
    await loadDetail(current.id);
  } catch (err) {
    $("d-pause-error").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

$("d-reveal").addEventListener("click", () => { revealed = !revealed; renderConn(); });

document.querySelectorAll("[data-copy]").forEach((btn) =>
  btn.addEventListener("click", async () => {
    const key = btn.dataset.copy === "d-ext" ? "external" : "internal";
    await copyWithFeedback(btn, current.connection[key]);
  }),
);


$("delete-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!current) return;
  $("d-error").textContent = "";
  try {
    await api(`/api/databases/${current.id}`, { method: "DELETE", body: { confirm: $("d-confirm").value } });
    toast(`Deleted ${current.name}`);
    // Drop its card right away so the list never shows it while the fresh list loads.
    document.querySelector(`#db-list .card[data-id="${current.id}"]`)?.remove();
    location.hash = "databases";
  } catch (err) { $("d-error").textContent = err.message; }
});

// ---------- rotate password ----------
$("d-rotate").addEventListener("click", () => {
  if (!current) return;
  $("r-user").textContent = current.username;
  $("r-name").textContent = current.name;
  $("rotate-error").textContent = "";
  $("r-note").textContent = current.engine === "mongo"
    ? "Apps that are connected right now stay connected until they reconnect; new connections need the new password."
    : "Apps that are connected right now are disconnected and must reconnect with the new password.";
});

$("rotate-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!current) return;
  const btn = e.submitter;
  btn.disabled = true;
  $("rotate-error").textContent = "";
  try {
    const db = await api(`/api/databases/${current.id}/rotate-password`, { method: "POST" });
    current = { ...current, connection: db.connection };
    revealed = true;
    renderConn();
    $("rotate-dialog").close();
    toast(`New password for ${db.name}. Update your apps.`);
  } catch (err) {
    $("rotate-error").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

// ---------- create ----------
$("create-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("create-error").textContent = "";
  const btn = e.submitter;
  btn.disabled = true;
  try {
    const db = await api("/api/databases", { method: "POST", body: { name: $("db-name").value.trim(), engine: document.querySelector('input[name="engine"]:checked').value } });
    $("db-name").value = "";
    $("create-db-dialog").close();
    toast(`Created ${db.name}`);
    location.hash = `databases/${db.id}`;
  } catch (err) {
    $("create-error").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

// ---------- start ----------
enter().catch(showLogin);
