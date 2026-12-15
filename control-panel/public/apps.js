// Apps tab: the App Data API's apps, their users and limits.
import { $, api, applyPerms, can, copyWithFeedback, esc, fmtBytes, statTile, toast } from "./common.js";

/** The number next to Apps in the sidebar. */
export function setAppsCount(n) {
  $("apps-count").textContent = n ? String(n) : "";
}

let current = null; // GET /api/apps/:id of the open app

const MB = 1024 * 1024;

function ago(date) {
  if (!date) return "never";
  const s = (Date.now() - new Date(date).getTime()) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

/** Where the app's data is kept: apps made before PostgreSQL was offered are MongoDB. */
const ENGINE_LABEL = { mongo: "MongoDB", postgres: "PostgreSQL" };
const engineBadge = (engine) => `<span class="badge engine" data-engine="${esc(engine)}" title="Its data is in a ${ENGINE_LABEL[engine] ?? engine} database">${ENGINE_LABEL[engine] ?? esc(engine)}</span>`;

export async function showApps(parts) {
  if (!parts[0]) {
    current = null;
    $("apps-home").hidden = false;
    $("app-page").hidden = true;
    return loadApps();
  }
  $("apps-home").hidden = true;
  $("app-page").hidden = false;
  if (current?.id !== parts[0]) {
    current = null;
    $("ap-name").textContent = "";
    $("ap-confirm").value = "";
    $("ap-error").textContent = "";
    $("ap-settings-error").textContent = "";
  }
  await loadApp(parts[0], true);
}

/** Called by the dashboard's 15-second refresh while the Apps tab is open. */
export function refreshApps() {
  if (!$("app-page").hidden && current) return loadApp(current.id, false);
  if (!$("apps-home").hidden) return loadApps();
}

// ---------- list ----------
async function loadApps() {
  let apps;
  try {
    apps = await api("/api/apps");
    $("apps-error").textContent = "";
  } catch (err) {
    $("apps-error").textContent = err.message;
    return;
  }
  setAppsCount(apps.length);
  $("apps-empty").hidden = apps.length > 0;
  $("app-list").hidden = apps.length === 0;
  $("app-list").innerHTML = apps.map((a) => `
    <a class="card${a.paused ? " is-paused" : ""}" href="#apps/${a.id}">
      <div class="card-top">
        <span class="engine-mark app"><svg class="ic"><use href="#i-apps"/></svg></span>
        <span class="card-title"><span class="card-name">${esc(a.name)}</span><span class="card-sub">${engineBadge(a.engine)} Created ${new Date(a.createdAt).toLocaleDateString()}</span></span>
        ${a.paused ? `<span class="status paused">paused</span>` : `<span class="badge${a.registrationOpen ? "" : " closed"}">${a.registrationOpen ? "Open" : "Closed"}</span>`}
      </div>
      <div class="card-metric"><span class="card-latency">${a.stats.users.toLocaleString()}</span><span class="muted small">${a.stats.users === 1 ? "user" : "users"}</span></div>
      <div class="card-meta"><span><b>${a.stats.activeDay.toLocaleString()}</b> active today</span><span><b>${plural(a.stats.documents, "document")}</b></span><span><b>${fmtBytes(a.stats.bytes)}</b> stored</span></div>
    </a>`).join("");
}

$("app-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("app-create-error").textContent = "";
  try {
    const engine = document.querySelector('input[name="app-engine"]:checked').value;
    const a = await api("/api/apps", { method: "POST", body: { name: $("app-name").value.trim(), engine } });
    $("app-name").value = "";
    $("create-app-dialog").close();
    toast(`Created app ${a.name} (${ENGINE_LABEL[a.engine]})`);
    location.hash = `apps/${a.id}`;
  } catch (err) {
    $("app-create-error").textContent = err.message;
  }
});

// ---------- one app ----------
async function loadApp(id, withForm) {
  let app, users;
  try {
    [app, users] = await Promise.all([api(`/api/apps/${id}`), api(`/api/apps/${id}/users?limit=200`)]);
  } catch (err) {
    $("ap-error").textContent = err.message;
    return;
  }
  if ($("app-page").hidden || location.hash.split("/")[1] !== id) return; // navigated away meanwhile
  current = app;
  $("ap-name").textContent = app.name;
  $("ap-engine").dataset.engine = app.engine;
  $("ap-engine").textContent = ENGINE_LABEL[app.engine] ?? app.engine;
  $("ap-engine").title = `Its data is in the ${ENGINE_LABEL[app.engine] ?? app.engine} database app_${app.name}`;
  $("ap-open").textContent = app.registrationOpen ? "Open to new users" : "Closed to new users";
  $("ap-open").className = `badge${app.registrationOpen ? "" : " closed"}`;
  $("ap-paused").hidden = !app.paused;
  $("ap-paused").textContent = app.paused ? `paused ${ago(app.pausedAt)}` : "";
  renderPause(app);
  $("ap-id").textContent = app.name;
  $("ap-url").textContent = app.apiUrl;
  const browse = $("ap-browse");
  browse.href = `#databases/${app.databaseId}/tables`;
  browse.hidden = !can("databases.query");
  // Opens the viewer, which links with the app user's phone and decrypts in the browser.
  $("ap-unlock").href = `/viewer/?app=${app.id}`;

  const s = app.stats;
  const tiles = [
    ["users", "Users", s.users.toLocaleString(), `of ${app.limits.maxUsers.toLocaleString()} allowed`],
    ["history", "Active today", s.activeDay.toLocaleString(), "Used the API in the last 24 hours"],
    ["db", "Documents", s.documents.toLocaleString(), "Not counting deleted ones"],
    ["archive", "Stored", fmtBytes(s.bytes), `Up to ${fmtBytes(app.limits.maxBytesPerUser)} per user`],
  ];
  $("ap-stats").innerHTML = tiles.map(([icon, label, value, sub]) => statTile({ icon, label, value, sub })).join("");

  // Don't overwrite what someone is typing on the 15-second refresh.
  if (withForm) {
    $("ap-registration").checked = app.registrationOpen;
    $("ap-max-users").value = app.limits.maxUsers;
    $("ap-max-mb").value = +(app.limits.maxBytesPerUser / MB).toFixed(2);
    $("ap-max-doc").value = Math.round(app.limits.maxDocBytes / 1024);
    $("ap-rpm").value = app.limits.requestsPerMinute;
  }
  renderUsers(users);
}

/** A paused app keeps its data; its API answers 503 "This app is paused" until it is resumed. */
function renderPause(app) {
  $("ap-pause-panel").classList.toggle("is-paused", app.paused);
  $("ap-pause-error").textContent = "";
  const btn = $("ap-pause");
  if (app.paused) {
    $("ap-pause-title").textContent = "App paused";
    $("ap-pause-text").textContent = `Paused ${ago(app.pausedAt)}. Every request from the app gets "This app is paused" (503), and nothing is deleted. Resume to let it work again: users keep their keys and data.`;
    btn.innerHTML = `<svg class="ic fill"><use href="#i-play"/></svg>Resume`;
    btn.className = "small-btn primary";
    btn.dataset.act = "resume";
  } else {
    $("ap-pause-title").textContent = "Pause app";
    $("ap-pause-text").textContent = `Stops the app's API without deleting anything: requests get "This app is paused" (503) until you resume. Users, keys and data are kept.`;
    btn.innerHTML = `<svg class="ic"><use href="#i-pause"/></svg>Pause`;
    btn.className = "small-btn";
    btn.dataset.act = "pause";
  }
}

$("ap-pause").addEventListener("click", async () => {
  if (!current) return;
  const btn = $("ap-pause");
  const act = btn.dataset.act;
  btn.disabled = true;
  $("ap-pause-error").textContent = "";
  try {
    await api(`/api/apps/${current.id}/${act}`, { method: "POST" });
    toast(act === "pause" ? `Paused ${current.name}` : `Resumed ${current.name}`);
    await loadApp(current.id, false);
  } catch (err) {
    $("ap-pause-error").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

function renderUsers({ users, total }) {
  $("ap-users-note").textContent = total > users.length ? `Showing the ${users.length} most recently active of ${total.toLocaleString()}` : "";
  if (!users.length) {
    $("ap-users").innerHTML = `<p class="muted pad">No users yet. Each install of your app becomes a user when it calls <code>register</code>.</p>`;
    return;
  }
  $("ap-users").innerHTML = users.map((u) => `
    <div class="au-row" data-user="${u.id}">
      <span class="au-who"><b>${esc(u.label || "Unnamed")}</b><small title="${u.id}">${u.id.slice(0, 8)} · joined ${new Date(u.createdAt).toLocaleDateString()}</small></span>
      <span class="au-num"><b>${u.documents.toLocaleString()}</b> docs</span>
      <span class="au-num"><b>${fmtBytes(u.bytes)}</b></span>
      <span class="au-seen">${u.blocked ? `<span class="status down">Blocked</span>` : `<span class="muted small">Seen ${ago(u.lastSeenAt)}</span>`}</span>
      <span class="actions" data-perm="apps.manage">
        <button data-act="${u.blocked ? "unblock" : "block"}">${u.blocked ? "Unblock" : "Block"}</button>
        <button data-act="delete" class="danger-text">Delete</button>
      </span>
    </div>`).join("");
  applyPerms($("ap-users"));
}

$("ap-users").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn || !current) return;
  const row = btn.closest("[data-user]");
  const name = row.querySelector(".au-who b").textContent;
  const act = btn.dataset.act;
  try {
    if (act === "delete") {
      if (!confirm(`Delete ${name} and everything they stored in ${current.name}? Their app will have to register again.`)) return;
      await api(`/api/apps/${current.id}/users/${row.dataset.user}`, { method: "DELETE" });
      toast(`Deleted ${name}`);
    } else {
      await api(`/api/apps/${current.id}/users/${row.dataset.user}`, { method: "PATCH", body: { blocked: act === "block" } });
      toast(act === "block" ? `Blocked ${name}` : `Unblocked ${name}`);
    }
    await loadApp(current.id, false);
  } catch (err) {
    toast(err.message, "error");
  }
});

$("ap-settings").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!current) return;
  $("ap-settings-error").textContent = "";
  try {
    await api(`/api/apps/${current.id}`, {
      method: "PATCH",
      body: {
        registrationOpen: $("ap-registration").checked,
        limits: {
          maxUsers: Number($("ap-max-users").value),
          maxBytesPerUser: Math.round(Number($("ap-max-mb").value) * MB),
          maxDocBytes: Math.round(Number($("ap-max-doc").value) * 1024),
          requestsPerMinute: Number($("ap-rpm").value),
        },
      },
    });
    toast("Saved");
    await loadApp(current.id, true);
  } catch (err) {
    $("ap-settings-error").textContent = err.message;
  }
});

$("ap-delete-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!current) return;
  $("ap-error").textContent = "";
  try {
    await api(`/api/apps/${current.id}`, { method: "DELETE", body: { confirm: $("ap-confirm").value.trim() } });
    toast(`Deleted app ${current.name}`);
    current = null;
    location.hash = "apps";
  } catch (err) {
    $("ap-error").textContent = err.message;
  }
});

document.querySelectorAll("[data-copy-app]").forEach((b) => b.addEventListener("click", () => copyWithFeedback(b, $(b.dataset.copyApp).textContent)));
