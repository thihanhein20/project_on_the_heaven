// Public documentation at /docs, for people and for AI agents.
//
//   /docs/<page>        the page as HTML (left navigation, "On this page", code tabs, search)
//   /docs/<page>.md     the same page as Markdown, easiest for agents to read
//   /llms.txt           index of every page for agents (https://llmstxt.org)
//   /llms-full.txt      every page in one Markdown file
//   /docs/search.json   what the search box searches
//
// Pages are Markdown files in control-panel/docs/. They are rendered once at startup; the
// server's own address, database host and ports are filled in on each request ({{BASE_URL}} etc.),
// so the examples are ready to copy.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import python from "highlight.js/lib/languages/python";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import yaml from "highlight.js/lib/languages/yaml";
import { Marked, type Tokens } from "marked";
import { externalHost, tlsParams, verifiable } from "./certificate.js";
import { config } from "./config.js";
import { release } from "./release.js";

for (const [name, lang] of Object.entries({ bash, go, javascript, json, python, sql, swift, typescript, yaml })) hljs.registerLanguage(name, lang);
hljs.registerAliases(["sh", "shell", "curl"], { languageName: "bash" });
hljs.registerAliases(["js", "mjs", "node"], { languageName: "javascript" });
hljs.registerAliases(["ts"], { languageName: "typescript" });
hljs.registerAliases(["py"], { languageName: "python" });
hljs.registerAliases(["yml"], { languageName: "yaml" });

export const NAV: { section: string; pages: string[] }[] = [
  { section: "Get started", pages: ["overview", "quickstart", "for-ai-agents"] },
  { section: "Databases", pages: ["databases", "postgresql", "mongodb", "redis"] },
  { section: "File storage", pages: ["storage", "storage-api"] },
  { section: "Apps", pages: ["app-data", "encrypted-data"] },
  { section: "Reference", pages: ["management-api", "monitoring-api", "errors-and-limits"] },
];

const LANG_LABEL: Record<string, string> = {
  bash: "Shell", sh: "Shell", shell: "Shell", curl: "curl", js: "JavaScript", javascript: "JavaScript", ts: "TypeScript",
  typescript: "TypeScript", py: "Python", python: "Python", go: "Go", json: "JSON", yaml: "YAML", yml: "YAML", sql: "SQL",
  text: "Text", http: "HTTP", swift: "Swift",
};
const CALLOUTS: Record<string, string> = { NOTE: "Note", TIP: "Tip", IMPORTANT: "Important", WARNING: "Warning" };

export interface DocPage {
  slug: string;
  section: string;
  title: string;
  description: string;
  markdown: string;
  html: string;
  headings: { depth: number; id: string; text: string }[];
  text: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const stripTags = (s: string) => s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const slugify = (s: string) => s.toLowerCase().replace(/<[^>]+>/g, "").replace(/&[a-z#0-9]+;/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "section";

/** Links between pages are written as `storage-api.md#sign`; on the website they become /docs/storage-api#sign. */
const pageLink = (href: string) => href.replace(/^([a-z0-9-]+)\.md(#[\w-]*)?$/, "/docs/$1$2");

function render(slug: string, section: string, markdown: string): DocPage {
  const headings: DocPage["headings"] = [];
  const used = new Set<string>();
  const marked = new Marked({
    gfm: true,
    renderer: {
      heading(this: { parser: { parseInline(t: Tokens.Heading["tokens"]): string } }, { tokens, depth }: Tokens.Heading) {
        const inner = this.parser.parseInline(tokens);
        if (depth === 1) return ""; // the page title is drawn by the template
        let id = slugify(inner);
        for (let n = 2; used.has(id); n++) id = `${slugify(inner)}-${n}`;
        used.add(id);
        if (depth <= 3) headings.push({ depth, id, text: stripTags(inner) });
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-label="Link to this section">#</a>${inner}</h${depth}>\n`;
      },
      code({ text, lang }: Tokens.Code) {
        // ```js tab="Node.js"  → a tab in a group of examples; ```bash → a plain block
        const info = (lang ?? "").trim();
        const language = info.split(/\s+/)[0] || "text";
        const tab = info.match(/tab="([^"]+)"/)?.[1];
        const label = tab ?? LANG_LABEL[language] ?? language;
        const body = hljs.getLanguage(language) ? hljs.highlight(text, { language }).value : esc(text);
        return `<div class="code"${tab ? ` data-tab="${esc(tab)}"` : ""}><div class="code-head"><span class="code-lang">${esc(label)}</span>` +
          `<button type="button" class="copy" aria-label="Copy code">Copy</button></div>` +
          `<pre><code class="hljs language-${esc(language)}">${body}</code></pre></div>\n`;
      },
      blockquote(this: { parser: { parse(t: Tokens.Blockquote["tokens"]): string } }, { tokens }: Tokens.Blockquote) {
        const inner = this.parser.parse(tokens);
        const m = inner.match(/^<p>\[!(NOTE|TIP|IMPORTANT|WARNING)\]\s*/);
        if (!m) return `<blockquote>${inner}</blockquote>\n`;
        const kind = m[1];
        return `<div class="callout ${kind.toLowerCase()}"><p class="callout-title">${CALLOUTS[kind]}</p><p>${inner.slice(m[0].length)}</div>\n`;
      },
      link(this: { parser: { parseInline(t: Tokens.Link["tokens"]): string } }, { href, title, tokens }: Tokens.Link) {
        const target = pageLink(href);
        const external = /^https?:\/\//.test(target) && !target.includes("{{BASE_URL}}");
        return `<a href="${esc(target)}"${title ? ` title="${esc(title)}"` : ""}${external ? ' target="_blank" rel="noopener"' : ""}>${this.parser.parseInline(tokens)}</a>`;
      },
    },
  });

  const title = markdown.match(/^# (.+)$/m)?.[1]?.trim() ?? slug;
  // The description is the first paragraph after the title.
  const description = markdown.replace(/^# .+$/m, "").trim().split(/\n\s*\n/)[0]
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // [text](link) → text
    .replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const html = (marked.parse(markdown) as string)
    .replace(/<table>/g, '<div class="table-wrap"><table>')
    .replace(/<\/table>/g, "</table></div>");
  const text = stripTags(html.replace(/<pre[\s\S]*?<\/pre>/g, " ")).replace(/\s+/g, " ").slice(0, 6000);
  return { slug, section, title, description, markdown, html, headings, text };
}

const DOCS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "docs");

export function loadDocs(dir = DOCS_DIR): DocPage[] {
  return NAV.flatMap(({ section, pages }) => pages.map((slug) => render(slug, section, readFileSync(join(dir, `${slug}.md`), "utf8"))));
}

/** The values filled into {{...}} in the pages. */
export function docValues(req: FastifyRequest): Record<string, string> {
  return {
    BASE_URL: `${req.protocol}://${req.host}`,
    DB_HOST: externalHost(),
    // The TLS part of the connection strings, as the dashboard gives them out.
    PG_TLS: tlsParams().postgres,
    MONGO_TLS: tlsParams().mongo,
    VERIFIED: verifiable() ? "yes" : "no",
    PG_PORT: String(config.publicPostgresPort),
    MONGO_PORT: String(config.publicMongoPort),
    REDIS_PORT: String(config.publicRedisPort),
    VERSION: release.version,
    RELEASE: release.name,
  };
}

/**
 * Parts that depend on the databases' certificate: `<!-- if verified -->` (apps can verify it, a public
 * certificate) or `<!-- if not verified -->` (self-signed), each closed by `<!-- end -->`, on lines of their own.
 * Inside a code block the rendered page has them HTML-escaped (`&lt;!--`), so both forms are matched.
 */
const CONDITIONAL = /(?:<|&lt;)!-- if (not )?verified --(?:>|&gt;)\n?([\s\S]*?)(?:<|&lt;)!-- end --(?:>|&gt;)\n?/g;

export function fill(text: string, values: Record<string, string>, html: boolean): string {
  return text.replace(CONDITIONAL, (_m, not: string | undefined, body: string) => ((values.VERIFIED === "yes") !== !!not ? body : "")).replace(/\{\{([A-Z_]+)\}\}/g, (m, key: string) => (key in values ? (html ? esc(values[key]) : values[key]) : m));
}

// ---------------- the HTML page ----------------

const THEME_SCRIPT = `try{var t=localStorage.getItem("heaven.theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;

function navHtml(pages: DocPage[], current: string): string {
  return NAV.map(({ section, pages: slugs }) => {
    const items = slugs.map((s) => {
      const p = pages.find((x) => x.slug === s)!;
      return `<li><a href="/docs/${s}"${s === current ? ' aria-current="page"' : ""}>${esc(p.title)}</a></li>`;
    }).join("");
    return `<div class="nav-section"><p class="nav-title">${esc(section)}</p><ul>${items}</ul></div>`;
  }).join("");
}

function pageHtml(pages: DocPage[], page: DocPage): string {
  const i = pages.indexOf(page);
  const prev = pages[i - 1];
  const next = pages[i + 1];
  const toc = page.headings.filter((h) => h.depth === 2 || h.depth === 3)
    .map((h) => `<li class="d${h.depth}"><a href="#${h.id}">${esc(h.text)}</a></li>`).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(page.title)} · Heaven Docs</title>
<meta name="description" content="${esc(page.description)}" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="icon" href="/favicon.ico" sizes="any" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<link rel="alternate" type="text/markdown" href="/docs/${page.slug}.md" title="This page as Markdown" />
<link rel="stylesheet" href="/docs-assets/docs.css?v={{VERSION}}" />
<script>${THEME_SCRIPT}</script>
<script type="module" src="/docs-assets/docs.js?v={{VERSION}}"></script>
</head>
<body>
<a class="skip" href="#content">Skip to content</a>
<header class="topbar">
  <button type="button" class="menu-btn" aria-label="Open navigation" aria-controls="side" aria-expanded="false"><span></span></button>
  <a class="brand" href="/docs/overview"><img src="/favicon.svg" alt="" width="28" height="28" /><span>Heaven <b>Docs</b></span></a>
  <div class="search">
    <input id="search" type="search" placeholder="Search the docs" aria-label="Search the docs" autocomplete="off" spellcheck="false" />
    <kbd class="search-key">/</kbd>
    <div id="search-results" class="search-results" role="listbox" hidden></div>
  </div>
  <nav class="top-links">
    <a href="/llms.txt" title="Index of every page for AI agents">llms.txt</a>
    <a href="/" class="dash">Dashboard</a>
    <button type="button" class="theme-btn" aria-label="Change theme" title="Theme"></button>
  </nav>
</header>
<div class="layout">
  <aside class="side" id="side">
    <nav aria-label="Documentation">${navHtml(pages, page.slug)}</nav>
    <p class="side-foot">v{{VERSION}} · {{RELEASE}}</p>
  </aside>
  <main id="content" class="content">
    <article>
      <p class="crumb">${esc(page.section)}</p>
      <div class="title-row">
        <h1>${esc(page.title)}</h1>
        <div class="page-actions">
          <button type="button" class="copy-page" data-md="/docs/${page.slug}.md">Copy page</button>
          <a href="/docs/${page.slug}.md" class="view-md">Markdown</a>
        </div>
      </div>
      ${page.html}
    </article>
    <nav class="pager" aria-label="Previous and next page">
      ${prev ? `<a class="prev" href="/docs/${prev.slug}"><small>Previous</small>${esc(prev.title)}</a>` : "<span></span>"}
      ${next ? `<a class="next" href="/docs/${next.slug}"><small>Next</small>${esc(next.title)}</a>` : "<span></span>"}
    </nav>
  </main>
  <aside class="toc" aria-label="On this page">
    ${toc ? `<p class="toc-title">On this page</p><ul>${toc}</ul>` : ""}
  </aside>
</div>
</body>
</html>
`;
}

function llmsIndex(pages: DocPage[]): string {
  const lines = [
    "# Heaven",
    "",
    "> Heaven is a self-hosted personal cloud: PostgreSQL, MongoDB and Redis databases, file storage buckets with an HTTP API,",
    "> and monitoring, all on the owner's own server. These docs explain how an app connects to its databases and stores files.",
    "",
    "Every page is Markdown at the link below. Values like the server address are already filled in for this server.",
    "",
  ];
  for (const { section, pages: slugs } of NAV) {
    lines.push(`## ${section}`, "");
    for (const s of slugs) {
      const p = pages.find((x) => x.slug === s)!;
      lines.push(`- [${p.title}]({{BASE_URL}}/docs/${s}.md): ${p.description}`);
    }
    lines.push("");
  }
  lines.push("## Optional", "", "- [Everything in one file]({{BASE_URL}}/llms-full.txt): all pages above, one after another", "");
  return lines.join("\n");
}

export async function registerDocsRoutes(app: FastifyInstance, pages = loadDocs()) {
  const rendered = new Map(pages.map((p) => [p.slug, pageHtml(pages, p)]));
  const index = llmsIndex(pages);
  const full = pages.map((p) => p.markdown.trim()).join("\n\n---\n\n") + "\n";
  const search = JSON.stringify(pages.map(({ slug, title, section, headings, text }) => ({ slug, title, section, headings, text })));

  const send = (reply: FastifyReply, type: string, body: string) =>
    reply.header("Content-Type", type).header("Cache-Control", "public, max-age=300").send(body);
  const markdown = (req: FastifyRequest, reply: FastifyReply, body: string) =>
    send(reply, "text/markdown; charset=utf-8", fill(body, docValues(req), false));

  app.get("/docs", async (_req, reply) => reply.redirect("/docs/overview"));
  app.get("/docs/", async (_req, reply) => reply.redirect("/docs/overview"));
  app.get("/docs/search.json", async (req, reply) => send(reply, "application/json; charset=utf-8", fill(search, docValues(req), false)));
  app.get("/llms.txt", async (req, reply) => send(reply, "text/plain; charset=utf-8", fill(index, docValues(req), false)));
  app.get("/llms-full.txt", async (req, reply) => send(reply, "text/plain; charset=utf-8", fill(full, docValues(req), false)));
  app.get("/docs/:page", async (req, reply) => {
    const { page } = req.params as { page: string };
    const md = page.match(/^([a-z0-9-]+)\.md$/);
    if (md) {
      const p = pages.find((x) => x.slug === md[1]);
      return p ? markdown(req, reply, p.markdown) : reply.code(404).send({ error: "No such page" });
    }
    const html = rendered.get(page);
    if (!html) return reply.code(404).send({ error: "No such page" });
    return send(reply, "text/html; charset=utf-8", fill(html, docValues(req), true));
  });
}
