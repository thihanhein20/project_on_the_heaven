// Storage tab: buckets list, Drive-style file browser, bucket settings.
import { $, api, applyPerms, can, copyWithFeedback, esc, fmtBytes, toast } from "./common.js";

let bucket = null; // bucket open in the browser
let folder = ""; // current folder path inside it ("" = root)
let info = null; // GET /api/buckets/:name (includes apiKey)
let keyRevealed = false;

const enc = (p) => p.split("/").map(encodeURIComponent).join("/");
const fileUrl = (path) => `/storage/${encodeURIComponent(bucket)}/${enc(path)}`;
const join = (...parts) => parts.filter(Boolean).join("/");

/** The address bar is the source of truth for where we are (navigation is handled asynchronously). */
function syncFromHash() {
  const [tab, b, ...rest] = location.hash.slice(1).split("/");
  if (tab === "storage" && b) {
    bucket = decodeURIComponent(b);
    folder = rest.map(decodeURIComponent).join("/");
  }
}

function go(b, f = "") {
  location.hash = `storage${b ? `/${encodeURIComponent(b)}` : ""}${f ? `/${enc(f)}` : ""}`;
}

export async function showStorage(parts) {
  if (!parts[0]) {
    bucket = null;
    $("buckets-view").hidden = false;
    $("browser-view").hidden = true;
    return loadBuckets();
  }
  const changed = parts[0] !== bucket;
  bucket = parts[0];
  folder = parts.slice(1).join("/");
  $("buckets-view").hidden = true;
  $("browser-view").hidden = false;
  if (changed) info = null;
  await loadFolder();
}

// ---------- bucket list ----------
async function loadBuckets() {
  let buckets;
  try { buckets = await api("/api/buckets"); } catch (err) { $("bucket-error").textContent = err.message; return; }
  $("bucket-empty").hidden = buckets.length > 0;
  $("bucket-list").hidden = buckets.length === 0;
  $("bucket-list").innerHTML = buckets.map((b) => `
    <button class="card" data-bucket="${esc(b.name)}">
      <div class="card-top">
        <span class="engine-mark bucket"><svg class="ic"><use href="#i-folder"/></svg></span>
        <span class="card-title"><span class="card-name">${esc(b.name)}</span><span class="card-sub">Created ${new Date(b.createdAt).toLocaleDateString()}</span></span>
        <span class="badge${b.public ? " public" : ""}">${b.public ? "Public" : "Private"}</span>
      </div>
      <div class="card-metric"><span class="card-latency">${fmtBytes(b.usage.bytes)}</span><span class="muted small">used</span></div>
      <div class="card-meta"><span><b>${b.usage.files.toLocaleString()}</b> file${b.usage.files === 1 ? "" : "s"}</span><span>${b.public ? "Anyone with a link can download" : "Downloads need the key or a signed link"}</span></div>
    </button>`).join("");
}

$("bucket-list").addEventListener("click", (e) => {
  const card = e.target.closest("[data-bucket]");
  if (card) go(card.dataset.bucket);
});

$("bucket-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("bucket-error").textContent = "";
  try {
    const b = await api("/api/buckets", { method: "POST", body: { name: $("bucket-name").value.trim(), public: $("bucket-public").checked } });
    $("bucket-name").value = "";
    $("bucket-public").checked = false;
    $("create-bucket-dialog").close();
    toast(`Created bucket ${b.name}`);
    bucket = b.name; // set now: the hash change below is handled asynchronously
    info = null;
    go(b.name);
    await openSettings(); // show the new API key right away
  } catch (err) {
    $("bucket-error").textContent = err.message;
  }
});

// ---------- file browser ----------
async function loadFolder() {
  $("browser-error").textContent = "";
  const target = bucket;
  try {
    const [listing] = await Promise.all([
      api(`/storage/${encodeURIComponent(bucket)}?prefix=${encodeURIComponent(folder)}`),
      info ? null : api(`/api/buckets/${encodeURIComponent(bucket)}`).then((i) => (info = i)),
    ]);
    if (target !== bucket) return; // navigated away meanwhile
    renderCrumbs();
    renderFiles(listing);
  } catch (err) {
    $("file-list").innerHTML = "";
    $("folder-empty").hidden = true;
    $("browser-error").textContent = err.message;
    renderCrumbs();
  }
}

function renderCrumbs() {
  const parts = folder ? folder.split("/") : [];
  const links = [`<a href="#storage">Buckets</a>`, `<a href="#storage/${encodeURIComponent(bucket)}">${esc(bucket)}</a>`];
  parts.forEach((p, i) => links.push(`<a href="#storage/${encodeURIComponent(bucket)}/${enc(parts.slice(0, i + 1).join("/"))}">${esc(p)}</a>`));
  const badge = info ? `<span class="badge${info.public ? " public" : ""}">${info.public ? "Public" : "Private"}</span>` : "";
  $("crumbs").innerHTML = links.join(`<span class="sep">/</span>`) + badge;
}

const ICON_FOLDER = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2h8.4A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" fill="currentColor"/></svg>`;
const ICON_FILE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h8l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm7 1.5V9h4.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`;

function renderFiles({ folders, files }) {
  const when = (d) => new Date(d).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const folderRows = folders.map((f) => `
    <div class="file-row" data-path="${esc(f.path)}" data-kind="folder">
      <span class="icon folder">${ICON_FOLDER}</span>
      <a class="fname" href="#storage/${encodeURIComponent(bucket)}/${enc(f.path)}">${esc(f.name)}</a>
      <span class="muted">—</span><span class="muted">—</span>
      <span class="actions">
        <button data-act="rename" data-perm="buckets.write">Rename</button>
        <button data-act="delete" class="danger-text" data-perm="buckets.write">Delete</button>
      </span>
    </div>`);
  const fileRows = files.map((f) => `
    <div class="file-row" data-path="${esc(f.path)}" data-kind="file">
      <span class="icon">${ICON_FILE}</span>
      <a class="fname" href="${fileUrl(f.path)}" target="_blank" rel="noopener">${esc(f.name)}</a>
      <span class="num">${fmtBytes(f.size)}</span>
      <span class="muted small">${when(f.modifiedAt)}</span>
      <span class="actions">
        <a class="button" href="${fileUrl(f.path)}?download=1">Download</a>
        <button data-act="copy-path" title="The value to save in your database">Copy path</button>
        <button data-act="copy-link">${info?.public ? "Copy URL" : "Copy 1h link"}</button>
        <button data-act="rename" data-perm="buckets.write">Rename</button>
        <button data-act="delete" class="danger-text" data-perm="buckets.write">Delete</button>
      </span>
    </div>`);
  $("file-list").innerHTML = folderRows.concat(fileRows).join("");
  applyPerms($("file-list"));
  $("folder-empty").hidden = folders.length + files.length > 0;
}

$("file-list").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const row = btn.closest(".file-row");
  const path = row.dataset.path;
  const isFolder = row.dataset.kind === "folder";
  const name = path.split("/").pop();
  $("browser-error").textContent = "";
  try {
    switch (btn.dataset.act) {
      case "copy-path":
        await copyWithFeedback(btn, path);
        break;
      case "copy-link": {
        const url = info.public
          ? location.origin + fileUrl(path)
          : (await api(`/storage/${encodeURIComponent(bucket)}/sign`, { method: "POST", body: { path, expiresIn: 3600 } })).url;
        await copyWithFeedback(btn, url);
        break;
      }
      case "rename": {
        const next = prompt(`Rename "${name}" to:`, name)?.trim();
        if (!next || next === name) return;
        await api(`/storage/${encodeURIComponent(bucket)}/move`, { method: "POST", body: { from: path, to: join(folder, next) } });
        await loadFolder();
        break;
      }
      case "delete": {
        const msg = isFolder ? `Delete folder "${name}" and everything inside it?` : `Delete "${name}"?`;
        if (!confirm(msg)) return;
        await api(`/storage/${encodeURIComponent(bucket)}/${enc(path)}${isFolder ? "?recursive=true" : ""}`, { method: "DELETE" });
        await loadFolder();
        break;
      }
    }
  } catch (err) {
    $("browser-error").textContent = err.message;
  }
});

$("new-folder").addEventListener("click", async () => {
  syncFromHash();
  const name = prompt("New folder name:")?.trim();
  if (!name) return;
  try {
    await api(`/storage/${encodeURIComponent(bucket)}/folders`, { method: "POST", body: { path: join(folder, name) } });
    await loadFolder();
  } catch (err) {
    $("browser-error").textContent = err.message;
  }
});

// ---------- uploads (button + drag & drop, with progress) ----------
function uploadOne(file) {
  const row = document.createElement("div");
  row.className = "upload";
  row.innerHTML = `<span class="uname">${esc(file.name)}</span><progress max="100" value="0"></progress><span class="ustatus muted small">0%</span>`;
  $("uploads").append(row);

  return new Promise((resolve) => {
    const form = new FormData();
    form.append("file", file);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/storage/${encodeURIComponent(bucket)}/upload?folder=${encodeURIComponent(folder)}`);
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.round((e.loaded / e.total) * 100);
      row.querySelector("progress").value = pct;
      row.querySelector(".ustatus").textContent = `${pct}%`;
    };
    xhr.onload = () => {
      let msg = "Done";
      if (xhr.status >= 300) {
        try { msg = JSON.parse(xhr.responseText).error; } catch { msg = `Failed (${xhr.status})`; }
        row.classList.add("failed");
      } else setTimeout(() => row.remove(), 1500);
      row.querySelector(".ustatus").textContent = msg;
      resolve();
    };
    xhr.onerror = () => {
      row.classList.add("failed");
      row.querySelector(".ustatus").textContent = "Network error";
      resolve();
    };
    xhr.send(form);
  });
}

async function uploadAll(fileList) {
  syncFromHash();
  const files = [...fileList];
  if (!files.length || !bucket) return;
  for (let i = 0; i < files.length; i += 3) await Promise.all(files.slice(i, i + 3).map(uploadOne)); // 3 at a time
  await loadFolder();
}

$("file-input").addEventListener("change", (e) => {
  uploadAll(e.target.files);
  e.target.value = "";
});

const zone = $("dropzone");
zone.addEventListener("dragover", (e) => {
  if (!e.dataTransfer?.types.includes("Files") || !can("buckets.write")) return;
  e.preventDefault();
  zone.classList.add("dragging");
});
zone.addEventListener("dragleave", (e) => {
  if (!zone.contains(e.relatedTarget)) zone.classList.remove("dragging");
});
zone.addEventListener("drop", (e) => {
  e.preventDefault();
  zone.classList.remove("dragging");
  if (can("buckets.write")) uploadAll(e.dataTransfer.files);
});

// ---------- settings ----------
function snippet() {
  const base = info.baseUrl.replace(/\/storage\/[^/]+$/, "");
  const lines = [
    `// .env on your app's server:`,
    `//   HEAVEN_URL=${base}`,
    `//   HEAVEN_KEY=<the API key above>`,
    `const BUCKET = "${info.name}";`,
    `const auth = { Authorization: \`Bearer \${process.env.HEAVEN_KEY}\` };`,
    ``,
    `// 1) Upload, then save the returned path in your database`,
    `const res = await fetch(\`\${process.env.HEAVEN_URL}/storage/\${BUCKET}/\${encodeURI(\`avatars/\${user.id}.png\`)}\`, {`,
    `  method: "PUT", headers: auth, body: fileBuffer,`,
    `});`,
    `const { path } = await res.json();            // "avatars/42.png"`,
    `await db.query("update users set avatar_path = $1 where id = $2", [path, user.id]);`,
    ``,
  ];
  if (info.public) {
    lines.push(
      `// 2) Public bucket: build the URL from the saved path`,
      `const url = \`\${process.env.HEAVEN_URL}/storage/\${BUCKET}/\${encodeURI(user.avatar_path)}\`;`,
      `// <img src={url}>`,
    );
  } else {
    lines.push(
      `// 2) Private bucket: ask for a temporary link (here 1 hour) when you need to show it`,
      `const { url } = await fetch(\`\${process.env.HEAVEN_URL}/storage/\${BUCKET}/sign\`, {`,
      `  method: "POST", headers: { ...auth, "Content-Type": "application/json" },`,
      `  body: JSON.stringify({ path: user.avatar_path, expiresIn: 3600 }),`,
      `}).then((r) => r.json());`,
      `// <img src={url}>`,
      ``,
      `// Or download it server-side:`,
      `const file = await fetch(\`\${process.env.HEAVEN_URL}/storage/\${BUCKET}/\${encodeURI(user.avatar_path)}\`, { headers: auth });`,
    );
  }
  return lines.join("\n");
}

function renderSettings() {
  $("s-name").textContent = info.name;
  $("s-visibility").textContent = info.public ? "Public" : "Private";
  $("s-visibility").className = `badge${info.public ? " public" : ""}`;
  $("s-usage").textContent = `${info.usage.files} files · ${fmtBytes(info.usage.bytes)}`;
  $("s-key").textContent = keyRevealed ? info.apiKey : `${info.apiKey.slice(0, 8)}${"•".repeat(20)}`;
  $("s-reveal").textContent = keyRevealed ? "Hide key" : "Show key";
  $("s-public").checked = info.public;
  $("s-snippet").textContent = snippet();
}

async function openSettings() {
  keyRevealed = false;
  $("s-confirm").value = "";
  $("s-error").textContent = "";
  info = await api(`/api/buckets/${encodeURIComponent(bucket)}`);
  renderSettings();
  if (!$("bucket-settings").open) $("bucket-settings").showModal();
}

export function initStorage() {
  $("open-settings").addEventListener("click", () => openSettings().catch((err) => ($("browser-error").textContent = err.message)));
  document.querySelector("[data-close-settings]").addEventListener("click", () => $("bucket-settings").close());
  $("bucket-settings").addEventListener("click", (e) => { if (e.target === $("bucket-settings")) $("bucket-settings").close(); });
  $("bucket-settings").addEventListener("close", () => { if (bucket) loadFolder(); });

  $("s-reveal").addEventListener("click", () => { keyRevealed = !keyRevealed; renderSettings(); });
  $("s-copy-key").addEventListener("click", (e) => copyWithFeedback(e.target, info.apiKey));
  $("s-copy-snippet").addEventListener("click", (e) => copyWithFeedback(e.target, snippet()));

  $("s-rotate").addEventListener("click", async () => {
    if (!confirm("Generate a new key? Apps using the current key will stop working until you update them.")) return;
    try {
      const next = await api(`/api/buckets/${encodeURIComponent(bucket)}/rotate-key`, { method: "POST" });
      info = { ...info, ...next };
      keyRevealed = true;
      renderSettings();
      toast("New API key generated");
    } catch (err) { $("s-error").textContent = err.message; }
  });

  $("s-public").addEventListener("change", async (e) => {
    try {
      const next = await api(`/api/buckets/${encodeURIComponent(bucket)}`, { method: "PATCH", body: { public: e.target.checked } });
      info = { ...info, ...next };
      renderSettings();
      renderCrumbs();
    } catch (err) { $("s-error").textContent = err.message; }
  });

  $("bucket-delete-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api(`/api/buckets/${encodeURIComponent(bucket)}`, { method: "DELETE", body: { confirm: $("s-confirm").value } });
      toast(`Deleted bucket ${bucket}`);
      bucket = null;
      $("bucket-settings").close();
      go();
    } catch (err) { $("s-error").textContent = err.message; }
  });
}
