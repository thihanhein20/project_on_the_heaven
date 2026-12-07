import assert from "node:assert/strict";
import { test } from "node:test";
import { fill, loadDocs, NAV } from "../../src/docs.js";

const pages = loadDocs();
const base = { BASE_URL: "https://heaven.example.com", DB_HOST: "db.example.com", PG_PORT: "5432", MONGO_PORT: "27017", REDIS_PORT: "6380", VERSION: "1.2.3", RELEASE: "Test" };
const verified = { ...base, PG_TLS: "sslmode=verify-full", MONGO_TLS: "tls=true", VERIFIED: "yes" };
const selfSigned = { ...base, PG_TLS: "sslmode=require", MONGO_TLS: "tls=true&tlsAllowInvalidCertificates=true", VERIFIED: "no" };
const values = selfSigned;

test("every page in the navigation has a title and a description", () => {
  assert.equal(pages.length, NAV.flatMap((s) => s.pages).length);
  for (const p of pages) {
    assert.ok(p.title && p.title !== p.slug, `${p.slug}: missing "# Title"`);
    assert.ok(p.description.length > 30, `${p.slug}: missing a first paragraph`);
    assert.ok(p.description.length < 400, `${p.slug}: first paragraph is too long for a summary`);
    assert.doesNotMatch(p.description, /\]\(|\*\*|`/, `${p.slug}: Markdown left in the summary`);
  }
});

test("placeholders are all known, so nothing like {{X}} reaches readers", () => {
  for (const values of [verified, selfSigned]) for (const p of pages) {
    for (const body of [fill(p.html, values, true), fill(p.markdown, values, false), fill(p.description, values, false)]) {
      assert.doesNotMatch(body, /\{\{[A-Z_]+\}\}/, `${p.slug}: unknown placeholder`);
    }
  }
});

test("links between pages point at pages and sections that exist", () => {
  const ids = new Map(pages.map((p) => [p.slug, new Set(p.headings.map((h) => h.id))]));
  // Sections deeper than h3 are not in `headings`, so collect every id from the HTML too.
  for (const p of pages) for (const m of p.html.matchAll(/ id="([^"]+)"/g)) ids.get(p.slug)!.add(m[1]);
  for (const p of pages) {
    for (const m of p.html.matchAll(/href="([^"]+)"/g)) {
      const href = m[1];
      const page = href.match(/^\/docs\/([a-z0-9-]+)(?:#(.+))?$/);
      if (page) {
        assert.ok(ids.has(page[1]), `${p.slug}: link to missing page ${href}`);
        if (page[2]) assert.ok(ids.get(page[1])!.has(page[2]), `${p.slug}: link to missing section ${href}`);
      } else if (href.startsWith("#")) {
        assert.ok(ids.get(p.slug)!.has(href.slice(1)), `${p.slug}: link to missing section ${href}`);
      } else {
        assert.doesNotMatch(href, /\.md(#|$)/, `${p.slug}: unconverted link ${href}`);
      }
    }
  }
});

test("code blocks are highlighted and tabbed examples are grouped by name", () => {
  const all = pages.map((p) => p.html).join("");
  assert.match(all, /<code class="hljs language-js"><span class="hljs-/);
  assert.match(all, /data-tab="Node.js"/);
  assert.match(all, /data-tab="Python"/);
});

test("callouts render with their title", () => {
  const all = pages.map((p) => p.html).join("");
  assert.match(all, /<div class="callout important"><p class="callout-title">Important<\/p>/);
  assert.doesNotMatch(all, /\[!(NOTE|TIP|IMPORTANT|WARNING)\]/);
});

test("values are escaped when filled into HTML", () => {
  assert.equal(fill("<a href='{{BASE_URL}}'>", { BASE_URL: `x"><script>` }, true), `<a href='x&quot;&gt;&lt;script&gt;'>`);
  assert.equal(fill("{{BASE_URL}}", { BASE_URL: "a&b" }, false), "a&b");
});

test("pages show the TLS settings for the server's certificate, and only those", () => {
  for (const [vals, other] of [[verified, selfSigned], [selfSigned, verified]] as const) {
    for (const p of pages) {
      for (const body of [fill(p.html, vals, true), fill(p.markdown, vals, false)]) {
        assert.doesNotMatch(body, /(<|&lt;)!-- (if|end)/, `${p.slug}: a conditional block was left in`);
        if (vals === verified) {
          assert.doesNotMatch(body, /no-verify|rejectUnauthorized: false|ssl_cert_reqs=None|--insecure|tlsAllowInvalidCertificates=true&|self-signed certificate\./,
            `${p.slug}: self-signed advice on a server with a verified certificate`);
        } else {
          assert.doesNotMatch(body, /sslrootcert|verify-full/, `${p.slug}: verified-certificate advice on a self-signed server`);
        }
      }
    }
    // Both variants keep the page whole: headings and tabbed examples on every page.
    const pg = pages.find((p) => p.slug === "postgresql")!;
    const html = fill(pg.html, vals, true);
    for (const id of ["connect", "orms", "creating-tables"]) assert.match(html, new RegExp(`id="${id}"`));
    assert.equal(html.match(/id="connect"/g)!.length, 1);
    assert.match(html, /data-tab="Node.js"|>Node.js</);
    assert.notEqual(fill(pg.markdown, vals, false), fill(pg.markdown, other, false));
  }
});
