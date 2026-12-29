// Server page (disk, memory, space used), Activity page and the warning banner.
import { $, api, esc, fmtBytes, setSystemStatus, statTile, tileState, toast } from "./common.js";

const engineLabel = (e) => ({ postgres: "PostgreSQL", mongo: "MongoDB", redis: "Redis" })[e] ?? e;
const LEVEL_CLASS = { ok: "", warn: "slow", critical: "down" };
const levelBadge = (level) => tileState(LEVEL_CLASS[level] || "up", { ok: "Normal", warn: "High", critical: "Critical" }[level] ?? "Normal");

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
  if (sys?.cpu?.level === "critical") problems.push({ level: "warn", text: `CPU has been at 90% or more for ${sys.cpu.busyMinutes} minutes.` });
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
  void loadCpuChart();
  void loadContainers();
}

// ---------------- containers ----------------

const cap = (w) => (w ? w[0].toUpperCase() + w.slice(1) : "");

/** [pill class, word] for a container: an icon and a word, never color alone. */
export function containerState(c) {
  if (c.state === "running") {
    if (c.health === "unhealthy") return ["down", "Unhealthy"];
    if (c.health === "starting") return ["slow", "Starting"];
    return ["up", "Running"];
  }
  if (c.state === "restarting") return ["down", "Restarting"];
  if (c.state === "paused") return ["paused", "Paused"];
  if (c.state === "exited") return c.exitCode === 0 ? ["paused", "Finished"] : ["down", `Exited (${c.exitCode ?? "?"})`];
  if (c.state === "dead") return ["down", "Dead"];
  return ["slow", cap(c.state)];
}

/** "Up 3 days (healthy)" → "Up 3 days": the health is already in the pill. */
const uptime = (status) => (status ?? "").replace(/\s*\((healthy|unhealthy|health: starting)\)\s*$/i, "");

function miniMeter(kind, label, value, pct, title = "") {
  const p = Math.max(0, Math.min(100, pct ?? 0));
  const level = p >= 90 ? "critical" : p >= 70 ? "warn" : "ok";
  return `<span class="ct-metric ${kind}"${title ? ` title="${esc(title)}"` : ""}><span class="ct-m-head"><small>${label}</small><b>${value}</b></span>` +
    `<span class="meter" data-level="${level}"><span style="width:${p}%"></span></span></span>`;
}

function containerRow(c) {
  const [cls, word] = containerState(c);
  const ours = c.project === lastContainers?.project;
  const title = ours && c.service ? c.service : c.name;
  // An image built without a name shows as a long sha256 id: the first 12 characters are enough to tell it apart.
  const image = c.image?.replace(/^sha256:([a-f0-9]{12})[a-f0-9]+$/, "$1");
  const bits = [image && image !== title ? image : null, uptime(c.status) || null];
  if (c.restarts > 0) bits.push(`restarted ${c.restarts}×`);
  const io = [];
  if (c.network) io.push(`Network: ${fmtBytes(c.network.rxBytes)} in, ${fmtBytes(c.network.txBytes)} out`);
  if (c.blockIo) io.push(`Disk: ${fmtBytes(c.blockIo.readBytes)} read, ${fmtBytes(c.blockIo.writeBytes)} written`);
  if (c.pids != null) io.push(`${c.pids} process${c.pids === 1 ? "" : "es"}`);
  const running = c.state === "running";
  const cpu = running && c.cpuPct != null
    ? miniMeter("ct-cpu", "CPU", `${c.cpuPct < 10 ? c.cpuPct.toFixed(1) : Math.round(c.cpuPct)}%`, c.cpuPct, "Share of the whole server's CPU")
    : `<span class="ct-metric ct-cpu muted"><span class="ct-m-head"><small>CPU</small><b>–</b></span></span>`;
  const m = c.memory;
  const mem = running && m
    ? miniMeter("ct-mem", "Memory", fmtBytes(m.usedBytes), m.limitBytes ? (m.usedBytes / m.limitBytes) * 100 : 0,
      m.limitBytes ? `${fmtBytes(m.usedBytes)} of ${fmtBytes(m.limitBytes)}${ours && c.service === "docker-proxy" ? " (its own limit)" : ""}` : "")
    : `<span class="ct-metric ct-mem muted"><span class="ct-m-head"><small>Memory</small><b>–</b></span></span>`;
  return `<div class="ct-row" data-state="${esc(c.state)}" data-service="${esc(c.service ?? "")}">
    <span class="engine-mark sm ct-mark"><svg class="ic"><use href="#i-box"/></svg></span>
    <span class="u-name"><b>${esc(title)}</b><small${io.length ? ` title="${esc(io.join(" · "))}"` : ""}>${esc(bits.filter(Boolean).join(" · "))}</small></span>
    <span class="ct-state"><span class="status ${cls}">${esc(word)}</span></span>
    ${cpu}${mem}
  </div>`;
}

let lastContainers = null;

async function loadContainers() {
  const box = $("sv-containers");
  try {
    const r = await api("/api/system/containers");
    if (!r.available) {
      lastContainers = null;
      box.innerHTML = `<p class="muted pad">${esc(r.reason)} Until then, on the server: <code>docker stats</code>.</p>`;
      $("sv-ct-note").textContent = "";
      return;
    }
    lastContainers = r;
    const ours = r.containers.filter((c) => c.project === r.project);
    const others = r.containers.filter((c) => c.project !== r.project);
    const group = (name, list) => list.length ? `<div class="ct-group">${esc(name)}</div>${list.map(containerRow).join("")}` : "";
    box.innerHTML = r.containers.length
      ? group("Heaven", ours) + group("Other containers on this server", others)
      : `<p class="muted pad">No containers.</p>`;
    const running = r.containers.filter((c) => c.state === "running");
    const cpu = running.reduce((n, c) => n + (c.cpuPct ?? 0), 0);
    const mem = running.reduce((n, c) => n + (c.memory?.usedBytes ?? 0), 0);
    $("sv-ct-note").textContent = `${running.length} of ${r.containers.length} running · ${Math.round(cpu)}% CPU · ${fmtBytes(mem)} memory · measured ${ago(r.measuredAt)}`;
  } catch (err) {
    box.innerHTML = `<p class="error pad">${esc(err.message)}</p>`;
  }
}

// ---------------- CPU chart ----------------

let cpuHours = 24;
let cpuChart = null; // { points, x, y, W, T } of the chart drawn now

const fmtPct = (v) => `${Math.round(v)}%`;

function drawCpu(points, hours) {
  const box = $("sv-cpu-chart");
  if (!points.length) {
    cpuChart = null;
    box.innerHTML = `<p class="muted">No CPU history yet: the first point appears after a minute.</p>`;
    return;
  }
  const W = Math.max(300, Math.round(box.clientWidth || 600)), H = 200, L = 40, R = 10, T = 12, B = 26;
  const end = Date.now();
  const firstT = new Date(points[0].t).getTime();
  const start = Math.max(end - hours * 3600 * 1000, Math.min(firstT, end - 10 * 60 * 1000));
  const x = (t) => L + ((new Date(t).getTime() - start) / (end - start)) * (W - L - R);
  const y = (v) => T + (1 - v / 100) * (H - T - B);
  let grid = "";
  for (const v of [0, 25, 50, 75, 100]) {
    grid += `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}%</text>`;
  }
  const fmtT = (t) => new Date(t).toLocaleString([], end - start > 36 * 3600 * 1000 ? { month: "short", day: "numeric" } : { hour: "2-digit", minute: "2-digit" });
  for (let i = 0; i <= 3; i++) {
    const t = start + ((end - start) / 3) * i;
    grid += `<text class="axis" x="${x(t)}" y="${H - 6}" text-anchor="${i === 0 ? "start" : i === 3 ? "end" : "middle"}">${fmtT(t)}</text>`;
  }
  // Break the line where nothing was measured (Heaven was stopped), instead of drawing across the gap.
  const times = points.map((p) => new Date(p.t).getTime());
  const steps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
  const gapMs = Math.max(3 * (steps[Math.floor(steps.length / 2)] ?? 0), 3 * 60 * 1000);
  const joinedAt = (i) => i > 0 && i < points.length && times[i] - times[i - 1] <= gapMs;
  // A point with no neighbour (the first minute after a start) has no line to draw: show it as a dot.
  const dots = points.filter((p, i) => !joinedAt(i) && !joinedAt(i + 1))
    .map((p) => `<circle class="dot" cx="${x(p.t).toFixed(1)}" cy="${y(p.avgPct).toFixed(1)}" r="3"/>`).join("");
  let line = "", peak = "", area = "", segStart = null, lastX = null;
  points.forEach((p, i) => {
    const px = x(p.t).toFixed(1);
    const joined = joinedAt(i);
    if (!joined && segStart !== null) { area += `L${lastX},${y(0)} L${segStart},${y(0)} Z `; segStart = null; }
    const py = y(p.avgPct).toFixed(1);
    if (segStart === null) { line += `M${px},${py} `; peak += `M${px},${y(p.maxPct).toFixed(1)} `; area += `M${px},${y(0)} L${px},${py} `; segStart = px; }
    else { line += `L${px},${py} `; peak += `L${px},${y(p.maxPct).toFixed(1)} `; area += `L${px},${py} `; }
    lastX = px;
  });
  if (segStart !== null) area += `L${lastX},${y(0)} L${segStart},${y(0)} Z`;
  cpuChart = { points, x, y, W, T };
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="CPU use over time, in percent">
    <defs><linearGradient id="cpu-fill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" style="stop-color: var(--accent); stop-opacity: .22"/><stop offset="1" style="stop-color: var(--accent); stop-opacity: 0"/>
    </linearGradient></defs>
    ${grid}<line class="busy-line" x1="${L}" x2="${W - R}" y1="${y(90)}" y2="${y(90)}"/>
    <path class="area" style="fill: url(#cpu-fill)" d="${area}"/><path class="peak" d="${peak}"/><path class="line" d="${line}"/>${dots}
    <g class="xhair-layer" visibility="hidden"><line class="xhair" y1="${T}" y2="${H - B}"/><circle class="xhair-dot" r="4.5"/></g>
    <rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent"/></svg>
    <div class="chart-tip" hidden></div>`;
  const svg = box.querySelector("svg");
  const layer = svg.querySelector(".xhair-layer");
  const [xl, dot] = [layer.querySelector("line"), layer.querySelector("circle")];
  const tip = box.querySelector(".chart-tip");
  const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  svg.addEventListener("pointermove", (e) => {
    const c = cpuChart;
    if (!c) return;
    const px = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse()).x;
    let best = c.points[0];
    for (const p of c.points) if (Math.abs(c.x(p.t) - px) < Math.abs(c.x(best.t) - px)) best = p;
    const bx = c.x(best.t);
    xl.setAttribute("x1", bx);
    xl.setAttribute("x2", bx);
    dot.setAttribute("cx", bx);
    dot.setAttribute("cy", c.y(best.avgPct));
    layer.setAttribute("visibility", "visible");
    tip.innerHTML = `<div class="t">${esc(when(best.t))}</div><div class="r"><span>Average</span><b>${fmtPct(best.avgPct)}</b></div>` +
      `<div class="r"><span>Peak</span><b>${fmtPct(best.maxPct)}</b></div>` +
      (best.stealPct >= 1 ? `<div class="r"><span>Steal</span><b>${fmtPct(best.stealPct)}</b></div>` : "");
    tip.hidden = false;
    const scale = svg.getBoundingClientRect().width / c.W;
    let left = bx * scale + 14;
    if (left + tip.offsetWidth > box.clientWidth) left = bx * scale - tip.offsetWidth - 14;
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = `${c.T * scale}px`;
  });
  svg.addEventListener("pointerleave", () => { layer.setAttribute("visibility", "hidden"); tip.hidden = true; });
}

async function loadCpuChart() {
  try {
    const hours = cpuHours;
    const r = await api(`/api/system/cpu?hours=${hours}`);
    if (hours !== cpuHours) return;
    drawCpu(r.points, hours);
  } catch (err) {
    $("sv-cpu-chart").innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

const CPU_BADGE = { ok: ["up", "Normal"], warn: ["slow", "High"], critical: ["down", "Busy"] };

function renderServer(sys) {
  const tiles = [];
  if (sys.cpu) {
    const c = sys.cpu;
    const shown = c.avg5m ?? c.pct;
    const [cls, word] = CPU_BADGE[c.level] ?? CPU_BADGE.ok;
    const steal = c.steal5m >= 5 ? ` · ${Math.round(c.steal5m)}% steal` : "";
    const sub = `<span title="Average over the last 5 minutes. Load average (1, 5, 15 minutes): ${c.load.map((v) => v.toFixed(2)).join(", ")}${c.steal5m >= 5 ? ". Steal is CPU time the host gave to other machines." : ""}">${c.cores} core${c.cores === 1 ? "" : "s"}${c.pct != null ? ` · now ${Math.round(c.pct)}%` : ""}${steal}</span>`;
    tiles.push(tile("CPU", shown == null ? "–" : `${Math.round(shown)}<small>%</small>`, sub,
      meter(shown ?? 0, c.level), "cpu", tileState(cls, word, "Average over the last 5 minutes")));
  }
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
  tiles.push(tile("Last backup", b ? ago(b.at).replace(/ ago$/, "<small>ago</small>") : "–",
    b ? esc(new Date(b.at).toLocaleString()) : "None reported yet. See scripts/backup.sh", "", "archive",
    b ? tileState({ info: "up", warn: "slow", error: "down" }[b.level], { info: "OK", warn: "Not uploaded", error: "Failed" }[b.level]) : ""));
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
  $("sv-cpu-range").addEventListener("click", (e) => {
    const b = e.target.closest("[data-hours]");
    if (!b) return;
    cpuHours = Number(b.dataset.hours);
    document.querySelectorAll("#sv-cpu-range [data-hours]").forEach((x) => x.classList.toggle("active", x === b));
    void loadCpuChart();
  });
  document.addEventListener("themechange", () => { if (!$("tab-server").hidden) void loadCpuChart(); });
}
