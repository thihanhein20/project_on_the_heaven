// Database explorer: tables view, ER diagram and query console for one database.
import { $, api, esc, fmtBytes } from "./common.js";

let db = null; // { id, name, engine, username, ... } of the open database
const schemas = new Map(); // db id -> schema from /api/databases/:id/schema
const selected = new Map(); // db id -> selected table name

// localStorage is a convenience only: never required for anything to work.
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode etc. */ }
  },
};

export function initExplorer() {
  initTables();
  initDiagram();
  initConsole();
}

export function showExplorer(sub, database) {
  const changed = db?.id !== database.id;
  db = database;
  if (changed) resetConsole();
  if (sub === "tables") renderTablesPane();
  else if (sub === "diagram") renderDiagram();
  else if (sub === "query") showConsole();
}

async function loadSchema(force = false) {
  if (!force && schemas.has(db.id)) return schemas.get(db.id);
  const schema = await api(`/api/databases/${db.id}/schema`);
  schemas.set(db.id, schema);
  return schema;
}

// ---------- naming helpers ----------
const PG_RESERVED = new Set(("all analyse analyze and any array as asc both case cast check collate column constraint create " +
  "current_user default desc distinct do else end except false fetch for foreign from grant group having in into is " +
  "leading limit not null offset on only or order placing primary references returning select session_user some " +
  "symmetric table then to trailing true union unique user using variadic when where window with").split(" "));

function pgQuote(name) {
  return /^[a-z_][a-z0-9_]*$/.test(name) && !PG_RESERVED.has(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

function tableRef(t) {
  if (db.engine === "mongo") {
    return /^[A-Za-z_$][\w$]*$/.test(t.name) && !["getCollection", "runCommand", "createCollection"].includes(t.name)
      ? `db.${t.name}` : `db.getCollection(${JSON.stringify(t.name)})`;
  }
  return t.schema && t.schema !== "public" ? `${pgQuote(t.schema)}.${pgQuote(t.table)}` : pgQuote(t.table ?? t.name);
}

const previewQuery = (t, n = 50) => (db.engine === "mongo" ? `${tableRef(t)}.find({}).limit(${n})` : `SELECT * FROM ${tableRef(t)} LIMIT ${n};`);
const fmtCount = (t) => (t.rows == null ? "–" : `${t.rows.toLocaleString()}${t.rowsCapped ? "+" : ""}`);

// ================= results rendering (shared by console and previews) =================
function mongoText(v, ind = "") {
  if (v === null) return "null";
  if (Array.isArray(v)) {
    if (!v.length) return "[]";
    return `[\n${v.map((x) => `${ind}  ${mongoText(x, `${ind}  `)}`).join(",\n")}\n${ind}]`;
  }
  if (typeof v === "object") {
    const keys = Object.keys(v);
    if (keys.length === 1) {
      const k = keys[0];
      if (k === "$oid") return `ObjectId('${v.$oid}')`;
      if (k === "$date") return `ISODate('${typeof v.$date === "string" ? v.$date : new Date(Number(v.$date.$numberLong ?? v.$date)).toISOString()}')`;
      if (k === "$numberLong") return `Long('${v.$numberLong}')`;
      if (k === "$numberDecimal") return `Decimal128('${v.$numberDecimal}')`;
    }
    if (!keys.length) return "{}";
    return `{\n${keys.map((k) => `${ind}  ${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${mongoText(v[k], `${ind}  `)}`).join(",\n")}\n${ind}}`;
  }
  return typeof v === "string" ? JSON.stringify(v) : String(v);
}

function cellHtml(v) {
  if (v === null || v === undefined) return `<span class="null">NULL</span>`;
  if (typeof v === "object") v = JSON.stringify(v);
  const s = String(v);
  return s.length > 160 ? `<span title="${esc(s)}">${esc(s.slice(0, 160))}…</span>` : esc(s);
}

function toCsv(fields, rows) {
  const q = (v) => {
    if (v === null || v === undefined) return "";
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [fields.map(q).join(","), ...rows.map((r) => r.map(q).join(","))].join("\n");
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let csvCache = [];

function resultsHtml(data) {
  csvCache = [];
  return data.results.map((r, i) => {
    const more = r.truncated ? ` <span class="warn-text">· showing the first ${r.rowCount.toLocaleString()} only</span>` : "";
    if (r.fields) {
      csvCache[i] = { fields: r.fields, rows: r.rows };
      const head = r.fields.map((f, j) => `<th>${esc(f)}${r.types?.[j] ? `<small>${esc(r.types[j])}</small>` : ""}</th>`).join("");
      const body = r.rows.map((row) => `<tr>${row.map((c) => `<td>${cellHtml(c)}</td>`).join("")}</tr>`).join("");
      return `<div class="result">
        <div class="result-head"><span><b>${esc(r.command)}</b> · ${r.rowCount.toLocaleString()} row${r.rowCount === 1 ? "" : "s"}${more}</span>
          ${r.rows.length ? `<button class="ghost small-btn" data-csv="${i}">Download CSV</button>` : ""}</div>
        ${r.fields.length ? `<div class="grid-wrap"><table class="data-grid"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>` : ""}
        ${!r.rows.length ? `<p class="muted small empty-result">No rows.</p>` : ""}
      </div>`;
    }
    if (r.documents) {
      return `<div class="result">
        <div class="result-head"><span><b>${esc(r.command)}</b> · ${r.rowCount} document${r.rowCount === 1 ? "" : "s"}${more}</span></div>
        ${r.documents.length ? r.documents.map((d) => `<pre class="doc">${esc(mongoText(d))}</pre>`).join("") : `<p class="muted small empty-result">No documents.</p>`}
      </div>`;
    }
    if ("value" in r) {
      return `<div class="result"><div class="result-head"><span><b>${esc(r.command)}</b></span></div><pre class="doc">${esc(mongoText(r.value))}</pre></div>`;
    }
    const affected = r.rowCount != null ? ` · ${r.rowCount.toLocaleString()} row${r.rowCount === 1 ? "" : "s"} affected` : "";
    return `<div class="result"><div class="result-head"><span><b>${esc(r.command || "OK")}</b>${affected} <span class="ok-text">✓</span></span></div></div>`;
  }).join("");
}

function errorHtml(err, text) {
  let caret = "";
  if (err.position && text) {
    const before = text.slice(0, err.position - 1);
    const lineNo = before.split("\n").length;
    const col = before.length - before.lastIndexOf("\n");
    const line = text.split("\n")[lineNo - 1];
    caret = `<pre class="caret">${esc(line)}\n${" ".repeat(Math.max(0, col - 1))}^ line ${lineNo}, column ${col}</pre>`;
  }
  return `<div class="q-error"><b>Error:</b> ${esc(err.message)}${caret}${err.detail ? `<div class="small">${esc(err.detail)}</div>` : ""}${err.hint ? `<div class="small">Hint: ${esc(err.hint)}</div>` : ""}</div>`;
}

async function runQueryRaw(text) {
  const res = await fetch(`/api/databases/${db.id}/query`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: text }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), data);
  return data;
}

function bindCsv(container, baseName) {
  container.querySelectorAll("[data-csv]").forEach((b) =>
    b.addEventListener("click", () => {
      const c = csvCache[Number(b.dataset.csv)];
      if (c) download(`${baseName}.csv`, toCsv(c.fields, c.rows), "text/csv");
    }),
  );
}

// ================= Tables pane =================
function initTables() {
  $("t-filter").addEventListener("input", () => renderTableList());
  $("t-refresh").addEventListener("click", () => renderTablesPane(true));
  $("t-mode").addEventListener("click", (e) => {
    const b = e.target.closest("[data-mode]");
    if (!b || (b.dataset.mode === "app") === inAppView()) return;
    store.set("explorer.appView", b.dataset.mode === "app");
    showTables(schemas.get(db.id));
  });
  $("t-detail").addEventListener("change", (e) => {
    if (e.target.id === "t-owner") loadAppPreview(findTable(selected.get(selKey())), e.target.value);
  });
  $("t-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-table]");
    if (b) selectTable(b.dataset.table);
    const k = e.target.closest("[data-key]");
    if (k) selectKey(k.dataset.key);
  });
  $("t-detail").addEventListener("click", (e) => {
    const link = e.target.closest("[data-goto]");
    if (link) { e.preventDefault(); selectTable(link.dataset.goto); }
    const q = e.target.closest("[data-query-table]");
    if (q) {
      const t = findTable(q.dataset.queryTable);
      openInConsole(inAppView() ? appQuery(t, $("t-owner")?.value, 100) : previewQuery(t, 100), true);
    }
    const qk = e.target.closest("[data-query-key]");
    if (qk) openInConsole(readCommand(findKey(qk.dataset.queryKey)), true);
  });
}

// ---------- Redis: keys instead of tables ----------
const selectedKey = new Map(); // db id -> key
const findKey = (key) => schemas.get(db.id)?.keys?.find((k) => k.key === key);
const redisQuote = (s) => (/^[\w:.\-/@|]+$/.test(s) ? s : `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
const fmtTtl = (s) => (s == null ? "no expiry" : s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);

/** The command that shows a key's value, by type. */
function readCommand(k) {
  const q = redisQuote(k.key);
  switch (k.type) {
    case "string": return `GET ${q}`;
    case "hash": return `HGETALL ${q}`;
    case "list": return `LRANGE ${q} 0 99`;
    case "set": return `SMEMBERS ${q}`;
    case "zset": return `ZRANGE ${q} 0 99 WITHSCORES`;
    case "stream": return `XRANGE ${q} - + COUNT 50`;
    case "ReJSON-RL": return `JSON.GET ${q}`;
    case "TSDB-TYPE": return `TS.RANGE ${q} - + COUNT 100`;
    default: return `TYPE ${q}`;
  }
}

async function renderKeysPane(force) {
  $("t-list").innerHTML = `<p class="muted small pad">Loading…</p>`;
  try {
    const schema = await loadSchema(force);
    renderKeyList();
    const name = selectedKey.get(db.id);
    selectKey(schema.keys.some((k) => k.key === name) ? name : schema.keys[0]?.key);
  } catch (err) {
    $("t-list").innerHTML = "";
    $("t-detail").innerHTML = errorHtml(err);
  }
}

function renderKeyList() {
  const schema = schemas.get(db.id);
  if (!schema) return;
  const f = $("t-filter").value.trim().toLowerCase();
  const prefix = schema.keyPrefix;
  const list = schema.keys.filter((k) => k.key.toLowerCase().includes(f));
  $("t-list").innerHTML = list.length
    ? list.map((k) => `<button class="t-item${k.key === selectedKey.get(db.id) ? " active" : ""}" data-key="${esc(k.key)}">
        <span class="t-name"><span class="muted">${esc(prefix)}</span>${esc(k.key.slice(prefix.length))}</span>
        <span class="t-count">${esc(k.type)}</span></button>`).join("") +
      (schema.keysTruncated ? `<p class="muted small pad">Showing the first 500 keys.</p>` : "")
    : `<p class="muted small pad">${schema.keys.length ? "No match." : "No keys yet."}</p>`;
  if (!schema.keys.length) {
    $("t-detail").innerHTML = `<div class="empty-state"><h2>No keys yet</h2>
      <p class="muted">Every key in this database must start with <code>${esc(prefix)}</code>. Try this in the <a href="#databases/${db.id}/query">Query</a> tab:</p>
      <pre class="doc">${esc(`SET ${prefix}greeting "hello"\nHSET ${prefix}user:1 name Aye email aye@example.com\nEXPIRE ${prefix}greeting 3600`)}</pre></div>`;
  }
}

async function selectKey(key) {
  if (!key) return;
  selectedKey.set(db.id, key);
  renderKeyList();
  const k = findKey(key);
  if (!k) return;
  $("t-detail").innerHTML = `
    <div class="t-head">
      <div><h2>${esc(k.key)}</h2>
        <span class="muted small"><span class="badge tiny">${esc(k.type)}</span> · ${fmtTtl(k.ttl)}${k.bytes != null ? ` · ${fmtBytes(k.bytes)} in memory` : ""}</span></div>
      <button class="primary small-btn" data-query-key="${esc(k.key)}">Open in Query</button>
    </div>
    <h3>Value</h3>
    <div id="t-preview"><p class="muted small">Loading…</p></div>`;
  try {
    const data = await runQueryRaw(readCommand(k));
    if (selectedKey.get(db.id) !== key) return;
    $("t-preview").innerHTML = resultsHtml(data);
  } catch (err) {
    $("t-preview").innerHTML = errorHtml(err);
  }
}

// ---------- App Data databases: the app's own collections ("App view") or the database's ("Raw view") ----------
/** True while showing an App Data database by the app's own collection names. */
const inAppView = () => !!schemas.get(db?.id)?.app && store.get("explorer.appView", true);
/** The open table is remembered per database, and separately for the App view. */
const selKey = () => (inAppView() ? `${db.id}:app` : db.id);
const tablesOf = (schema) => (schema.app && inAppView() ? schema.app.tables : schema.tables);
const findTable = (name) => {
  const schema = schemas.get(db.id);
  return schema && tablesOf(schema).find((t) => t.name === name);
};

/** All documents the app saved in one of its collections, shaped as the app sent them, newest first. */
function appQuery(t, owner, n = 50) {
  if (db.engine === "postgres") return appSql(t, owner, n);
  const match = `collection: ${JSON.stringify(t.name)}, deleted: false${owner ? `, owner: ${JSON.stringify(owner)}` : ""}`;
  const meta = `{ _id: "$key", _owner: "$owner" }`; // first sets the field order, last wins over the app's own fields
  return `db.documents.aggregate([
  { $match: { ${match} } },
  { $sort: { updatedAt: -1 } },
  { $replaceWith: { $mergeObjects: [${meta}, "$data", ${meta}] } }
]).limit(${n})`;
}

/** The same for a PostgreSQL app: one column per field of the app's JSON (from the sample), up to 40. */
function appSql(t, owner, n) {
  const lit = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const fields = t.columns.filter((c) => c.name !== "_id" && c.name !== "_owner").slice(0, 40);
  const cols = ["key AS _id", "owner AS _owner", ...fields.map((c) => `data -> ${lit(c.name)} AS ${pgQuote(c.name)}`)];
  return `SELECT ${cols.join(",\n       ")}
FROM documents
WHERE collection = ${lit(t.name)} AND NOT deleted${owner ? ` AND owner = ${lit(owner)}` : ""}
ORDER BY updated_at DESC
LIMIT ${n};`;
}

async function renderTablesPane(force = false) {
  $("t-mode").hidden = true;
  if (db.engine === "redis") return renderKeysPane(force);
  $("t-list").innerHTML = `<p class="muted small pad">Loading…</p>`;
  try {
    showTables(await loadSchema(force));
  } catch (err) {
    $("t-list").innerHTML = "";
    $("t-detail").innerHTML = errorHtml(err);
  }
}

function showTables(schema) {
  $("t-mode").hidden = !schema.app;
  $("t-mode").querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("active", (b.dataset.mode === "app") === inAppView()));
  renderTableList();
  const tables = tablesOf(schema);
  const name = selected.get(selKey());
  selectTable(tables.some((t) => t.name === name) ? name : tables[0]?.name);
}

function renderTableList() {
  if (db.engine === "redis") return renderKeyList();
  const schema = schemas.get(db.id);
  if (!schema) return;
  const tables = tablesOf(schema);
  const f = $("t-filter").value.trim().toLowerCase();
  const list = tables.filter((t) => t.name.toLowerCase().includes(f));
  const noun = db.engine === "mongo" ? "collections" : "tables";
  $("t-list").innerHTML = list.length
    ? list.map((t) => `<button class="t-item${t.name === selected.get(selKey()) ? " active" : ""}" data-table="${esc(t.name)}">
        <span class="t-name">${esc(t.name)}${t.kind === "view" ? ` <span class="badge tiny">view</span>` : ""}</span>
        <span class="t-count">${fmtCount(t)}</span></button>`).join("")
    : `<p class="muted small pad">${tables.length ? "No match." : `No ${noun} yet.`}</p>`;
  if (!tables.length && inAppView()) {
    $("t-detail").innerHTML = `<div class="empty-state"><h2>No documents yet</h2>
      <p class="muted">The app <a href="#apps/${esc(schema.app.id)}">${esc(schema.app.name)}</a> hasn't saved anything yet.
      Its collections appear here when it saves its first document through App Data.</p></div>`;
  } else if (!tables.length) {
    $("t-detail").innerHTML = `<div class="empty-state"><h2>No ${noun} yet</h2>
      <p class="muted">Create one in the <a href="#databases/${db.id}/query">Query</a> tab, for example:</p>
      <pre class="doc">${esc(db.engine === "mongo"
        ? 'db.users.insertOne({ name: "Aye", email: "aye@example.com" })'
        : "CREATE TABLE users (\n  id serial PRIMARY KEY,\n  email text UNIQUE NOT NULL,\n  name text\n);")}</pre></div>`;
  }
}

async function selectTable(name) {
  if (!name) return;
  selected.set(selKey(), name);
  renderTableList();
  const schema = schemas.get(db.id);
  const t = findTable(name);
  if (!t) return;
  if (inAppView()) return selectAppTable(t, schema.app);
  const mongo = db.engine === "mongo";
  const outgoing = schema.relations.filter((r) => r.from.table === t.name);
  const incoming = schema.relations.filter((r) => r.to.table === t.name);
  const keyBadges = (c) => [
    c.pk ? `<span class="key pk" title="Primary key">PK</span>` : "",
    c.fk ? `<a href="#" class="key fk" data-goto="${esc(c.fk.table)}" title="References ${esc(c.fk.table)}.${esc(c.fk.column)}">FK → ${esc(c.fk.table)}</a>` : "",
    c.unique && !c.pk ? `<span class="key uq" title="Unique">UQ</span>` : "",
  ].join("");
  const relItem = (r, dir) => {
    const other = dir === "out" ? r.to.table : r.from.table;
    return `<li><code>${esc(r.from.table)}.${esc(r.from.columns.join(", "))}</code> → <code>${esc(r.to.table)}.${esc(r.to.columns.join(", "))}</code>
      <a href="#" data-goto="${esc(other)}">open ${esc(other)}</a>${r.guessed ? ` <span class="muted small">(guessed from the name)</span>` : ""}</li>`;
  };

  $("t-detail").innerHTML = `
    <div class="t-head">
      <div><h2>${esc(t.name)}</h2>
        <span class="muted small">${t.kind === "view" ? "view · " : ""}${fmtCount(t)} ${mongo ? (t.rows === 1 ? "document" : "documents") : t.rows === 1 ? "row" : "rows"}${t.bytes != null ? ` · ${fmtBytes(t.bytes)}` : ""}</span></div>
      <button class="primary small-btn" data-query-table="${esc(t.name)}">Query this ${mongo ? "collection" : "table"}</button>
    </div>
    ${mongo ? `<p class="muted small">MongoDB has no fixed columns: these fields come from a sample of up to 50 documents.</p>` : ""}
    <div class="grid-wrap"><table class="data-grid cols">
      <thead><tr><th>${mongo ? "Field" : "Column"}</th><th>Type</th><th>${mongo ? "Seen in" : "Nullable"}</th>${mongo ? "" : "<th>Default</th>"}<th>Keys</th></tr></thead>
      <tbody>${t.columns.map((c) => `<tr>
        <td><b>${esc(c.name)}</b></td><td><code>${esc(c.type)}</code></td>
        <td>${mongo ? `${c.presence}%` : c.nullable ? "yes" : `<span class="muted">no</span>`}</td>
        ${mongo ? "" : `<td>${c.default ? `<code>${esc(c.default)}</code>` : `<span class="muted">–</span>`}</td>`}
        <td class="keys">${keyBadges(c)}</td></tr>`).join("")}</tbody>
    </table></div>
    ${outgoing.length || incoming.length ? `<h3>Relationships</h3>
      ${outgoing.length ? `<p class="small muted rel-label">This ${mongo ? "collection" : "table"} points to</p><ul class="rels">${outgoing.map((r) => relItem(r, "out")).join("")}</ul>` : ""}
      ${incoming.length ? `<p class="small muted rel-label">Pointed to by</p><ul class="rels">${incoming.map((r) => relItem(r, "in")).join("")}</ul>` : ""}` : ""}
    <h3>Data preview</h3>
    <div id="t-preview"><p class="muted small">Loading…</p></div>`;

  try {
    const data = await runQueryRaw(previewQuery(t));
    if (selected.get(selKey()) !== name) return; // user clicked elsewhere meanwhile
    $("t-preview").innerHTML = resultsHtml(data);
    bindCsv($("t-preview"), t.name);
  } catch (err) {
    $("t-preview").innerHTML = errorHtml(err);
  }
}

function selectAppTable(t, app) {
  const users = app.users.length > 1
    ? `<label class="t-owner">User <select id="t-owner"><option value="">All users</option>${app.users.map((u) =>
        `<option value="${esc(u.id)}">${esc(u.label || "Unnamed")} · ${esc(u.id.slice(0, 8))}</option>`).join("")}</select></label>`
    : "";
  $("t-detail").innerHTML = `
    <div class="t-head">
      <div><h2>${esc(t.name)}</h2>
        <span class="muted small">${fmtCount(t)} ${t.rows === 1 ? "document" : "documents"} · ${t.users.toLocaleString()} ${t.users === 1 ? "user" : "users"} · ${fmtBytes(t.bytes)}</span></div>
      <button class="primary small-btn" data-query-table="${esc(t.name)}">Query this collection</button>
    </div>
    <p class="muted small">Saved by the app <a href="#apps/${esc(app.id)}">${esc(app.name)}</a> through App Data. <code>_id</code> is the
      document's id and <code>_owner</code> the user who saved it; the other fields are the app's own, from a sample of up to 50 documents.
      <b>Raw view</b> shows how they are stored.</p>
    <div class="grid-wrap"><table class="data-grid cols">
      <thead><tr><th>Field</th><th>Type</th><th>Seen in</th><th>Keys</th></tr></thead>
      <tbody>${t.columns.map((c) => `<tr>
        <td><b>${esc(c.name)}</b></td><td><code>${esc(c.type)}</code></td><td>${c.presence}%</td>
        <td class="keys">${c.pk ? `<span class="key pk" title="The document's id, unique for each user">ID</span>` : ""}</td></tr>`).join("")}</tbody>
    </table></div>
    <div class="t-preview-head"><h3>Data preview</h3>${users}</div>
    <div id="t-preview"><p class="muted small">Loading…</p></div>`;
  return loadAppPreview(t, "");
}

async function loadAppPreview(t, owner) {
  if (!t) return;
  const name = t.name;
  $("t-preview").innerHTML = `<p class="muted small">Loading…</p>`;
  try {
    const data = await runQueryRaw(appQuery(t, owner));
    if (selected.get(selKey()) !== name || ($("t-owner")?.value ?? "") !== (owner ?? "")) return; // changed meanwhile
    $("t-preview").innerHTML = resultsHtml(data);
  } catch (err) {
    $("t-preview").innerHTML = errorHtml(err);
  }
}

// ================= ER diagram =================
const BOX = { header: 34, row: 22, pad: 8, maxRows: 16, gapX: 90, gapY: 36 };
let er = null; // { positions, zoom, schema, sizes }

function initDiagram() {
  $("er-zoom-in").addEventListener("click", () => setZoom(er?.zoom * 1.2));
  $("er-zoom-out").addEventListener("click", () => setZoom(er?.zoom / 1.2));
  $("er-fit").addEventListener("click", () => fitZoom());
  $("er-reset").addEventListener("click", () => {
    if (!er) return;
    store.set(`heaven.er.${db.id}`, null);
    er.positions = autoLayout(er.schema, er.sizes, $("er").clientWidth);
    drawDiagram();
    fitZoom();
  });
  $("er-download").addEventListener("click", downloadSvg);

  // Pan by dragging the background.
  const canvas = $("er");
  let pan = null;
  canvas.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".er-table") || e.button !== 0) return;
    pan = { x: e.clientX, y: e.clientY, left: canvas.scrollLeft, top: canvas.scrollTop };
    canvas.classList.add("panning");
  });
  window.addEventListener("pointermove", (e) => {
    if (!pan) return;
    canvas.scrollLeft = pan.left - (e.clientX - pan.x);
    canvas.scrollTop = pan.top - (e.clientY - pan.y);
  });
  window.addEventListener("pointerup", () => { pan = null; canvas.classList.remove("panning"); });
}

function boxSize(t) {
  const shown = t.columns.slice(0, BOX.maxRows);
  const longest = Math.max(t.name.length * 8.4 + 70, ...shown.map((c) => (c.name.length + c.type.length) * 6.8 + 64));
  const rows = shown.length + (t.columns.length > BOX.maxRows ? 1 : 0);
  return { w: Math.round(Math.min(360, Math.max(180, longest))), h: BOX.header + Math.max(rows, 1) * BOX.row + BOX.pad };
}

/**
 * Referenced ("parent") tables on the left, tables that point at them to the right. Tables with no links
 * at all go in a grid below, as wide as the view (`viewWidth`), so a database of unrelated MongoDB
 * collections doesn't become one tall column that "Fit" shrinks until it can't be read.
 */
function autoLayout(schema, sizes, viewWidth = 0) {
  const out = new Map(schema.tables.map((t) => [t.name, new Set()]));
  const linked = new Set();
  for (const r of schema.relations) {
    if (r.from.table === r.to.table) continue;
    out.get(r.from.table)?.add(r.to.table);
    linked.add(r.from.table).add(r.to.table);
  }
  const depth = new Map();
  const visit = (name, stack = new Set()) => {
    if (depth.has(name)) return depth.get(name);
    if (stack.has(name)) return 0; // cycle
    stack.add(name);
    let d = 0;
    for (const target of out.get(name) ?? []) d = Math.max(d, visit(target, stack) + 1);
    stack.delete(name);
    depth.set(name, d);
    return d;
  };
  schema.tables.forEach((t) => visit(t.name));

  // Pull each referenced table right next to the closest table that points at it,
  // so lines don't run behind unrelated boxes (e.g. tags beside post_tags, not two columns away).
  const layer = new Map(depth);
  const referencers = (name) => schema.relations.filter((r) => r.to.table === name && r.from.table !== name).map((r) => r.from.table);
  for (const name of [...depth.keys()].sort((a, b) => depth.get(b) - depth.get(a))) {
    const refs = referencers(name);
    if (refs.length) layer.set(name, Math.max(depth.get(name), Math.min(...refs.map((r) => layer.get(r))) - 1));
  }

  const layers = [];
  for (const t of schema.tables) {
    if (!linked.has(t.name)) continue;
    (layers[layer.get(t.name)] ??= []).push(t.name);
  }

  const positions = {};
  const neighbours = (name) => [...(out.get(name) ?? [])].concat(schema.relations.filter((r) => r.to.table === name).map((r) => r.from.table));
  let x = 40;
  layers.filter(Boolean).forEach((layer, li) => {
    if (li > 0) {
      // Order by the average height of already-placed neighbours, to reduce crossing lines.
      const score = (n) => {
        const ys = neighbours(n).map((m) => positions[m]).filter(Boolean).map((p) => p.y);
        return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : Infinity;
      };
      layer.sort((a, b) => score(a) - score(b) || a.localeCompare(b));
    } else layer.sort();
    let y = 40;
    const width = Math.max(...layer.map((n) => sizes[n].w));
    for (const n of layer) {
      positions[n] = { x, y };
      y += sizes[n].h + BOX.gapY;
    }
    x += width + BOX.gapX;
  });

  const loners = schema.tables.filter((t) => !linked.has(t.name)).map((t) => t.name).sort();
  if (loners.length) {
    const gap = 40; // no lines run between these, so they can sit closer together
    const placed = Object.keys(positions);
    const top = placed.length ? Math.max(...placed.map((n) => positions[n].y + sizes[n].h)) + BOX.gapY * 2 : 40;
    const colW = Math.max(...loners.map((n) => sizes[n].w));
    const width = Math.max(viewWidth || 1200, x - BOX.gapX + 40);
    const cols = Math.max(1, Math.min(loners.length, Math.floor((width - 80 + gap) / (colW + gap))));
    // Each box goes into the shortest column, which keeps the grid compact when boxes differ in height.
    const heights = Array(cols).fill(top);
    for (const n of loners) {
      const c = heights.indexOf(Math.min(...heights));
      positions[n] = { x: 40 + c * (colW + gap), y: heights[c] };
      heights[c] += sizes[n].h + BOX.gapY;
    }
  }
  return positions;
}

async function renderDiagram() {
  const canvas = $("er");
  canvas.innerHTML = `<p class="muted pad">Loading…</p>`;
  $("er-note").textContent = db.engine === "mongo"
    ? "MongoDB has no foreign keys: dashed links are guessed from names like userId → users. Drag boxes to arrange."
    : "Lines are foreign keys: crow's foot = many, bar = one. Drag boxes to arrange; drag the background to move around.";
  let schema;
  try {
    schema = await loadSchema(true);
  } catch (err) {
    canvas.innerHTML = errorHtml(err);
    return;
  }
  if (!schema.tables.length) {
    canvas.innerHTML = `<p class="muted pad">No ${db.engine === "mongo" ? "collections" : "tables"} yet. Create some in the Query tab and they will appear here.</p>`;
    er = null;
    return;
  }
  const sizes = Object.fromEntries(schema.tables.map((t) => [t.name, boxSize(t)]));
  const saved = store.get(`heaven.er.${db.id}`, null) ?? {};
  const auto = autoLayout(schema, sizes, canvas.clientWidth);
  const positions = {};
  for (const t of schema.tables) positions[t.name] = saved[t.name] ?? auto[t.name];
  er = { schema, sizes, positions, zoom: er?.zoom ?? 1 };
  drawDiagram();
  if (!Object.keys(saved).length) fitZoom();
}

function bounds() {
  let w = 0, h = 0;
  for (const [n, p] of Object.entries(er.positions)) {
    w = Math.max(w, p.x + er.sizes[n].w);
    h = Math.max(h, p.y + er.sizes[n].h);
  }
  return { w: w + 40, h: h + 40 };
}

function rowY(name, column) {
  const t = er.schema.tables.find((x) => x.name === name);
  const idx = Math.max(0, Math.min(t.columns.findIndex((c) => c.name === column), BOX.maxRows - 1));
  return er.positions[name].y + BOX.header + idx * BOX.row + BOX.row / 2;
}

function edgePath(r) {
  const a = er.positions[r.from.table], b = er.positions[r.to.table];
  const sa = er.sizes[r.from.table], sb = er.sizes[r.to.table];
  const y1 = rowY(r.from.table, r.from.columns[0]);
  const y2 = rowY(r.to.table, r.to.columns[0]);
  if (r.from.table === r.to.table) {
    const x = a.x + sa.w;
    return `M${x},${y1} C${x + 60},${y1} ${x + 60},${y2} ${x},${y2}`;
  }
  const aCenter = a.x + sa.w / 2, bCenter = b.x + sb.w / 2;
  let x1, x2, d1, d2;
  if (b.x > a.x + sa.w + 10) { x1 = a.x + sa.w; x2 = b.x; d1 = 1; d2 = -1; }
  else if (a.x > b.x + sb.w + 10) { x1 = a.x; x2 = b.x + sb.w; d1 = -1; d2 = 1; }
  else { x1 = a.x + sa.w; x2 = b.x + sb.w; d1 = 1; d2 = 1; } // stacked in one column: loop on the right
  const bend = Math.max(50, Math.abs(x2 - x1) / 2, aCenter === bCenter ? 60 : 0);
  return `M${x1},${y1} C${x1 + d1 * bend},${y1} ${x2 + d2 * bend},${y2} ${x2},${y2}`;
}

function edgesSvg() {
  return er.schema.relations
    .filter((r) => er.positions[r.from.table] && er.positions[r.to.table])
    .map((r) => `<path class="er-halo" d="${edgePath(r)}"/><path class="er-edge${r.guessed ? " guessed" : ""}" data-from="${esc(r.from.table)}" data-to="${esc(r.to.table)}"
      d="${edgePath(r)}" marker-start="url(#er-many)" marker-end="url(#er-one)"><title>${esc(r.from.table)}.${esc(r.from.columns.join(", "))} → ${esc(r.to.table)}.${esc(r.to.columns.join(", "))}</title></path>`)
    .join("");
}

function tableSvg(t) {
  const p = er.positions[t.name], s = er.sizes[t.name];
  const shown = t.columns.slice(0, BOX.maxRows);
  const rows = shown.map((c, i) => {
    const y = BOX.header + i * BOX.row;
    const icon = c.pk ? `<text class="er-pk" x="10" y="${y + 15}">PK</text>` : c.fk ? `<text class="er-fk" x="10" y="${y + 15}">FK</text>` : "";
    return `<g class="er-row">${i % 2 ? `<rect class="er-stripe" x="1" y="${y}" width="${s.w - 2}" height="${BOX.row}"/>` : ""}
      ${icon}<text class="er-col${c.pk ? " pk" : ""}" x="34" y="${y + 15}">${esc(c.name)}</text>
      <text class="er-type" x="${s.w - 10}" y="${y + 15}" text-anchor="end">${esc(c.type.length > 22 ? `${c.type.slice(0, 21)}…` : c.type)}</text></g>`;
  }).join("");
  const extra = t.columns.length > BOX.maxRows
    ? `<text class="er-type" x="34" y="${BOX.header + shown.length * BOX.row + 15}">+ ${t.columns.length - BOX.maxRows} more…</text>` : "";
  return `<g class="er-table" data-name="${esc(t.name)}" transform="translate(${p.x},${p.y})">
    <rect class="er-box" width="${s.w}" height="${s.h}" rx="8"/>
    <path class="er-head" d="M0,8 a8,8 0 0 1 8,-8 h${s.w - 16} a8,8 0 0 1 8,8 v${BOX.header - 8} h-${s.w} z"/>
    <text class="er-title" x="12" y="22">${esc(t.name)}</text>
    <text class="er-count" x="${s.w - 10}" y="22" text-anchor="end">${fmtCount(t)}</text>
    ${rows}${extra}</g>`;
}

function drawDiagram() {
  const { w, h } = bounds();
  $("er").innerHTML = `<svg id="er-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w * er.zoom}" height="${h * er.zoom}">
    <defs>
      <marker id="er-one" viewBox="0 0 12 12" refX="11" refY="6" markerWidth="12" markerHeight="12" orient="auto" markerUnits="userSpaceOnUse">
        <path class="er-marker" d="M5,1 L5,11 M8,1 L8,11"/></marker>
      <marker id="er-many" viewBox="0 0 12 12" refX="11" refY="6" markerWidth="14" markerHeight="14" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
        <path class="er-marker" d="M1,6 L11,1 M1,6 L11,6 M1,6 L11,11 M1,1 L1,11"/></marker>
    </defs>
    <g id="er-tables">${er.schema.tables.map(tableSvg).join("")}</g>
    <g id="er-edges">${edgesSvg()}</g>
  </svg>`;
  bindDiagram();
}

function bindDiagram() {
  const svg = $("er-svg");
  svg.querySelectorAll(".er-table").forEach((g) => {
    const name = g.dataset.name;
    const highlight = (on) => svg.querySelectorAll(".er-edge").forEach((e) => {
      if (e.dataset.from === name || e.dataset.to === name) e.classList.toggle("hot", on);
    });
    g.addEventListener("pointerenter", () => highlight(true));
    g.addEventListener("pointerleave", () => highlight(false));
    g.addEventListener("dblclick", () => { location.hash = `databases/${db.id}/tables`; selected.set(db.id, name); });
    g.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      startDrag(g, name, e, highlight);
    });
  });
}

/** Pointer position in diagram coordinates (handles zoom and scrolling). */
function toDiagram(svg, clientX, clientY) {
  return new DOMPoint(clientX, clientY).matrixTransform(svg.getScreenCTM().inverse());
}

/** Keep the SVG big enough for every box while dragging, so nothing gets clipped. */
function growCanvas() {
  const { w, h } = bounds();
  const svg = $("er-svg");
  const [, , vw, vh] = svg.getAttribute("viewBox").split(" ").map(Number);
  if (w <= vw && h <= vh) return;
  const nw = Math.max(w, vw), nh = Math.max(h, vh);
  svg.setAttribute("viewBox", `0 0 ${nw} ${nh}`);
  svg.setAttribute("width", nw * er.zoom);
  svg.setAttribute("height", nh * er.zoom);
}

function startDrag(g, name, e, highlight) {
  const svg = $("er-svg");
  const canvas = $("er");
  const p0 = toDiagram(svg, e.clientX, e.clientY);
  // Where inside the box it was grabbed, so the box stays under the cursor.
  const grab = { x: p0.x - er.positions[name].x, y: p0.y - er.positions[name].y };
  let moved = false;
  let last = { x: e.clientX, y: e.clientY };
  g.setPointerCapture(e.pointerId);
  g.classList.add("dragging");

  const place = () => {
    const p = toDiagram(svg, last.x, last.y);
    const next = { x: Math.max(0, Math.round(p.x - grab.x)), y: Math.max(0, Math.round(p.y - grab.y)) };
    if (next.x === er.positions[name].x && next.y === er.positions[name].y) return;
    moved = true;
    er.positions[name] = next;
    g.setAttribute("transform", `translate(${next.x},${next.y})`);
    growCanvas();
    $("er-edges").innerHTML = edgesSvg();
    highlight(true);
  };

  // Scroll the canvas when the pointer is held near its edge.
  let scrollTimer = null;
  const autoScroll = () => {
    const r = canvas.getBoundingClientRect();
    const edge = 36, speed = 14;
    const dx = last.x < r.left + edge ? -speed : last.x > r.right - edge ? speed : 0;
    const dy = last.y < r.top + edge ? -speed : last.y > r.bottom - edge ? speed : 0;
    if (dx || dy) {
      canvas.scrollLeft += dx;
      canvas.scrollTop += dy;
      place();
    }
  };

  const move = (ev) => {
    last = { x: ev.clientX, y: ev.clientY };
    place();
    scrollTimer ??= setInterval(autoScroll, 30);
  };
  const end = () => {
    clearInterval(scrollTimer);
    g.removeEventListener("pointermove", move);
    g.removeEventListener("pointerup", end);
    g.removeEventListener("pointercancel", end);
    g.classList.remove("dragging");
    if (moved) store.set(`heaven.er.${db.id}`, er.positions);
  };
  g.addEventListener("pointermove", move);
  g.addEventListener("pointerup", end);
  g.addEventListener("pointercancel", end);
}

function setZoom(z) {
  if (!er || !Number.isFinite(z)) return;
  er.zoom = Math.min(2.5, Math.max(0.2, z));
  const { w, h } = bounds();
  const svg = $("er-svg");
  svg?.setAttribute("width", w * er.zoom);
  svg?.setAttribute("height", h * er.zoom);
}

function fitZoom() {
  if (!er) return;
  const { w, h } = bounds();
  const c = $("er");
  setZoom(Math.min(1.2, (c.clientWidth - 8) / w, Math.max(320, c.clientHeight - 8) / h));
}

function downloadSvg() {
  const svg = $("er-svg");
  if (!svg) return;
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  const clone = svg.cloneNode(true);
  const { w, h } = bounds();
  clone.setAttribute("width", w);
  clone.setAttribute("height", h);
  const style = document.createElementNS("http://www.w3.org/2000/svg", "style");
  style.textContent = `
    svg { background: ${v("--bg")}; font-family: system-ui, sans-serif; }
    .er-box { fill: ${v("--surface")}; stroke: ${v("--border")}; }
    .er-head { fill: ${v("--accent")}; }
    .er-title { fill: ${v("--accent-text")}; font-weight: 700; font-size: 13px; }
    .er-count { fill: ${v("--accent-text")}; font-size: 11px; opacity: .85; }
    .er-stripe { fill: ${v("--bg")}; }
    .er-col { fill: ${v("--text")}; font-size: 12px; } .er-col.pk { font-weight: 700; }
    .er-type { fill: ${v("--muted")}; font-size: 11px; font-family: ui-monospace, monospace; }
    .er-pk { fill: ${v("--warn")}; font-size: 9px; font-weight: 700; } .er-fk { fill: ${v("--accent")}; font-size: 9px; font-weight: 700; }
    .er-edge { fill: none; stroke: ${v("--muted")}; stroke-width: 1.5; } .er-edge.guessed { stroke-dasharray: 5 4; }
    .er-halo { fill: none; stroke: ${v("--surface")}; stroke-width: 5; opacity: .85; }
    .er-marker { fill: none; stroke: ${v("--muted")}; stroke-width: 1.5; }`;
  clone.prepend(style);
  download(`${db.name}-diagram.svg`, new XMLSerializer().serializeToString(clone), "image/svg+xml");
}

// ================= Query console =================
const historyKey = () => `heaven.history.${db.id}`;
const draftKey = () => `heaven.draft.${db.id}`;

function initConsole() {
  const input = $("q-input");
  input.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); runConsole(); }
    if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      input.setRangeText("  ", input.selectionStart, input.selectionEnd, "end");
    }
  });
  input.addEventListener("input", () => db && store.set(draftKey(), input.value));
  $("q-run").addEventListener("click", runConsole);
  $("q-history").addEventListener("change", (e) => {
    if (!e.target.value) return;
    input.value = e.target.value;
    e.target.value = "";
    input.focus();
  });
  $("q-examples").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-example]");
    if (chip) openInConsole(chip.dataset.example, false);
  });
}

function resetConsole() {
  $("q-results").innerHTML = "";
  $("q-status").textContent = "";
}

function renderHistory() {
  const items = store.get(historyKey(), []);
  $("q-history").innerHTML = `<option value="">History (${items.length})…</option>` +
    items.map((q) => `<option value="${esc(q)}">${esc(q.replace(/\s+/g, " ").slice(0, 80))}</option>`).join("");
}

async function showConsole() {
  if (db.engine === "redis") return showRedisConsole();
  const mongo = db.engine === "mongo";
  const input = $("q-input");
  input.placeholder = mongo
    ? "db.users.find({ age: { $gt: 18 } }).sort({ name: 1 }).limit(20)"
    : "SELECT * FROM users ORDER BY id LIMIT 100;";
  if (!input.value) input.value = store.get(draftKey(), "");
  $("q-hint").innerHTML = mongo
    ? `Runs as <code>${esc(db.username)}</code> on <b>${esc(db.name)}</b> · mongosh-style commands (find, aggregate, insertOne, updateMany…)`
    : `Runs as <code>${esc(db.username)}</code> on <b>${esc(db.name)}</b> · each run is its own session · up to 1,000 rows shown`;
  renderHistory();
  input.focus();

  // Example chips: a few general ones plus one per table.
  const general = mongo
    ? [["Show collections", "show collections"]]
    : [["List tables", "SELECT table_schema, table_name\nFROM information_schema.tables\nWHERE table_schema NOT IN ('pg_catalog', 'information_schema')\nORDER BY 1, 2;"],
       ["Database size", "SELECT pg_size_pretty(pg_database_size(current_database()));"]];
  let tables = [];
  try { tables = (await loadSchema()).tables.slice(0, 8); } catch { /* chips are optional */ }
  $("q-examples").innerHTML = general.concat(tables.map((t) => [t.name, previewQuery(t, 100)]))
    .map(([label, q]) => `<button class="chip" data-example="${esc(q)}">${esc(label)}</button>`).join("");
}

async function showRedisConsole() {
  const input = $("q-input");
  const prefix = `${db.name}:`;
  input.placeholder = `SET ${prefix}greeting "hello"\nGET ${prefix}greeting`;
  if (!input.value) input.value = store.get(draftKey(), "");
  $("q-hint").innerHTML = `Runs as <code>${esc(db.username)}</code> · one command per line · every key must start with <code>${esc(prefix)}</code>`;
  renderHistory();
  input.focus();
  const examples = [
    ["Set + get", `SET ${prefix}greeting "hello"\nGET ${prefix}greeting`],
    ["Hash", `HSET ${prefix}user:1 name Aye email aye@example.com\nHGETALL ${prefix}user:1`],
    ["Counter", `INCR ${prefix}page:views`],
    ["Queue", `LPUSH ${prefix}jobs "send-email"\nLRANGE ${prefix}jobs 0 -1`],
    ["Expiring key", `SET ${prefix}session:abc token123 EX 3600\nTTL ${prefix}session:abc`],
  ];
  $("q-examples").innerHTML = examples.map(([label, q]) => `<button class="chip" data-example="${esc(q)}">${esc(label)}</button>`).join("");
}

function openInConsole(text, run) {
  location.hash = `databases/${db.id}/query`;
  $("q-input").value = text;
  store.set(draftKey(), text);
  if (run) setTimeout(runConsole, 0);
}

async function runConsole() {
  const input = $("q-input");
  const selection = input.value.slice(input.selectionStart, input.selectionEnd);
  const text = (selection.trim() ? selection : input.value).trim();
  if (!text) return;
  $("q-run").disabled = true;
  $("q-status").textContent = "Running…";
  const history = store.get(historyKey(), []).filter((q) => q !== text);
  store.set(historyKey(), [text, ...history].slice(0, 30));
  renderHistory();
  try {
    const data = await runQueryRaw(text);
    $("q-results").innerHTML = resultsHtml(data);
    bindCsv($("q-results"), `${db.name}-result`);
    const total = data.results.reduce((n, r) => n + (r.rows?.length ?? r.documents?.length ?? 0), 0);
    $("q-status").textContent = `${data.results.length > 1 ? `${data.results.length} statements · ` : ""}${total ? `${total.toLocaleString()} ${db.engine === "mongo" ? "document" : "row"}${total === 1 ? "" : "s"} · ` : ""}${data.durationMs} ms`;
    // Anything that is not a plain read may have changed the structure: re-read it next time.
    if (data.results.some((r) => !/^(SELECT|find|findOne|aggregate|countDocuments|distinct|show collections|getIndexes|estimatedDocumentCount)$/i.test(r.command))) {
      schemas.delete(db.id);
    }
  } catch (err) {
    // Lines before the failing one may already have run: show what they returned, then the error.
    $("q-results").innerHTML = (err.results?.length ? resultsHtml({ results: err.results }) : "") + errorHtml(err, text);
    $("q-status").textContent = err.results?.length ? `Stopped at line ${err.results.length + 1}` : "Failed";
  } finally {
    $("q-run").disabled = false;
  }
}
