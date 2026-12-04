// Heaven Docs: code tabs, copy buttons, search, theme, mobile menu and "On this page" highlighting.
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode: not remembered */ } },
};

// ---------------- copy ----------------

async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    flash(button, "Copied");
  } catch {
    flash(button, "Press Ctrl+C");
  }
}
function flash(button, label) {
  const old = button.dataset.label ?? button.textContent;
  button.dataset.label = old;
  button.textContent = label;
  button.classList.add("done");
  clearTimeout(button._t);
  button._t = setTimeout(() => { button.textContent = old; button.classList.remove("done"); }, 1500);
}

for (const b of $$(".code .copy")) b.addEventListener("click", () => copyText(b.closest(".code").querySelector("code").textContent, b));
for (const b of $$(".copy-page")) {
  b.addEventListener("click", async () => {
    try {
      const md = await (await fetch(b.dataset.md)).text();
      await copyText(md, b);
    } catch {
      flash(b, "Could not copy");
    }
  });
}

// ---------------- code tabs (Node.js / Python / ...), the choice is shared by every group ----------------

const LANG_KEY = "heaven.docs.tab";

function buildTabGroups() {
  const blocks = $$(".code[data-tab]");
  const seen = new Set();
  for (const first of blocks) {
    if (seen.has(first)) continue;
    const group = [first];
    let n = first.nextElementSibling;
    while (n && n.matches(".code[data-tab]")) { group.push(n); n = n.nextElementSibling; }
    group.forEach((b) => seen.add(b));
    if (group.length < 2) continue;
    const wrap = document.createElement("div");
    wrap.className = "tabs";
    const bar = document.createElement("div");
    bar.className = "tab-bar";
    bar.setAttribute("role", "tablist");
    first.before(wrap);
    wrap.append(bar);
    for (const b of group) {
      const t = document.createElement("button");
      t.type = "button";
      t.setAttribute("role", "tab");
      t.textContent = b.dataset.tab;
      t.dataset.tab = b.dataset.tab;
      t.addEventListener("click", () => { store.set(LANG_KEY, b.dataset.tab); selectEverywhere(b.dataset.tab, t); });
      bar.append(t);
      wrap.append(b);
    }
  }
}

function select(wrap, tab) {
  const tabs = $$(".tab-bar button", wrap);
  const match = tabs.find((t) => t.dataset.tab === tab) ?? tabs[0];
  for (const t of tabs) t.setAttribute("aria-selected", String(t === match));
  for (const b of $$(":scope > .code", wrap)) b.hidden = b.dataset.tab !== match.dataset.tab;
}

/** Switches every group that has this tab, keeping the clicked one where it was on screen. */
function selectEverywhere(tab, anchor) {
  const before = anchor?.getBoundingClientRect().top;
  for (const w of $$(".tabs")) if ($$(".tab-bar button", w).some((t) => t.dataset.tab === tab)) select(w, tab);
  if (anchor) window.scrollBy(0, anchor.getBoundingClientRect().top - before);
}

buildTabGroups();
{
  const saved = store.get(LANG_KEY);
  for (const w of $$(".tabs")) select(w, saved);
}

// ---------------- theme: system → light → dark ----------------

const THEME_KEY = "heaven.theme"; // the same setting as the dashboard
const themeBtn = $(".theme-btn");
const ICONS = {
  system: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
  light: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  dark: '<svg viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>',
};
function applyTheme(choice) {
  if (choice === "light" || choice === "dark") document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
  themeBtn.innerHTML = ICONS[choice] ?? ICONS.system;
  themeBtn.title = `Theme: ${choice === "light" ? "light" : choice === "dark" ? "dark" : "match system"}`;
}
applyTheme(store.get(THEME_KEY) || "system");
themeBtn.addEventListener("click", () => {
  const order = ["system", "light", "dark"];
  const next = order[(order.indexOf(store.get(THEME_KEY) || "system") + 1) % 3];
  store.set(THEME_KEY, next);
  applyTheme(next);
});

// ---------------- mobile navigation ----------------

const menuBtn = $(".menu-btn");
function setMenu(open) {
  document.body.classList.toggle("nav-open", open);
  menuBtn.setAttribute("aria-expanded", String(open));
}
menuBtn.addEventListener("click", () => setMenu(!document.body.classList.contains("nav-open")));
$("#side").addEventListener("click", (e) => { if (e.target.closest("a")) setMenu(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") setMenu(false); });

// ---------------- "On this page": highlight the section being read ----------------

const tocLinks = new Map($$(".toc a").map((a) => [a.getAttribute("href").slice(1), a]));
if (tocLinks.size) {
  const heads = [...tocLinks.keys()].map((id) => document.getElementById(id)).filter(Boolean);
  const update = () => {
    let current = heads[0];
    for (const h of heads) if (h.getBoundingClientRect().top < 120) current = h;
    for (const [id, a] of tocLinks) a.classList.toggle("active", id === current?.id);
  };
  document.addEventListener("scroll", update, { passive: true });
  update();
}

// ---------------- search ----------------

const input = $("#search");
if (matchMedia("(max-width: 860px)").matches) input.placeholder = "Search";
const results = $("#search-results");
let index = null;
let active = -1;

async function loadIndex() {
  if (!index) index = await (await fetch("/docs/search.json")).json();
  return index;
}

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function search(q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits = [];
  for (const p of index) {
    const title = p.title.toLowerCase();
    const text = p.text.toLowerCase();
    // A page matches when every word appears somewhere in it.
    if (!words.every((w) => title.includes(w) || text.includes(w) || p.headings.some((h) => h.text.toLowerCase().includes(w)))) continue;
    let score = words.reduce((s, w) => s + (title.includes(w) ? 10 : 0) + (text.includes(w) ? 1 : 0), 0);
    const heading = p.headings.find((h) => words.every((w) => h.text.toLowerCase().includes(w)))
      ?? p.headings.find((h) => words.some((w) => h.text.toLowerCase().includes(w)));
    if (heading) score += 5;
    const at = text.indexOf(words[0]);
    const snippet = at >= 0 ? p.text.slice(Math.max(0, at - 40), at + 90) : p.text.slice(0, 120);
    hits.push({ p, heading, score, snippet });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, 8);
}

function mark(text, q) {
  let html = escapeHtml(text);
  for (const w of q.toLowerCase().split(/\s+/).filter((x) => x.length > 1)) {
    html = html.replace(new RegExp(`(${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi"), "<mark>$1</mark>");
  }
  return html;
}

async function showResults() {
  const q = input.value.trim();
  if (!q) { results.hidden = true; return; }
  await loadIndex();
  const hits = search(q);
  active = hits.length ? 0 : -1;
  results.innerHTML = hits.length
    ? hits.map((h, i) => {
      const href = `/docs/${h.p.slug}${h.heading ? `#${h.heading.id}` : ""}`;
      return `<a role="option" href="${href}"${i === 0 ? ' aria-selected="true"' : ""}>
        <span class="r-title">${mark(h.p.title, q)}${h.heading ? ` <span class="r-head">› ${mark(h.heading.text, q)}</span>` : ""}</span>
        <span class="r-section">${escapeHtml(h.p.section)}</span>
        <span class="r-snippet">…${mark(h.snippet, q)}…</span></a>`;
    }).join("")
    : `<p class="r-none">No results for “${escapeHtml(q)}”</p>`;
  results.hidden = false;
}

function move(delta) {
  const items = $$("a", results);
  if (!items.length) return;
  active = (active + delta + items.length) % items.length;
  items.forEach((a, i) => a.setAttribute("aria-selected", String(i === active)));
  items[active].scrollIntoView({ block: "nearest" });
}

input.addEventListener("focus", () => { loadIndex().catch(() => {}); if (input.value) showResults(); });
input.addEventListener("input", () => { showResults().catch(() => {}); });
input.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
  else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
  else if (e.key === "Enter") { const a = $$("a", results)[active]; if (a) { e.preventDefault(); location.href = a.href; results.hidden = true; } }
  else if (e.key === "Escape") { input.value = ""; results.hidden = true; input.blur(); }
});
document.addEventListener("click", (e) => { if (!e.target.closest(".search")) results.hidden = true; });
document.addEventListener("keydown", (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? "");
  if ((e.key === "/" && !typing) || (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey))) {
    e.preventDefault();
    input.focus();
    input.select();
  }
});
