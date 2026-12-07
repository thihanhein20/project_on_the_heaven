// Team page: accounts, roles and the "require 2FA" setting.
import { initials, openProfile, setIdleLimit } from "./account.js";
import { $, api, copyWithFeedback, esc, toast } from "./common.js";

let team = null; // last GET /api/team
let editingUser = null;
let editingRole = null;

const engineLabel = (e) => ({ postgres: "PostgreSQL", mongo: "MongoDB", redis: "Redis" })[e] ?? e;

/** Short names for the role editor; the long description comes from the server. */
const PERM_NAMES = {
  "databases.view": "View", "databases.credentials": "See passwords", "databases.query": "Query & browse",
  "databases.create": "Create", "databases.rotate": "Rotate passwords", "databases.delete": "Pause & delete",
  "buckets.view": "View & download", "buckets.write": "Upload & change files", "buckets.create": "Create",
  "buckets.manage": "API keys & settings", "apps.view": "View apps & users", "apps.unlock": "Unlock encrypted data", "apps.manage": "Create, pause, limit & delete",
  "server.view": "Server page", "activity.view": "Activity",
  "users.manage": "Accounts & roles",
};
const GROUPS = [["Databases", "databases."], ["Storage", "buckets."], ["Apps", "apps."], ["Other", ""]];
const groupOf = (perm) => ["databases.", "buckets.", "apps."].find((g) => perm.startsWith(g)) ?? "";

function ago(date) {
  if (!date) return "never";
  const s = (Date.now() - new Date(date).getTime()) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** Super admin accounts and the super admin role are off-limits for admins. */
const mayHandle = (builtin) => builtin !== "super_admin" || team.you.superAdmin;

export async function showTeam(silent = false) {
  if (!silent) $("tm-error").textContent = "";
  try {
    team = await api("/api/team");
  } catch (err) {
    $("tm-error").textContent = err.message;
    return;
  }
  renderUsers();
  renderRoles();
  $("tm-require2fa").checked = team.settings.require2fa;
  $("tm-require2fa").disabled = !team.you.superAdmin;
  $("tm-2fa-row").classList.toggle("disabled", !team.you.superAdmin);
  if (document.activeElement !== $("tm-idle")) $("tm-idle").value = String(team.settings.idleMinutes);
  $("tm-idle").disabled = !team.you.superAdmin;
  $("tm-idle-row").classList.toggle("disabled", !team.you.superAdmin);
}

function renderUsers() {
  const withoutTotp = team.users.filter((u) => u.active && !u.totpEnabled).length;
  $("tm-users-note").textContent = `${team.users.length} account${team.users.length === 1 ? "" : "s"}` +
    (withoutTotp ? ` · ${withoutTotp} without two-factor login` : "");
  $("tm-users").innerHTML = team.users.map((u) => {
    const status = !u.active ? `<span class="status down">Can't log in</span>`
      : u.mustChangePassword ? `<span class="status slow">Waiting for first login</span>` : "";
    return `<button class="tm-row" data-user="${u.id}">
      <span class="avatar">${esc(initials(u.name, u.email))}</span>
      <span class="tm-who"><b>${esc(u.name)}${u.id === team.you.id ? ` <span class="muted">(you)</span>` : ""}</b><small>${esc(u.email)}</small></span>
      <span class="badge role-badge" data-builtin="${u.role.builtin ?? ""}">${esc(u.role.name)}</span>
      <span class="tm-2fa ${u.totpEnabled ? "on" : ""}" title="Two-factor login">${u.totpEnabled ? "2FA on" : "2FA off"}</span>
      <span class="tm-meta">${status || `<span class="muted small">Last login ${ago(u.lastLoginAt)}</span>`}</span>
    </button>`;
  }).join("");
}

function scopeText(r) {
  if (r.scopeAll) return "All databases and buckets";
  const parts = [];
  if (r.databases.length) parts.push(r.databases.map((d) => d.name).join(", "));
  if (r.buckets.length) parts.push(r.buckets.map((b) => b.name).join(", "));
  return parts.length ? `Only ${parts.join(" · ")}` : "No databases or buckets yet";
}

function renderRoles() {
  $("tm-roles").innerHTML = team.roles.map((r) => {
    const chips = r.builtin
      ? `<span class="chip">Everything</span>${r.builtin === "admin" ? `<span class="chip muted-chip">except super admins &amp; security</span>` : ""}`
      : (r.permissions.length
        ? GROUPS.map(([title, prefix]) => {
            const names = r.permissions.filter((p) => groupOf(p) === prefix).map((p) => PERM_NAMES[p] ?? p);
            return names.length ? `<span class="chip"><b>${title}</b>&nbsp;${esc(names.join(", "))}</span>` : "";
          }).join("")
        : `<span class="chip muted-chip">No permissions</span>`);
    return `<button class="card role-card" data-role="${r.id}" ${r.builtin ? "data-builtin" : ""}>
      <div class="card-head"><span class="card-name">${esc(r.name)}</span>
        ${r.builtin ? `<span class="badge tiny">Built-in</span>` : ""}</div>
      ${r.description ? `<p class="muted small">${esc(r.description)}</p>` : ""}
      <div class="chips static">${chips}</div>
      <div class="card-meta"><span>${esc(scopeText(r))}</span><span><b>${r.users}</b> account${r.users === 1 ? "" : "s"}</span></div>
    </button>`;
  }).join("");
}

// ---------------- account dialog ----------------

function roleOptions(selected) {
  return team.roles
    .filter((r) => mayHandle(r.builtin) || r.id === selected)
    .map((r) => `<option value="${r.id}" ${r.id === selected ? "selected" : ""}>${esc(r.name)}</option>`).join("");
}

function showSecret(who, password) {
  $("u-secret").hidden = false;
  $("u-secret-who").textContent = who;
  $("u-secret-value").textContent = password;
}

function openUser(user) {
  editingUser = user;
  $("user-form").reset();
  $("u-error").textContent = "";
  $("u-secret").hidden = true;
  $("u-existing").hidden = !user;
  $("u-title").textContent = user ? user.name : "New account";
  $("u-save").textContent = user ? "Save changes" : "Create account";
  $("u-save").hidden = false;
  const defaultRole = team.roles.find((r) => !r.builtin)?.id ?? team.roles.find((r) => r.builtin === "admin")?.id;
  $("u-role").innerHTML = roleOptions(user ? user.role.id : defaultRole);
  $("u-name").value = user?.name ?? "";
  $("u-email").value = user?.email ?? "";
  const self = user && user.id === team.you.id;
  const locked = user && !mayHandle(user.role.builtin);
  for (const id of ["u-name", "u-email", "u-role", "u-active", "u-reset-pw", "u-reset-2fa", "u-delete", "u-save"]) $(id).disabled = !!locked;
  if (self) for (const id of ["u-role", "u-active", "u-reset-pw", "u-reset-2fa", "u-delete"]) $(id).disabled = true;
  $("u-role-hint").textContent = locked ? "Only a super admin can change a super admin account."
    : self ? "This is you: you can change your name and email here. Your password and two-factor login are under Your account."
    : "The role decides what this account can see and do.";
  // Your own account: no lock-out / reset / delete buttons (they'd be disabled anyway), but a way to your settings.
  $("u-open-profile").hidden = !self;
  $("u-active-row").hidden = !!self;
  $("u-actions").hidden = !!self;
  if (user) {
    $("u-active").checked = user.active;
    $("u-reset-2fa").hidden = !user.totpEnabled;
    $("u-status").textContent = `${user.totpEnabled ? "Two-factor login on" : "Two-factor login off"} · last login ${ago(user.lastLoginAt)} · created ${new Date(user.createdAt).toLocaleDateString()}`;
  }
  $("user-dialog").showModal();
  (user ? $("u-name") : $("u-name")).focus();
}

async function saveUser(e) {
  e.preventDefault();
  $("u-error").textContent = "";
  const body = { name: $("u-name").value, email: $("u-email").value, roleId: $("u-role").value };
  try {
    if (!editingUser) {
      const r = await api("/api/users", { method: "POST", body });
      editingUser = r.user;
      $("u-title").textContent = r.user.name;
      $("u-save").hidden = true;
      showSecret(r.user.email, r.temporaryPassword);
      toast(`Created ${r.user.email}`);
    } else {
      await api(`/api/users/${editingUser.id}`, { method: "PATCH", body: { ...body, active: $("u-active").checked } });
      $("user-dialog").close();
      toast("Account saved");
    }
    showTeam(true);
  } catch (err) {
    $("u-error").textContent = err.message;
  }
}

async function userAction(path, method, confirmText, done) {
  if (!editingUser || !confirm(confirmText)) return;
  $("u-error").textContent = "";
  try {
    const r = await api(`/api/users/${editingUser.id}${path}`, { method });
    done(r);
    showTeam(true);
  } catch (err) {
    $("u-error").textContent = err.message;
  }
}

// ---------------- role dialog ----------------

function renderPermGrid(selected) {
  const custom = team.permissions.filter((p) => p.custom);
  $("ro-perms").innerHTML = GROUPS.map(([title, prefix]) => {
    const perms = custom.filter((p) => groupOf(p.id) === prefix);
    return `<fieldset class="perm-group"><legend>${title}</legend>${perms.map((p) => `
      <label class="perm"><input type="checkbox" value="${p.id}" ${selected.includes(p.id) ? "checked" : ""} />
        <span><b>${esc(PERM_NAMES[p.id] ?? p.id)}</b><small>${esc(p.label)}</small></span></label>`).join("")}</fieldset>`;
  }).join("");
}

function renderResources(role) {
  const dbs = new Set(role?.databases.map((d) => d.id) ?? []);
  const bks = new Set(role?.buckets.map((b) => b.id) ?? []);
  const { databases, buckets } = team.resources;
  $("ro-resources").innerHTML = `
    <fieldset class="perm-group"><legend>Databases</legend>${databases.length ? databases.map((d) => `
      <label class="check"><input type="checkbox" name="ro-db" value="${d.id}" ${dbs.has(d.id) ? "checked" : ""} />
        <span>${esc(d.name)} <span class="muted small">${engineLabel(d.engine)}</span></span></label>`).join("") : `<p class="muted small">No databases yet</p>`}</fieldset>
    <fieldset class="perm-group"><legend>Buckets</legend>${buckets.length ? buckets.map((b) => `
      <label class="check"><input type="checkbox" name="ro-bucket" value="${b.id}" ${bks.has(b.id) ? "checked" : ""} />
        <span>${esc(b.name)}</span></label>`).join("") : `<p class="muted small">No buckets yet</p>`}</fieldset>`;
}

function syncScope() {
  $("ro-resources").hidden = document.querySelector('input[name="ro-scope"]:checked').value === "all";
}

function openRole(role) {
  editingRole = role;
  $("role-form").reset();
  $("ro-error").textContent = "";
  $("r-title").textContent = role ? `Edit ${role.name}` : "New role";
  $("ro-save").textContent = role ? "Save role" : "Create role";
  $("ro-delete").hidden = !role;
  $("ro-name").value = role?.name ?? "";
  $("ro-desc").value = role?.description ?? "";
  renderPermGrid(role?.permissions ?? ["databases.view", "databases.query"]);
  renderResources(role);
  document.querySelector(`input[name="ro-scope"][value="${role && !role.scopeAll ? "some" : "all"}"]`).checked = true;
  syncScope();
  $("role-dialog").showModal();
  $("ro-name").focus();
}

/** Anything on databases (except creating) needs "View"; changing files needs "View & download". */
function applyImplied(changed) {
  const box = (id) => $("ro-perms").querySelector(`input[value="${id}"]`);
  const on = (id) => box(id)?.checked;
  if (changed.checked) {
    if (changed.value.startsWith("databases.") && changed.value !== "databases.create") box("databases.view").checked = true;
    if (["buckets.write", "buckets.manage"].includes(changed.value)) box("buckets.view").checked = true;
  } else {
    if (changed.value === "databases.view") ["databases.credentials", "databases.query", "databases.rotate", "databases.delete"].forEach((p) => { if (on(p)) box(p).checked = false; });
    if (changed.value === "buckets.view") ["buckets.write", "buckets.manage"].forEach((p) => { if (on(p)) box(p).checked = false; });
  }
}

async function saveRole(e) {
  e.preventDefault();
  $("ro-error").textContent = "";
  const checked = (sel) => [...document.querySelectorAll(sel)].filter((i) => i.checked).map((i) => i.value);
  const body = {
    name: $("ro-name").value,
    description: $("ro-desc").value,
    permissions: checked("#ro-perms input"),
    scopeAll: document.querySelector('input[name="ro-scope"]:checked').value === "all",
    databases: checked('input[name="ro-db"]'),
    buckets: checked('input[name="ro-bucket"]'),
  };
  try {
    if (editingRole) await api(`/api/roles/${editingRole.id}`, { method: "PUT", body });
    else await api("/api/roles", { method: "POST", body });
    $("role-dialog").close();
    toast(editingRole ? `Saved role ${body.name}` : `Created role ${body.name}`);
    showTeam(true);
  } catch (err) {
    $("ro-error").textContent = err.message;
  }
}

export function initTeam() {
  $("tm-new-user").addEventListener("click", () => team && openUser(null));
  $("tm-new-role").addEventListener("click", () => team && openRole(null));
  $("tm-users").addEventListener("click", (e) => {
    const row = e.target.closest("[data-user]");
    if (row) openUser(team.users.find((u) => u.id === row.dataset.user));
  });
  $("tm-roles").addEventListener("click", (e) => {
    const card = e.target.closest("[data-role]");
    if (!card) return;
    const role = team.roles.find((r) => r.id === card.dataset.role);
    if (role.builtin) return toast(`${role.name} is built in: ${role.description.toLowerCase()}.`);
    openRole(role);
  });

  $("user-form").addEventListener("submit", saveUser);
  $("u-open-profile").addEventListener("click", openProfile);
  $("u-secret-copy").addEventListener("click", (e) => copyWithFeedback(e.currentTarget, $("u-secret-value").textContent));
  $("u-reset-pw").addEventListener("click", () =>
    userAction("/reset-password", "POST", `Give ${editingUser.email} a new temporary password? Their current password stops working and they are logged out.`,
      (r) => showSecret(editingUser.email, r.temporaryPassword)));
  $("u-reset-2fa").addEventListener("click", () =>
    userAction("/reset-2fa", "POST", `Turn off two-factor login for ${editingUser.email}? Do this when they lost their phone; they can set it up again.`,
      () => { $("u-reset-2fa").hidden = true; toast("Two-factor login turned off"); }));
  $("u-delete").addEventListener("click", () =>
    userAction("", "DELETE", `Delete the account ${editingUser.email}? This can't be undone.`,
      () => { $("user-dialog").close(); toast("Account deleted"); }));

  $("role-form").addEventListener("submit", saveRole);
  $("ro-perms").addEventListener("change", (e) => e.target.matches("input") && applyImplied(e.target));
  $("role-form").addEventListener("change", (e) => { if (e.target.name === "ro-scope") syncScope(); });
  $("ro-delete").addEventListener("click", async () => {
    if (!editingRole || !confirm(`Delete the role ${editingRole.name}?`)) return;
    try {
      await api(`/api/roles/${editingRole.id}`, { method: "DELETE" });
      $("role-dialog").close();
      toast("Role deleted");
      showTeam(true);
    } catch (err) {
      $("ro-error").textContent = err.message;
    }
  });

  $("tm-idle").addEventListener("change", async (e) => {
    const minutes = Number(e.target.value);
    try {
      await api("/api/settings", { method: "PATCH", body: { idleMinutes: minutes } });
      toast(minutes ? `Inactive accounts are logged out after ${minutes} minutes` : "Accounts stay logged in when inactive");
      setIdleLimit(minutes); // applies to this browser straight away too
    } catch (err) {
      $("tm-error").textContent = err.message;
      showTeam(true);
    }
  });

  $("tm-require2fa").addEventListener("change", async (e) => {
    const on = e.target.checked;
    if (on && !confirm("Require two-factor login for every account? Anyone without it (including you, if you haven't set it up) must set it up before they can continue.")) {
      e.target.checked = false;
      return;
    }
    try {
      await api("/api/settings", { method: "PATCH", body: { require2fa: on } });
      toast(on ? "Two-factor login is now required" : "Two-factor login is now optional");
      showTeam(true);
    } catch (err) {
      e.target.checked = !on;
      $("tm-error").textContent = err.message;
    }
  });
}
