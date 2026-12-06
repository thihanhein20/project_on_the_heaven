// Encrypted data viewer: links this browser with a phone, then decrypts an app's records in this page.
// The data key only ever exists here, in memory. Heaven's server never sees it.
// The crypto helpers are exported so tests can check them against the documented format.

const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------- encoding ----------

export function toBase64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export const toBase64Url = (bytes) => toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Standard base64 or base64url, with or without padding. */
export function fromBase64(s) {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b + "===".slice((b.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------- the link ----------

/** A one-time P-256 key pair. The private key can't be exported, and lives only in this page. */
export async function newBrowserKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, publicRaw };
}

/** Six digits from SHA-256 of the public key: the first 4 bytes as a big-endian number, mod 1,000,000. */
export async function checkCode(publicRaw) {
  const h = new DataView(await crypto.subtle.digest("SHA-256", publicRaw));
  return String(h.getUint32(0) % 1_000_000).padStart(6, "0");
}

export const linkAad = (linkId, app, scope) => enc.encode(`heaven-link-v1:${linkId}:${app}:${scope}`);

/** ECDH with the phone's one-time key, then HKDF-SHA256 (salt = link id, info = "heaven-link-v1") to an AES-256-GCM key. */
export async function linkKey(privateKey, peerPublicRaw, linkId, usage) {
  const peer = await crypto.subtle.importKey("raw", peerPublicRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, privateKey, 256);
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode(linkId), info: enc.encode("heaven-link-v1") },
    hkdf, { name: "AES-GCM", length: 256 }, false, [usage],
  );
}

/** Splits base64 of nonce (12 bytes) ‖ ciphertext ‖ tag (16 bytes). */
function envelope(b64) {
  const all = fromBase64(b64);
  if (all.length < 12 + 16) throw new Error("too short");
  return { iv: all.subarray(0, 12), data: all.subarray(12) };
}

/**
 * Opens what the phone sealed for this browser: JSON {"v": 1, "key": base64 of 32 bytes, "aadPrefix": "..."}.
 * Returns the data key (AES-256-GCM, not extractable) and the prefix each record's AAD starts with.
 */
export async function openSealedKey({ privateKey, linkId, app, scope, ephemeralPublicKey, sealedKey }) {
  const key = await linkKey(privateKey, fromBase64(ephemeralPublicKey), linkId, "decrypt");
  const { iv, data } = envelope(sealedKey);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: linkAad(linkId, app, scope) }, key, data));
  const payload = JSON.parse(dec.decode(plain));
  plain.fill(0);
  if (payload.v !== 1 || typeof payload.key !== "string") throw new Error("Unknown sealed key format");
  const raw = fromBase64(payload.key);
  if (raw.length !== 32) throw new Error("The data key must be 32 bytes");
  const dataKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
  raw.fill(0);
  return { dataKey, aadPrefix: typeof payload.aadPrefix === "string" ? payload.aadPrefix : "" };
}

/** Opens one stored record {v, kid, enc}: AES-256-GCM with AAD = aadPrefix + document id. Returns the parsed JSON. */
export async function openRecord(dataKey, aadPrefix, documentId, stored) {
  const { iv, data } = envelope(stored.enc);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aadPrefix + documentId) }, dataKey, data);
  return JSON.parse(dec.decode(plain));
}

// ---------- showing records ----------

const DAY_MIN = 946684800; // 2000-01-01
const DAY_MAX = 4102444800; // 2100-01-01
const DATE_FIELD = /(date|time|day|due|start|end|^at$|At$|_at$)/i;

/** A plain object: not an array, a date or a regular expression. */
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof RegExp);

/** Sets a key as the object's own field, even "__proto__". */
function put(o, k, v) {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  return o;
}

/** Flattens nested objects into "a.b" paths (arrays and dates stay as values). */
export function flatten(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj ?? {})) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (isPlain(v)) flatten(v, path, out);
    else put(out, path, v);
  }
  return out;
}

/** A top-level text field with a few repeating values ("kind", "type"...), to group records by. */
export function groupField(values) {
  if (!values.length) return null;
  const counts = new Map();
  for (const v of values) {
    for (const [k, x] of Object.entries(v)) {
      if (typeof x !== "string") continue;
      const c = counts.get(k) ?? new Set();
      c.add(x);
      counts.set(k, c);
    }
  }
  const candidates = [...counts.entries()]
    .filter(([k, set]) => set.size <= 40 && values.filter((v) => typeof v[k] === "string").length >= values.length * 0.9 && (set.size > 1 || values.length > 1))
    .filter(([k]) => k !== "id");
  const preferred = ["kind", "type", "k"];
  candidates.sort((a, b) => (preferred.indexOf(a[0]) + 1 || 99) - (preferred.indexOf(b[0]) + 1 || 99) || a[1].size - b[1].size);
  return candidates[0]?.[0] ?? null;
}

export function formatValue(path, v) {
  if (v === null || v === undefined) return "—";
  if (typeof v === "number" && Number.isFinite(v) && v >= DAY_MIN && v <= DAY_MAX && DATE_FIELD.test(path.split(".").pop())) {
    return new Date(v * 1000).toLocaleString();
  }
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") return v;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "Invalid date" : v.toLocaleString();
  if (v instanceof RegExp) return String(v);
  return JSON.stringify(v);
}

// ---------- queries, like the MongoDB shell, run in this page over the decrypted records ----------

export class QueryError extends Error {}

const fail = (message) => { throw new QueryError(message); };

/** Reads JavaScript-style values: { a: 1, "b": 'x' }, [..], /regex/i, ISODate("..."), new Date(..), trailing commas. */
class Reader {
  constructor(text) {
    this.s = text;
    this.i = 0;
  }

  fail(message) {
    fail(`${message} (at character ${Math.min(this.i, this.s.length) + 1})`);
  }

  space() {
    for (;;) {
      const c = this.s[this.i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.i++;
      else if (this.s.startsWith("//", this.i)) {
        const n = this.s.indexOf("\n", this.i);
        this.i = n < 0 ? this.s.length : n;
      } else if (this.s.startsWith("/*", this.i)) {
        const n = this.s.indexOf("*/", this.i + 2);
        if (n < 0) this.fail("A comment isn't closed");
        this.i = n + 2;
      } else return;
    }
  }

  peek() {
    this.space();
    return this.s[this.i];
  }

  eat(ch) {
    if (this.peek() !== ch) return false;
    this.i++;
    return true;
  }

  expect(ch) {
    if (!this.eat(ch)) this.fail(this.i >= this.s.length ? `Missing ${ch}` : `Expected ${ch}`);
  }

  ident() {
    this.space();
    const m = /^[A-Za-z_$][\w$]*/.exec(this.s.slice(this.i));
    if (!m) return null;
    this.i += m[0].length;
    return m[0];
  }

  done() {
    this.space();
    return this.i >= this.s.length;
  }

  /** ( value, value, ... ) */
  args() {
    this.expect("(");
    const out = [];
    while (!this.eat(")")) {
      out.push(this.value());
      if (!this.eat(",")) {
        this.expect(")");
        break;
      }
    }
    return out;
  }

  value() {
    const c = this.peek();
    if (c === "{") return this.object();
    if (c === "[") return this.array();
    if (c === '"' || c === "'") return this.string();
    if (c === "/") return this.regex();
    if (c !== undefined && /[0-9.+-]/.test(c)) return this.number();
    const start = this.i;
    const word = this.ident();
    switch (word) {
      case "true": return true;
      case "false": return false;
      case "null": case "undefined": return null;
      case "Infinity": return Infinity;
      case "NaN": return NaN;
      case "new": {
        const name = this.ident();
        if (name !== "Date" && name !== "ISODate") this.fail("Only new Date(...) is supported");
        return this.date(this.args());
      }
      case "ISODate": case "Date": return this.date(this.args());
      case "ObjectId": case "UUID": {
        const [id] = this.args();
        if (typeof id !== "string") this.fail(`${word}() takes text`);
        return id;
      }
      case "NumberInt": case "NumberLong": case "NumberDecimal": case "Int32": case "Long": case "Double": case "Decimal128": {
        const n = Number(this.args()[0]);
        if (Number.isNaN(n)) this.fail(`${word}() takes a number`);
        return n;
      }
      case null:
        this.fail(c === undefined ? "Missing a value" : `Unexpected ${c}`);
        break;
      default:
        this.i = start;
        this.fail(`Unknown name ${word}. Put text in quotes`);
    }
  }

  date(args) {
    if (!args.length) return new Date();
    const d = typeof args[0] === "number" ? new Date(args[0]) : typeof args[0] === "string" ? new Date(args[0]) : null;
    if (!d || Number.isNaN(d.getTime())) this.fail(`Not a date: ${JSON.stringify(args[0])}`);
    return d;
  }

  object() {
    this.expect("{");
    const entries = [];
    while (!this.eat("}")) {
      const c = this.peek();
      let key;
      if (c === '"' || c === "'") key = this.string();
      else if (c !== undefined && /[0-9]/.test(c)) key = String(this.number());
      else key = this.ident() ?? this.fail(c === undefined ? "Missing }" : "Expected a field name");
      this.expect(":");
      entries.push([key, this.value()]);
      if (!this.eat(",")) {
        this.expect("}");
        break;
      }
    }
    return Object.fromEntries(entries); // own fields, even for "__proto__"
  }

  array() {
    this.expect("[");
    const out = [];
    while (!this.eat("]")) {
      out.push(this.value());
      if (!this.eat(",")) {
        this.expect("]");
        break;
      }
    }
    return out;
  }

  string() {
    const quote = this.s[this.i++];
    let out = "";
    for (;;) {
      if (this.i >= this.s.length) this.fail("Text isn't closed");
      const c = this.s[this.i++];
      if (c === quote) return out;
      if (c === "\n") this.fail("Text isn't closed");
      if (c !== "\\") {
        out += c;
        continue;
      }
      const e = this.s[this.i++];
      const simple = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" };
      if (e in simple) out += simple[e];
      else if (e === "u" || e === "x") {
        const m = e === "x" ? /^[0-9a-fA-F]{2}/.exec(this.s.slice(this.i)) : /^(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]{1,6}\})/.exec(this.s.slice(this.i));
        if (!m) this.fail("Bad escape in text");
        this.i += m[0].length;
        out += String.fromCodePoint(parseInt(m[0].replace(/[{}]/g, ""), 16));
      } else if (e !== undefined) out += e;
    }
  }

  regex() {
    const start = ++this.i;
    let inClass = false;
    for (;;) {
      const c = this.s[this.i];
      if (c === undefined || c === "\n") this.fail("A /regular expression/ isn't closed");
      if (c === "\\") this.i += 2;
      else {
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
        this.i++;
      }
    }
    const body = this.s.slice(start, this.i++);
    const flags = /^[a-z]*/.exec(this.s.slice(this.i))[0];
    this.i += flags.length;
    try {
      return new RegExp(body, flags);
    } catch (err) {
      return this.fail(`Bad regular expression: ${err.message}`);
    }
  }

  number() {
    const m = /^[+-]?(?:Infinity|0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(this.s.slice(this.i));
    if (!m) this.fail("Expected a number");
    this.i += m[0].length;
    return Number(m[0]);
  }
}

const METHODS = new Set(["find", "findOne", "aggregate", "countDocuments", "count", "distinct", "estimatedDocumentCount"]);
const CURSOR = new Set(["sort", "limit", "skip", "count", "toArray", "pretty", "projection", "itcount", "size"]);

/**
 * Parses a query like the MongoDB shell's: db.<collection>.find(...).sort(...).limit(...), aggregate([...]),
 * countDocuments(...), distinct(...), or show collections. Without "db.<collection>." it runs over every collection.
 */
export function parseQuery(text) {
  const src = String(text ?? "").trim();
  if (!src) fail("Type a query first");
  if (/^show\s+(collections|tables)\s*;?$/i.test(src)) return { kind: "collections" };
  const r = new Reader(src);
  let collection = null;
  let method = r.ident();
  if (method === "db") {
    if (r.eat("[")) {
      collection = r.peek() === '"' || r.peek() === "'" ? r.string() : r.fail("Expected a collection name in quotes");
      r.expect("]");
    } else {
      r.expect(".");
      const name = r.ident() ?? r.fail("Expected a collection name");
      if (name === "getCollectionNames") {
        r.args();
        r.eat(";");
        if (!r.done()) r.fail("Unexpected text after the query");
        return { kind: "collections" };
      }
      if (name === "getCollection") {
        const [n] = r.args();
        if (typeof n !== "string") r.fail("getCollection() takes the collection's name");
        collection = n;
      } else collection = name;
    }
    r.expect(".");
    method = r.ident();
  }
  if (!method || !METHODS.has(method)) {
    r.fail(method ? `Unknown command ${method}(). Try find, findOne, aggregate, countDocuments or distinct` : "Start with find(, aggregate(, countDocuments(, distinct( or db.<collection>.");
  }
  const args = r.args();
  const chain = [];
  while (r.eat(".")) {
    const name = r.ident();
    if (!name || !CURSOR.has(name)) r.fail(`Unknown cursor method ${name ?? ""}(). Try sort, limit, skip or count`);
    if (method !== "find") r.fail(`.${name}() only follows find()`);
    chain.push({ name, args: r.args() });
  }
  r.eat(";");
  if (!r.done()) r.fail("Unexpected text after the query");
  return { kind: "query", collection, method, args, chain };
}

// ---------- reading fields ----------

/** The value at "a.b.c". Through an array, the values of each element (like MongoDB's "$a.b"). */
export function getPath(v, path) {
  const parts = typeof path === "string" ? path.split(".") : path;
  for (let i = 0; i < parts.length; i++) {
    if (Array.isArray(v)) {
      if (/^\d+$/.test(parts[i])) {
        v = v[Number(parts[i])];
        continue;
      }
      const rest = parts.slice(i);
      return v.map((x) => getPath(x, rest)).filter((x) => x !== undefined);
    }
    if (!isPlain(v) || !Object.hasOwn(v, parts[i])) return undefined;
    v = v[parts[i]];
  }
  return v;
}

/** Every value a filter on this path looks at: the value, each element of an array, through arrays of objects. */
function candidates(v, parts, out = []) {
  if (!parts.length) {
    out.push(v);
    if (Array.isArray(v)) out.push(...v);
    return out;
  }
  if (Array.isArray(v)) {
    if (/^\d+$/.test(parts[0])) candidates(v[Number(parts[0])], parts.slice(1), out);
    const objects = v.filter(isPlain);
    for (const x of objects) candidates(x, parts, out);
    if (!objects.length && !/^\d+$/.test(parts[0])) out.push(undefined);
    return out;
  }
  if (isPlain(v) && Object.hasOwn(v, parts[0])) return candidates(v[parts[0]], parts.slice(1), out);
  out.push(undefined);
  return out;
}

function setPath(o, path, value) {
  const parts = path.split(".");
  let cur = o;
  for (const p of parts.slice(0, -1)) {
    if (!isPlain(cur[p]) || !Object.hasOwn(cur, p)) put(cur, p, {});
    cur = cur[p];
  }
  put(cur, parts[parts.length - 1], value);
}

function unsetPath(o, path) {
  const parts = path.split(".");
  let cur = o;
  for (const p of parts.slice(0, -1)) {
    if (!isPlain(cur) || !Object.hasOwn(cur, p)) return;
    cur = cur[p];
  }
  if (isPlain(cur)) delete cur[parts[parts.length - 1]];
}

function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (isPlain(v)) {
    const out = {};
    for (const [k, x] of Object.entries(v)) put(out, k, clone(x));
    return out;
  }
  return v;
}

// ---------- comparing ----------

/** A number read as a time: seconds since 1970 when it's small enough to be, otherwise milliseconds. */
const asMs = (n) => (Math.abs(n) < 1e11 ? n * 1000 : n);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+)?(Z|[+-]\d{2}:?\d{2})?$/;

/** Orders two values of the same kind; null when they can't be compared (a filter then doesn't match). Dates also compare with times stored as numbers or ISO text. */
function compare(a, b) {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  const time = (x) => (x instanceof Date ? x.getTime() : typeof x === "number" ? asMs(x) : typeof x === "string" && ISO_DATE.test(x) ? new Date(x).getTime() : NaN);
  if (a instanceof Date || b instanceof Date) {
    const d = time(a) - time(b);
    return Number.isNaN(d) ? null : d;
  }
  return null;
}

const RANK = (v) => (v === null || v === undefined ? 1 : typeof v === "number" ? 2 : typeof v === "string" ? 3 : isPlain(v) ? 4 : Array.isArray(v) ? 5 : typeof v === "boolean" ? 7 : v instanceof Date ? 8 : 9);

/** A total order for sorting, like MongoDB's: missing and null, numbers, text, objects, arrays, booleans, dates. */
export function sortCompare(a, b) {
  const ra = RANK(a), rb = RANK(b);
  if (ra !== rb) return ra - rb;
  if (ra === 1) return 0;
  if (ra === 4 || ra === 5 || ra === 9) {
    const x = JSON.stringify(a), y = JSON.stringify(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return compare(a, b) ?? 0;
}

function equal(a, b) {
  if (a === b) return true;
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if (a instanceof Date || b instanceof Date) return compare(a, b) === 0;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  if (isPlain(a) && isPlain(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && equal(a[k], b[k]));
  }
  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
  return false;
}

/** Whether one of the values matches: a regular expression matches text, null matches a missing field. */
function equalsAny(values, wanted) {
  if (wanted instanceof RegExp) return values.some((v) => typeof v === "string" && regexTest(wanted, v));
  return values.some((v) => equal(v, wanted));
}

function regexTest(re, s) {
  re.lastIndex = 0;
  return re.test(s);
}

// ---------- filters ----------

const isOperators = (v) => isPlain(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => k.startsWith("$"));

/** Whether a document matches a MongoDB filter. */
export function matches(doc, filter) {
  if (filter === undefined || filter === null) return true;
  if (!isPlain(filter)) fail("A filter is an object, like { amount: { $gt: 10 } }");
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$and" || key === "$or" || key === "$nor") {
      if (!Array.isArray(cond) || !cond.length) fail(`${key} takes a list of filters`);
      const hits = cond.map((c) => matches(doc, c));
      if (key === "$and" && !hits.every(Boolean)) return false;
      if (key === "$or" && !hits.some(Boolean)) return false;
      if (key === "$nor" && hits.some(Boolean)) return false;
    } else if (key === "$expr") {
      if (!truthy(evaluate(cond, doc))) return false;
    } else if (key === "$comment") {
      continue;
    } else if (key.startsWith("$")) {
      fail(`Unsupported filter ${key}`);
    } else if (!test(candidates(doc, key.split(".")), cond)) {
      return false;
    }
  }
  return true;
}

function test(values, cond) {
  if (!isOperators(cond)) {
    if (isPlain(cond) && Object.keys(cond).some((k) => k.startsWith("$"))) fail("Don't mix $operators and field names in one object");
    return equalsAny(values, cond);
  }
  const defined = values.filter((v) => v !== undefined);
  for (const [op, arg] of Object.entries(cond)) {
    let ok;
    switch (op) {
      case "$eq": ok = equalsAny(values, arg); break;
      case "$ne": ok = !equalsAny(values, arg); break;
      case "$gt": ok = defined.some((v) => compare(v, arg) > 0); break;
      case "$gte": ok = defined.some((v) => compare(v, arg) >= 0); break;
      case "$lt": ok = defined.some((v) => compare(v, arg) < 0); break;
      case "$lte": ok = defined.some((v) => compare(v, arg) <= 0); break;
      case "$in":
        if (!Array.isArray(arg)) fail("$in takes a list");
        ok = arg.some((a) => equalsAny(values, a));
        break;
      case "$nin":
        if (!Array.isArray(arg)) fail("$nin takes a list");
        ok = !arg.some((a) => equalsAny(values, a));
        break;
      case "$exists": ok = truthy(arg) ? defined.length > 0 : defined.length === 0; break;
      case "$regex": {
        let re;
        try {
          re = arg instanceof RegExp ? new RegExp(arg.source, cond.$options ?? arg.flags) : new RegExp(String(arg), cond.$options ?? "");
        } catch (err) {
          fail(`Bad regular expression: ${err.message}`);
        }
        ok = equalsAny(values, re);
        break;
      }
      case "$options": ok = true; break;
      case "$not":
        if (!(arg instanceof RegExp) && !isOperators(arg)) fail("$not takes an operator object or a /regular expression/");
        ok = !test(values, arg);
        break;
      case "$size": ok = defined.some((v) => Array.isArray(v) && v.length === arg); break;
      case "$all":
        if (!Array.isArray(arg)) fail("$all takes a list");
        ok = arg.length > 0 && arg.every((a) => equalsAny(values, a));
        break;
      case "$elemMatch":
        ok = defined.some((v) => Array.isArray(v) && v.some((x) => (isOperators(arg) ? test([x], arg) : isPlain(x) && matches(x, arg))));
        break;
      case "$type": ok = defined.some((v) => typeName(v) === arg || (arg === "number" && typeof v === "number")); break;
      default: fail(`Unsupported operator ${op}`);
    }
    if (!ok) return false;
  }
  return true;
}

const typeName = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : v instanceof Date ? "date" : v instanceof RegExp ? "regex" : typeof v === "number" ? (Number.isInteger(v) ? "int" : "double") : typeof v === "boolean" ? "bool" : typeof v === "string" ? "string" : "object");

// ---------- expressions ($project, $group, $addFields...) ----------

const truthy = (v) => !(v === false || v === null || v === undefined || v === 0);
const num = (v) => (typeof v === "number" ? v : null);

function toDate(v) {
  if (v instanceof Date) return v;
  if (typeof v === "number") return new Date(asMs(v));
  if (typeof v === "string") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** Year, month... of a date, in UTC like MongoDB, or in a time zone such as "Europe/London". */
function dateParts(d, timezone) {
  if (!timezone || timezone === "UTC" || timezone === "Z") {
    return { Y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), H: d.getUTCHours(), M: d.getUTCMinutes(), S: d.getUTCSeconds(), L: d.getUTCMilliseconds(), w: d.getUTCDay() + 1 };
  }
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", weekday: "short",
    }).formatToParts(d);
  } catch {
    fail(`Unknown time zone ${JSON.stringify(timezone)}`);
  }
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return { Y: Number(p.year), m: Number(p.month), d: Number(p.day), H: Number(p.hour), M: Number(p.minute), S: Number(p.second), L: d.getUTCMilliseconds(), w: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) + 1 };
}

function datePart(arg, doc, part) {
  const spec = isPlain(arg) && "date" in arg ? arg : { date: arg };
  const d = toDate(evaluate(spec.date, doc));
  return d ? dateParts(d, evaluate(spec.timezone, doc))[part] : null;
}

function dateToString(arg, doc) {
  if (!isPlain(arg) || !("date" in arg)) fail('$dateToString takes { date: "$field", format: "%Y-%m-%d" }');
  const d = toDate(evaluate(arg.date, doc));
  if (!d) return arg.onNull !== undefined ? evaluate(arg.onNull, doc) : null;
  const format = arg.format ?? "%Y-%m-%dT%H:%M:%S.%LZ";
  const p = dateParts(d, evaluate(arg.timezone, doc));
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return format.replace(/%(.)/g, (_, c) => {
    switch (c) {
      case "Y": return String(p.Y);
      case "m": return pad(p.m);
      case "d": return pad(p.d);
      case "H": return pad(p.H);
      case "M": return pad(p.M);
      case "S": return pad(p.S);
      case "L": return pad(p.L, 3);
      case "u": return String(p.w === 1 ? 7 : p.w - 1);
      case "%": return "%";
      default: return fail(`$dateToString doesn't know %${c}`);
    }
  });
}

function numbersOf(values) {
  const list = values.length === 1 && Array.isArray(values[0]) ? values[0] : values;
  return list.filter((v) => typeof v === "number");
}

const EXPRESSIONS = {
  $add: (a) => {
    const date = a.find((v) => v instanceof Date);
    if (a.some((v) => v === null || v === undefined)) return null;
    const sum = a.reduce((s, v) => s + (v instanceof Date ? 0 : Number(v)), 0);
    return date ? new Date(date.getTime() + sum) : sum;
  },
  $subtract: ([x, y]) => {
    if (x === null || x === undefined || y === null || y === undefined) return null;
    if (x instanceof Date && y instanceof Date) return x - y;
    if (x instanceof Date) return new Date(x.getTime() - y);
    return x - y;
  },
  $multiply: (a) => (a.some((v) => num(v) === null) ? null : a.reduce((s, v) => s * v, 1)),
  $divide: ([x, y]) => (num(x) === null || num(y) === null ? null : y === 0 ? fail("$divide: can't divide by zero") : x / y),
  $mod: ([x, y]) => (num(x) === null || num(y) === null ? null : x % y),
  $abs: ([x]) => (num(x) === null ? null : Math.abs(x)),
  $floor: ([x]) => (num(x) === null ? null : Math.floor(x)),
  $ceil: ([x]) => (num(x) === null ? null : Math.ceil(x)),
  $trunc: ([x]) => (num(x) === null ? null : Math.trunc(x)),
  $round: ([x, places = 0]) => (num(x) === null ? null : Math.round(x * 10 ** places) / 10 ** places),
  $sum: (a) => numbersOf(a).reduce((s, v) => s + v, 0),
  $avg: (a) => {
    const n = numbersOf(a);
    return n.length ? n.reduce((s, v) => s + v, 0) / n.length : null;
  },
  $min: (a) => (a.length === 1 && Array.isArray(a[0]) ? a[0] : a).filter((v) => v !== null && v !== undefined).reduce((m, v) => (m === null || sortCompare(v, m) < 0 ? v : m), null),
  $max: (a) => (a.length === 1 && Array.isArray(a[0]) ? a[0] : a).filter((v) => v !== null && v !== undefined).reduce((m, v) => (m === null || sortCompare(v, m) > 0 ? v : m), null),
  $concat: (a) => (a.some((v) => v === null || v === undefined) ? null : a.map(String).join("")),
  $toLower: ([s]) => (s === null || s === undefined ? "" : String(s).toLowerCase()),
  $toUpper: ([s]) => (s === null || s === undefined ? "" : String(s).toUpperCase()),
  $toString: ([v]) => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v)),
  $toDouble: ([v]) => (v === null || v === undefined ? null : Number(v)),
  $toInt: ([v]) => (v === null || v === undefined ? null : Math.trunc(Number(v))),
  $toDate: ([v]) => toDate(v),
  $strLenCP: ([s]) => [...String(s ?? "")].length,
  $substrCP: ([s, start, len]) => [...String(s ?? "")].slice(start, start + len).join(""),
  $split: ([s, by]) => (s === null || s === undefined ? null : String(s).split(String(by))),
  $eq: ([x, y]) => sortCompare(x, y) === 0,
  $ne: ([x, y]) => sortCompare(x, y) !== 0,
  $gt: ([x, y]) => sortCompare(x, y) > 0,
  $gte: ([x, y]) => sortCompare(x, y) >= 0,
  $lt: ([x, y]) => sortCompare(x, y) < 0,
  $lte: ([x, y]) => sortCompare(x, y) <= 0,
  $and: (a) => a.every(truthy),
  $or: (a) => a.some(truthy),
  $not: ([v]) => !truthy(v),
  $in: ([x, list]) => (Array.isArray(list) ? list.some((v) => equal(v, x)) : fail("$in takes [value, list]")),
  $size: ([a]) => (Array.isArray(a) ? a.length : fail("$size takes a list")),
  $arrayElemAt: ([a, i]) => (Array.isArray(a) ? a[i < 0 ? a.length + i : i] ?? null : null),
  $first: ([a]) => (Array.isArray(a) ? a[0] ?? null : null),
  $last: ([a]) => (Array.isArray(a) ? a[a.length - 1] ?? null : null),
  $ifNull: (a) => a.find((v) => v !== null && v !== undefined) ?? null,
  $type: ([v]) => (v === undefined ? "missing" : typeName(v)),
};

/** Evaluates an aggregation expression: "$field", { $op: ... }, { field: expression }, or a plain value. */
export function evaluate(e, doc) {
  if (typeof e === "string" && e.startsWith("$$")) {
    const [name, ...rest] = e.slice(2).split(".");
    if (name !== "ROOT" && name !== "CURRENT") fail(`Unknown variable $$${name}`);
    return rest.length ? getPath(doc, rest) : doc;
  }
  if (typeof e === "string" && e.startsWith("$")) return getPath(doc, e.slice(1));
  if (Array.isArray(e)) return e.map((x) => evaluate(x, doc));
  if (!isPlain(e)) return e;
  const keys = Object.keys(e);
  if (keys.length === 1 && keys[0].startsWith("$")) {
    const [op] = keys;
    const arg = e[op];
    switch (op) {
      case "$literal": return arg;
      case "$cond": {
        const [cond, then, otherwise] = Array.isArray(arg) ? arg : [arg?.if, arg?.then, arg?.else];
        return truthy(evaluate(cond, doc)) ? evaluate(then, doc) : evaluate(otherwise, doc);
      }
      case "$dateToString": return dateToString(arg, doc);
      case "$year": return datePart(arg, doc, "Y");
      case "$month": return datePart(arg, doc, "m");
      case "$dayOfMonth": return datePart(arg, doc, "d");
      case "$hour": return datePart(arg, doc, "H");
      case "$minute": return datePart(arg, doc, "M");
      case "$second": return datePart(arg, doc, "S");
      case "$dayOfWeek": return datePart(arg, doc, "w");
      default: {
        const fn = EXPRESSIONS[op] ?? fail(`Unsupported expression ${op}`);
        return fn(Array.isArray(arg) ? arg.map((x) => evaluate(x, doc)) : [evaluate(arg, doc)]);
      }
    }
  }
  if (keys.some((k) => k.startsWith("$"))) fail(`Unsupported expression ${keys.find((k) => k.startsWith("$"))}`);
  const out = {};
  for (const k of keys) {
    const v = evaluate(e[k], doc);
    if (v !== undefined) put(out, k, v);
  }
  return out;
}

// ---------- projection, sort, group ----------

/** A find() projection or $project stage: { a: 1, "b.c": 1 }, { a: 0 }, or { total: { $add: [...] } }. */
export function project(doc, spec) {
  if (!isPlain(spec)) fail("A projection is an object, like { amount: 1, note: 1 }");
  const off = (v) => v === 0 || v === false;
  const entries = Object.entries(spec);
  const leaveOut = entries.filter(([k, v]) => off(v) && k !== "_id");
  const keep = entries.filter(([, v]) => !off(v));
  if (leaveOut.length && keep.length) fail("A projection can't both include and leave out fields (except _id)");
  if (!keep.length) {
    const out = clone(doc);
    for (const [k] of entries) unsetPath(out, k);
    return out;
  }
  const out = {};
  if (!("_id" in spec) && doc._id !== undefined) put(out, "_id", doc._id);
  for (const [k, v] of keep) {
    const value = v === 1 || v === true ? getPath(doc, k) : evaluate(v, doc);
    if (value !== undefined) setPath(out, k, clone(value));
  }
  return out;
}

function sortBy(docs, spec) {
  if (!isPlain(spec) || !Object.keys(spec).length) fail("sort takes an object, like { date: -1 }");
  const keys = Object.entries(spec).map(([k, v]) => {
    if (v !== 1 && v !== -1) fail(`Sort ${k} by 1 (up) or -1 (down)`);
    return [k, v];
  });
  return docs
    .map((d, i) => ({ d, i }))
    .sort((a, b) => {
      for (const [k, dir] of keys) {
        const c = sortCompare(getPath(a.d, k), getPath(b.d, k));
        if (c) return c * dir;
      }
      return a.i - b.i;
    })
    .map((x) => x.d);
}

/** A stable text form of a value, for grouping and de-duplicating. */
const keyOf = (v) => JSON.stringify(v === undefined ? null : v, (_, x) => (x instanceof RegExp ? String(x) : x));

function group(docs, spec) {
  if (!isPlain(spec) || !("_id" in spec)) fail('$group needs an _id, like { _id: "$category" } (or null for one group)');
  const fields = Object.entries(spec).filter(([k]) => k !== "_id");
  for (const [k, acc] of fields) {
    if (!isPlain(acc) || Object.keys(acc).length !== 1) fail(`$group field ${k} takes one accumulator, like { $sum: "$amount" }`);
  }
  const groups = new Map();
  for (const d of docs) {
    const id = evaluate(spec._id, d) ?? null;
    const key = keyOf(id);
    if (!groups.has(key)) groups.set(key, { id, docs: [] });
    groups.get(key).docs.push(d);
  }
  return [...groups.values()].map(({ id, docs: members }) => {
    const out = { _id: id };
    for (const [k, acc] of fields) {
      const [op] = Object.keys(acc);
      const values = () => members.map((d) => evaluate(acc[op], d));
      let v;
      switch (op) {
        case "$sum": v = values().reduce((s, x) => s + (typeof x === "number" ? x : Array.isArray(x) ? numbersOf([x]).reduce((a, b) => a + b, 0) : 0), 0); break;
        case "$avg": v = EXPRESSIONS.$avg(values()); break;
        case "$min": v = EXPRESSIONS.$min(values()); break;
        case "$max": v = EXPRESSIONS.$max(values()); break;
        case "$first": v = values()[0] ?? null; break;
        case "$last": v = values().at(-1) ?? null; break;
        case "$push": v = values().filter((x) => x !== undefined); break;
        case "$addToSet": {
          const seen = new Map();
          for (const x of values()) if (x !== undefined) seen.set(keyOf(x), x);
          v = [...seen.values()];
          break;
        }
        case "$count": v = members.length; break;
        default: fail(`Unsupported accumulator ${op}. Try $sum, $avg, $min, $max, $count, $first, $last, $push or $addToSet`);
      }
      put(out, k, v);
    }
    return out;
  });
}

function count(n, what) {
  if (!Number.isInteger(n) || n < 0) fail(`${what} takes a whole number of 0 or more`);
  return n;
}

const STAGES = ["$match", "$group", "$sort", "$limit", "$skip", "$project", "$addFields", "$set", "$unset", "$unwind", "$count", "$sortByCount"];

export function aggregate(docs, pipeline) {
  if (!Array.isArray(pipeline)) fail("aggregate takes a list of stages, like aggregate([{ $match: {...} }, { $group: {...} }])");
  let out = docs;
  for (const stage of pipeline) {
    if (!isPlain(stage) || Object.keys(stage).length !== 1) fail("Each stage is an object with one $stage, like { $match: {...} }");
    const [name] = Object.keys(stage);
    const arg = stage[name];
    switch (name) {
      case "$match": out = out.filter((d) => matches(d, arg)); break;
      case "$group": out = group(out, arg); break;
      case "$sort": out = sortBy(out, arg); break;
      case "$limit": out = out.slice(0, count(arg, "$limit")); break;
      case "$skip": out = out.slice(count(arg, "$skip")); break;
      case "$project": out = out.map((d) => project(d, arg)); break;
      case "$addFields": case "$set":
        if (!isPlain(arg)) fail(`${name} takes an object of new fields`);
        out = out.map((d) => {
          const copy = clone(d);
          for (const [k, e] of Object.entries(arg)) setPath(copy, k, evaluate(e, d));
          return copy;
        });
        break;
      case "$unset": {
        const fields = Array.isArray(arg) ? arg : [arg];
        out = out.map((d) => project(d, Object.fromEntries(fields.map((f) => [f, 0]))));
        break;
      }
      case "$unwind": {
        const spec = typeof arg === "string" ? { path: arg } : arg;
        if (!isPlain(spec) || typeof spec.path !== "string" || !spec.path.startsWith("$")) fail('$unwind takes a field, like "$items"');
        const path = spec.path.slice(1);
        out = out.flatMap((d) => {
          const v = getPath(d, path);
          if (Array.isArray(v) && v.length) return v.map((x) => { const c = clone(d); setPath(c, path, x); return c; });
          if (v !== undefined && v !== null && !Array.isArray(v)) return [d];
          return spec.preserveNullAndEmptyArrays ? [d] : [];
        });
        break;
      }
      case "$count":
        if (typeof arg !== "string" || !arg || arg.startsWith("$")) fail('$count takes the name of the result field, like { $count: "total" }');
        out = [put({}, arg, out.length)];
        break;
      case "$sortByCount":
        out = sortBy(group(out, { _id: arg, count: { $sum: 1 } }), { count: -1 });
        break;
      default:
        fail(`Unsupported stage ${name}. This viewer runs ${STAGES.join(", ")}`);
    }
  }
  return out;
}

/**
 * Runs a parsed query over documents ({ _id, _collection, ...fields }). Returns { rows } (documents to show
 * as a table) or { value } (a number), and { note } when something is worth saying.
 */
export function runQuery(q, allDocs) {
  if (q.kind === "collections") {
    const counts = new Map();
    for (const d of allDocs) counts.set(d._collection, (counts.get(d._collection) ?? 0) + 1);
    return { rows: [...counts].sort((a, b) => sortCompare(a[0], b[0])).map(([name, n]) => ({ collection: name, documents: n })) };
  }
  const docs = q.collection === null ? allDocs : allDocs.filter((d) => d._collection === q.collection);
  const note = q.collection !== null && !docs.length ? `No collection named ${q.collection}. Run show collections to list them.` : undefined;
  const [first, second] = q.args;
  switch (q.method) {
    case "find": {
      if (second !== undefined && !isPlain(second)) fail("find's second argument is a projection, like { amount: 1 }");
      let out = docs.filter((d) => matches(d, first));
      const opts = { sort: null, skip: 0, limit: 0, projection: second };
      for (const { name, args } of q.chain) {
        if (name === "sort") opts.sort = args[0];
        else if (name === "skip") opts.skip = count(args[0], "skip");
        else if (name === "limit") opts.limit = count(Math.abs(args[0] ?? 0), "limit");
        else if (name === "projection") opts.projection = args[0];
        else if (name === "count" || name === "itcount" || name === "size") {
          if (name !== "count") {
            out = out.slice(opts.skip, opts.limit ? opts.skip + opts.limit : undefined);
          }
          return { value: out.length, label: "count", note };
        }
      }
      if (opts.sort) out = sortBy(out, opts.sort);
      out = out.slice(opts.skip, opts.limit ? opts.skip + opts.limit : undefined);
      if (opts.projection) out = out.map((d) => project(d, opts.projection));
      return { rows: out, note };
    }
    case "findOne": {
      const hit = docs.find((d) => matches(d, first));
      return { rows: hit ? [second ? project(hit, second) : hit] : [], note };
    }
    case "countDocuments": case "count":
      return { value: docs.filter((d) => matches(d, first)).length, label: "count", note };
    case "estimatedDocumentCount":
      return { value: docs.length, label: "count", note };
    case "distinct": {
      if (typeof first !== "string") fail('distinct takes a field name, like distinct("category")');
      const seen = new Map();
      for (const d of docs.filter((x) => matches(x, second))) {
        const v = getPath(d, first);
        for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined) seen.set(keyOf(x), x);
      }
      return { rows: [...seen.values()].sort(sortCompare).map((value) => ({ [first]: value })), note };
    }
    case "aggregate":
      return { rows: aggregate(docs, first), note };
    default:
      return fail(`Unknown command ${q.method}`);
  }
}

/** The documents queries run over: each record's own fields, plus _id, _collection and _updatedAt. */
export function queryDocuments(records) {
  const out = [];
  for (const r of records) {
    if (!r.value || r.error === "locked") continue;
    const doc = { _id: r.id };
    if (isPlain(r.value)) {
      for (const [k, v] of Object.entries(r.value)) if (k !== "_id") put(doc, k, v);
    } else {
      doc.value = r.value;
    }
    doc._collection = r.collection;
    doc._updatedAt = new Date(r.updatedAt);
    out.push(doc);
  }
  return out;
}

/** The columns of a result: every flattened field, in the order first seen, with _collection and _updatedAt last. */
export function resultColumns(flatRows) {
  const columns = [];
  const seen = new Set();
  for (const f of flatRows) for (const k of Object.keys(f)) if (!seen.has(k)) { seen.add(k); columns.push(k); }
  const last = ["_collection", "_updatedAt"].filter((k) => seen.has(k));
  return [...columns.filter((c) => !last.includes(c)), ...last];
}

/** CSV (RFC 4180) of the rows. Text that a spreadsheet would run as a formula starts with a ' instead. */
export function toCsv(columns, flatRows) {
  const cell = (v) => {
    let s;
    if (v === null || v === undefined) s = "";
    else if (v instanceof Date) s = Number.isNaN(v.getTime()) ? "" : v.toISOString();
    else if (typeof v === "string") s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
    else if (typeof v === "number" || typeof v === "boolean") s = String(v);
    else s = JSON.stringify(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map(cell), ...flatRows.map((f) => columns.map((c) => cell(f[c])))].map((r) => r.join(",")).join("\r\n") + "\r\n";
}

// ---------- the page ----------

const IDLE_MS = 15 * 60_000;
const POLL_MS = 2000;

const state = {
  appId: null, app: null, scope: "read",
  key: null, // { privateKey, publicRaw }: this link's key pair
  link: null, // POST .../links response
  dataKey: null, aadPrefix: "",
  grant: null,
  records: new Map(), // "collection/id" → { collection, id, updatedAt, value | null, error }
  group: null, tab: null, search: "",
  selected: null, // "collection/id" of the record open in the detail panel
  browse: null, // { rows, columns } Browse shows
  mode: "browse", // or "query"
  result: null, // { columns, flat, ms, shown } of the last query
  timers: [],
  lastInput: Date.now(),
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), "X-Heaven-Idle": String(Date.now() - state.lastInput) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) {
    lock("You were logged out of Heaven.");
    show("signed-out");
    throw new Error(body.error ?? "Not logged in");
  }
  if (!res.ok) throw Object.assign(new Error(body.error ?? `HTTP ${res.status}`), { status: res.status, body });
  return body;
}

function show(view) {
  for (const v of ["loading", "signed-out", "link", "data", "locked", "problem"]) $(`v-${v}`).hidden = v !== view;
}

function problem(message) {
  $("problem-text").textContent = message;
  show("problem");
}

function clearTimers() {
  for (const t of state.timers) clearInterval(t);
  state.timers = [];
}

const mmss = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

// ---------- step 1: ask for a link and show the QR code ----------

async function startLink() {
  lock(null);
  show("loading");
  state.key = await newBrowserKey();
  try {
    state.link = await api(`/api/apps/${state.appId}/links`, { method: "POST", body: { publicKey: toBase64Url(state.key.publicRaw) } });
  } catch (err) {
    if (err.status !== undefined) problem(err.message);
    return;
  }
  const code = await checkCode(state.key.publicRaw);
  $("qr").innerHTML = state.link.qr; // made by Heaven from this page's own public key
  $("check-code").textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
  $("link-id").textContent = state.link.display;
  $("link-expired").hidden = true;
  $("link-waiting").hidden = false;
  $("new-code").hidden = true;
  show("link");
  const expires = new Date(state.link.expiresAt).getTime();
  const total = Math.max(1, expires - Date.now());
  const tick = () => {
    $("link-countdown").textContent = mmss(expires - Date.now());
    $("link-bar").style.width = `${Math.max(0, Math.min(1, (expires - Date.now()) / total)) * 100}%`;
  };
  tick();
  state.timers.push(setInterval(tick, 1000));
  state.timers.push(setInterval(() => void poll(), POLL_MS));
}

async function poll() {
  if (!state.link) return;
  let s;
  try {
    s = await api(`/api/apps/${state.appId}/links/${state.link.linkId}`);
  } catch {
    return; // shown by api() when logged out; otherwise try again on the next tick
  }
  if (s.status === "waiting") return;
  clearTimers();
  if (s.status === "approved" && s.grant?.sealedKey) return unlock(s.grant);
  $("link-waiting").hidden = true;
  $("link-expired").hidden = false;
  $("link-expired-text").textContent = s.status === "denied" ? "The phone declined this request." : "This code expired.";
  $("new-code").hidden = false;
}

// ---------- step 2: open the sealed key, then read and decrypt ----------

async function unlock(grant) {
  show("loading");
  $("loading-text").textContent = "Unlocking…";
  try {
    const opened = await openSealedKey({
      privateKey: state.key.privateKey, linkId: state.link.linkId, app: state.app.name, scope: grant.scope,
      ephemeralPublicKey: grant.ephemeralPublicKey, sealedKey: grant.sealedKey,
    });
    state.dataKey = opened.dataKey;
    state.aadPrefix = opened.aadPrefix;
  } catch {
    await endLink();
    return problem("The phone's answer couldn't be opened in this browser. Try linking again.");
  }
  state.key = null; // the link's key pair isn't needed any more
  state.grant = grant;
  $("loading-text").textContent = "Decrypting…";
  try {
    await loadRecords();
  } catch (err) {
    if (err.status !== undefined) problem(err.message);
    return;
  }
  $("grant-by").textContent = grant.appUser.label ? `Unlocked by ${grant.appUser.label}` : "Unlocked on a phone";
  show("data");
  $("session").hidden = false;
  $("modes").hidden = false;
  render();
  setMode(state.mode);
  const ends = new Date(grant.expiresAt).getTime();
  const total = Math.max(1, ends - Date.now());
  const tick = () => {
    const left = ends - Date.now();
    const idleLeft = IDLE_MS - (Date.now() - state.lastInput);
    $("grant-countdown").textContent = mmss(Math.min(left, idleLeft));
    $("grant-bar").style.width = `${Math.max(0, Math.min(1, left / total, idleLeft / IDLE_MS)) * 100}%`;
    if (left <= 0) return lockAndShow("Its time is up.");
    if (idleLeft <= 0) return lockAndShow("Nothing happened for 15 minutes.");
  };
  tick();
  state.timers.push(setInterval(tick, 1000));
}

async function loadRecords() {
  const latest = new Map();
  let since = 0;
  for (;;) {
    const page = await api(`/api/apps/${state.appId}/links/${state.link.linkId}/documents?since=${since}&limit=500`);
    for (const d of page.changes) latest.set(`${d.collection}/${d.id}`, d);
    since = page.cursor;
    if (!page.more) break;
  }
  state.records.clear();
  for (const [k, d] of latest) {
    if (d.deleted) continue;
    const row = { collection: d.collection, id: d.id, updatedAt: d.updatedAt, value: null, error: null };
    if (d.data && typeof d.data.enc === "string") {
      try {
        row.value = await openRecord(state.dataKey, state.aadPrefix, d.id, d.data);
      } catch {
        row.error = "locked";
      }
    } else {
      row.value = d.data;
      row.error = "plain";
    }
    state.records.set(k, row);
  }
}

// ---------- step 3: show ----------

/** "firstDue" → "First due", "f.createdAt" → "Created", "colour_hex" → "Colour hex". */
export function humanize(path) {
  const last = String(path).split(".").pop().replace(/^_+/, "");
  const words = last
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/[_-]+/g, " ")
    .trim().split(/\s+/).filter(Boolean);
  if (words.length > 1 && /^at$/i.test(words[words.length - 1])) words.pop();
  if (!words.length) return String(path);
  const text = words.map((w) => (/^[A-Z0-9]+$/.test(w) && w.length > 1 ? w : w.toLowerCase())).join(" ");
  return text[0].toUpperCase() + text.slice(1);
}

/** "kind" → "Kinds"; a short or odd field name → "Groups". */
export function groupLabel(field) {
  if (!field) return "Collections";
  const h = humanize(field);
  return h.length < 3 || /s$/i.test(h) ? "Groups" : `${h}s`;
}

const HEX = /^#?([0-9a-f]{6}|[0-9a-f]{8})$/i;
const LOOKS_LIKE_ID = /^(?=.*\d)[0-9A-Za-z-]{20,}$/;
const isEmpty = (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);
const isDateValue = (c, v) => v instanceof Date || (typeof v === "number" && v >= DAY_MIN && v <= DAY_MAX && DATE_FIELD.test(String(c).split(".").pop()));

/** A table cell: short dates, right-aligned numbers, a swatch for colours, monospace for ids. */
function cell(c, v, first = false) {
  const td = (cls, html, title) => `<td${cls || first ? ` class="${[first ? "first" : "", cls].filter(Boolean).join(" ")}"` : ""}${title ? ` title="${esc(title)}"` : ""}>${html}</td>`;
  if (isEmpty(v)) return td("muted", "—");
  if (isDateValue(c, v)) {
    const d = v instanceof Date ? v : new Date(v * 1000);
    if (Number.isNaN(d.getTime())) return td("", "Invalid date");
    const opts = { day: "numeric", month: "short" };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
    if (d.getHours() || d.getMinutes()) Object.assign(opts, { hour: "numeric", minute: "2-digit" });
    return td("time", esc(d.toLocaleString(undefined, opts)), d.toLocaleString());
  }
  if (typeof v === "number") return td("num", esc(v.toLocaleString(undefined, { maximumFractionDigits: 6 })));
  if (typeof v === "string" && HEX.test(v)) return td("mono", `<span class="swatch" data-hex="${esc(v.replace("#", "").slice(0, 6))}"></span>${esc(v)}`);
  const text = formatValue(c, v);
  const mono = typeof v === "string" && (LOOKS_LIKE_ID.test(v) || /^[a-z][\w-]*(\.[a-z][\w-]*)+$/.test(v));
  return td(mono ? "mono" : "", esc(text), text.length > 30 ? text : "");
}

/** Colour swatches get their colour here: the page's CSP allows no inline style attributes. */
function paintSwatches(root) {
  for (const s of root.querySelectorAll(".swatch[data-hex]")) s.style.background = `#${s.dataset.hex}`;
}

/** Table headers: the common "f." of every column is left out; the full path is in the tooltip. */
function headerLabels(columns, keep = []) {
  const own = columns.filter((c) => !keep.includes(c));
  const parents = new Set(own.map((c) => (c.includes(".") ? c.split(".")[0] : "")));
  const prefix = own.length && parents.size === 1 && !parents.has("") ? `${[...parents][0]}.` : "";
  return { prefix, label: (c) => (prefix && c.startsWith(prefix) ? c.slice(prefix.length) : c) };
}

const NAME_FIELDS = ["name", "title", "label", "subject"];
const nameOf = (r) => {
  const f = flatten(r.value);
  const k = Object.keys(f).find((p) => NAME_FIELDS.includes(p.split(".").pop().toLowerCase()) && typeof f[p] === "string" && f[p]);
  return k ? f[k] : r.id;
};
const groupOf = (r) => (state.group ? String(r.value[state.group] ?? "other") : r.collection);

/** The rows Browse shows: the open group, searched, newest first, with the columns that have a value. */
function browseRows() {
  const opened = [...state.records.values()].filter((r) => r.value && r.error !== "locked");
  const inTab = opened.filter((r) => state.tab === "*" || groupOf(r) === state.tab);
  const all = inTab.map((r) => ({ r, f: flatten(r.value) }));
  const q = state.search.trim().toLowerCase();
  const rows = q ? all.filter(({ f }) => Object.values(f).some((v) => formatValue("", v).toLowerCase().includes(q))) : all;
  rows.sort((a, b) => String(b.r.updatedAt).localeCompare(String(a.r.updatedAt)));

  const skip = new Set(["id", state.group].filter(Boolean));
  const seen = [];
  for (const { f } of all.slice(0, 2000)) for (const k of Object.keys(f)) if (!skip.has(k) && !seen.includes(k)) seen.push(k);
  const columns = seen.filter((c) => all.some(({ f }) => !isEmpty(f[c])));
  const name = columns.find((c) => NAME_FIELDS.includes(c.split(".").pop().toLowerCase()));
  if (name) columns.splice(columns.indexOf(name), 1), columns.unshift(name);
  return { opened, rows, columns, hidden: seen.length - columns.length, name };
}

const BROWSE_ROWS = 500;

function render() {
  const records = [...state.records.values()];
  const failed = records.filter((r) => r.error === "locked").length;
  const plain = records.filter((r) => r.error === "plain").length;
  const opened = records.filter((r) => r.value && r.error !== "locked");
  state.group = groupField(opened.map((r) => r.value));
  const groups = new Map();
  for (const r of opened) groups.set(groupOf(r), (groups.get(groupOf(r)) ?? 0) + 1);
  const names = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  if (state.tab !== "*" && !groups.has(state.tab)) state.tab = names[0] ?? "*";

  $("side-label").textContent = groupLabel(state.group);
  const button = (n, c) => `<button type="button" role="tab" class="${n === "*" ? "all" : ""}${state.tab === n ? " active" : ""}" aria-selected="${state.tab === n}" data-tab="${esc(n)}"><span>${n === "*" ? "All" : esc(n)}</span><span class="count">${c.toLocaleString()}</span></button>`;
  $("tabs").innerHTML = button("*", opened.length) + (names.length ? "<hr />" : "") + names.map((n) => button(n, groups.get(n))).join("");

  const { rows, columns, hidden, name } = browseRows();
  const title = state.tab === "*" ? "All records" : state.tab;
  $("browse-title").textContent = title;
  $("browse-title").classList.toggle("all", state.tab === "*");
  $("search").placeholder = state.tab === "*" ? "Search" : `Search in ${state.tab}`;

  const notes = [`${rows.length.toLocaleString()} record${rows.length === 1 ? "" : "s"}`];
  if (hidden) notes.push(`${hidden} empty column${hidden === 1 ? "" : "s"} hidden`);
  if (failed) notes.push(`${failed.toLocaleString()} couldn't be opened with this key`);
  if (plain) notes.push(`${plain.toLocaleString()} not encrypted`);
  $("summary").textContent = notes.join(" · ");

  const labels = columns.map(humanize);
  const saved = labels.includes("Updated") ? "Saved" : "Updated";
  state.browse = { rows, columns };
  $("table").innerHTML = rows.length
    ? `<table class="clickable"><thead><tr>${columns.map((c, i) => `<th title="${esc(c)}"${rows.some(({ f }) => typeof f[c] === "number" && !isDateValue(c, f[c])) ? ` class="num"` : ""}>${esc(labels[i])}</th>`).join("")}<th>${saved}</th></tr></thead><tbody>${
      rows.slice(0, BROWSE_ROWS).map(({ r, f }) => {
        const key = `${r.collection}/${r.id}`;
        const cells = columns.map((c) => cell(c, f[c], c === name)).join("");
        return `<tr data-key="${esc(key)}"${state.selected === key ? ` class="selected"` : ""}>${cells}${cell("updatedAt", new Date(r.updatedAt))}</tr>`;
      }).join("")
    }</tbody></table>`
    : `<p class="empty">${state.search.trim() ? "Nothing matches." : "No records here."}</p>`;
  paintSwatches($("table"));
  $("table-note").textContent = rows.length > BROWSE_ROWS ? `Showing the ${BROWSE_ROWS} newest of ${rows.length.toLocaleString()}. Search to narrow it down, or export them all.` : "";
  $("export-browse").disabled = !rows.length;
  renderDetail();
}

/** The record picked in the table, field by field. */
function renderDetail() {
  const r = state.selected ? state.records.get(state.selected) : null;
  const shown = r && state.browse?.rows.some((x) => x.r === r);
  $("detail").hidden = !shown;
  if (!shown) {
    $("detail-list").replaceChildren();
    return;
  }
  $("detail-title").textContent = nameOf(r);
  const items = [];
  const add = (k, title, v) => {
    const dt = document.createElement("dt");
    dt.textContent = k;
    dt.title = title;
    const dd = document.createElement("dd");
    dd.textContent = isDateValue(title, v)
      ? (v instanceof Date ? v : new Date(v * 1000)).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })
      : formatValue(title, v);
    items.push(dt, dd);
  };
  const f = flatten(r.value);
  const keys = Object.keys(f).filter((k) => k !== state.group && k !== "id");
  const { label } = headerLabels(keys);
  for (const k of keys) add(label(k), k, f[k]);
  add("id", "id", r.id);
  add("saved", "When Heaven last stored it", new Date(r.updatedAt));
  $("detail-list").replaceChildren(...items);
}

async function copyJson() {
  const r = state.selected ? state.records.get(state.selected) : null;
  if (!r) return;
  const b = $("copy-json");
  try {
    await navigator.clipboard.writeText(JSON.stringify(r.value, null, 2));
    b.lastChild.textContent = "Copied";
  } catch {
    b.lastChild.textContent = "Couldn't copy";
  }
  setTimeout(() => { b.lastChild.textContent = "Copy JSON"; }, 1500);
}

function exportBrowse() {
  if (!state.browse?.rows.length) return;
  const columns = ["_id", ...state.browse.columns, "_updatedAt"];
  const flat = state.browse.rows.map(({ r, f }) => ({ ...f, _id: r.id, _updatedAt: new Date(r.updatedAt) }));
  saveCsv(toCsv(columns, flat), state.tab === "*" ? "all" : state.tab);
}

// ---------- queries ----------

const QUERY_PAGE = 100;

function setMode(mode) {
  state.mode = mode;
  for (const b of document.querySelectorAll("[data-mode]")) {
    b.classList.toggle("active", b.dataset.mode === mode);
    b.setAttribute("aria-selected", String(b.dataset.mode === mode));
  }
  $("browse-pane").hidden = mode !== "browse";
  $("query-pane").hidden = mode !== "query";
  if (mode === "query") {
    if (!$("examples").childElementCount) renderExamples();
    $("query").focus();
  }
}

/** A field name as it's typed in a query: bare when it can be, quoted otherwise. */
const fieldKey = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));

/** Example queries made from the fields of these records, so they return something. */
function renderExamples() {
  const docs = queryDocuments(state.records.values());
  const list = [];
  const g = state.group;
  const kinds = new Map();
  if (g) for (const d of docs) if (typeof d[g] === "string") kinds.set(d[g], (kinds.get(d[g]) ?? 0) + 1);
  const kind = [...kinds].sort((a, b) => b[1] - a[1])[0]?.[0];
  const inKind = kind ? docs.filter((d) => d[g] === kind) : docs;
  const match = kind ? `{ ${fieldKey(g)}: ${JSON.stringify(kind)} }` : "{}";
  const fields = Object.entries(flatten(inKind[0] ?? {})).filter(([k]) => !k.startsWith("_"));
  const amount = fields.find(([k, v]) => typeof v === "number" && !DATE_FIELD.test(k.split(".").pop()))?.[0];
  const date = fields.find(([k, v]) => typeof v === "number" && DATE_FIELD.test(k.split(".").pop()))?.[0];
  const what = kind ? `${kind} records` : "records";
  const amountName = amount ? humanize(amount) : "";
  const groupName = g && humanize(g).length > 2 ? humanize(g).toLowerCase() : "group";
  list.push([`Latest 20 ${what}`, `find(${match}).sort({ ${date ? fieldKey(date) : "_updatedAt"}: -1 }).limit(20)`]);
  if (amount) list.push([`${kind ? `${kind}: ` : "Records with "}${amountName.toLowerCase()} over 10`, `find({ ${kind ? `${fieldKey(g)}: ${JSON.stringify(kind)}, ` : ""}${fieldKey(amount)}: { $gt: 10 } })`]);
  if (g) list.push([`Records per ${groupName}`, `aggregate([\n  { $group: { _id: "$${g}", count: { $sum: 1 } } },\n  { $sort: { count: -1 } }\n])`]);
  if (amount) {
    list.push([`${amountName}: total and average`, `aggregate([\n  { $match: ${match} },\n  { $group: { _id: null, total: { $sum: "$${amount}" }, average: { $avg: "$${amount}" }, count: { $sum: 1 } } }\n])`]);
  }
  if (amount && date) {
    list.push([`${amountName} per month`, `aggregate([\n  { $match: ${match} },\n  { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$${date}" } }, total: { $sum: "$${amount}" } } },\n  { $sort: { _id: 1 } }\n])`]);
  }
  list.push(["List collections", "show collections"]);
  $("examples").replaceChildren(...list.map(([name, q]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.dataset.query = q;
    b.title = q;
    const t = document.createElement("b");
    t.textContent = name;
    const c = document.createElement("code");
    c.textContent = q.replace(/\s*\n\s*/g, " ");
    b.append(t, c);
    return b;
  }));
  markExample();
}

function markExample() {
  const text = $("query").value.trim();
  for (const b of $("examples").children) b.classList.toggle("active", b.dataset.query === text);
}

const TOKENS = /("(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?)|(\$[A-Za-z_]\w*)|(-?\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b)|([A-Za-z_]\w*)(?=\s*\()/g;

/** Colours the query: an overlay drawn under the textarea, which stays the real editor. */
export function highlight(text) {
  let out = "";
  let at = 0;
  for (const m of text.matchAll(TOKENS)) {
    out += esc(text.slice(at, m.index));
    const cls = m[1] ? "str" : m[2] ? "op" : m[3] ? "num" : "fn";
    out += `<span class="tok-${cls}">${esc(m[0])}</span>`;
    at = m.index + m[0].length;
  }
  return out + esc(text.slice(at)) + "\n";
}

function syncEditor() {
  const ta = $("query");
  const lines = ta.value.split("\n").length;
  $("query-hl").innerHTML = highlight(ta.value);
  $("gutter").textContent = Array.from({ length: lines }, (_, i) => i + 1).join("\n");
  ta.rows = Math.max(6, lines + 1);
  $("query-hl").scrollLeft = ta.scrollLeft;
  markExample();
}

function showQueryError(message) {
  state.result = null;
  $("query-error").textContent = message;
  $("query-error").hidden = false;
  $("query-table").innerHTML = "";
  $("query-summary").textContent = "";
  $("query-meta").textContent = "";
  $("query-note").textContent = "";
  $("export-csv").disabled = true;
}

function runQueryNow() {
  const started = performance.now();
  $("query-error").hidden = true;
  let result;
  try {
    result = runQuery(parseQuery($("query").value), queryDocuments(state.records.values()));
  } catch (err) {
    return showQueryError(err instanceof QueryError ? err.message : `The query failed: ${err.message}`);
  }
  const ms = Math.max(1, Math.round(performance.now() - started));
  if ("value" in result) {
    state.result = { columns: [result.label], flat: [{ [result.label]: result.value }], value: result.value, ms, shown: 1 };
  } else {
    const flat = result.rows.map((r) => (isPlain(r) ? flatten(r) : { value: r }));
    state.result = { columns: resultColumns(flat), flat, ms, shown: QUERY_PAGE };
  }
  $("query-note").textContent = result.note ?? "";
  renderResult();
}

function renderResult() {
  const res = state.result;
  if ("value" in res) {
    $("query-summary").textContent = res.columns[0];
    $("query-meta").textContent = `in ${res.ms} ms`;
    $("query-table").innerHTML = `<p class="v-big">${esc(res.value.toLocaleString())}</p>`;
  } else {
    const { flat, columns } = res;
    const { prefix, label } = headerLabels(columns, ["_id", "id", "_collection", "_updatedAt", state.group].filter(Boolean));
    $("query-summary").textContent = `${flat.length.toLocaleString()} result${flat.length === 1 ? "" : "s"}`;
    $("query-meta").innerHTML = `in ${res.ms} ms${prefix ? ` · fields shown without the <code>${esc(prefix)}</code> prefix` : ""}`;
    const shown = Math.min(res.shown, flat.length);
    const rest = flat.length - shown;
    $("query-table").innerHTML = flat.length
      ? `<table><thead><tr>${columns.map((c) => `<th title="${esc(c)}"${flat.some((f) => typeof f[c] === "number" && !isDateValue(c, f[c])) ? ` class="num"` : ""}>${esc(label(c))}</th>`).join("")}</tr></thead><tbody>${
        flat.slice(0, shown).map((f) => `<tr>${columns.map((c) => cell(c, f[c])).join("")}</tr>`).join("")
      }</tbody>${rest ? `<tfoot><tr><td colspan="${columns.length}">Showing ${shown.toLocaleString()} of ${flat.length.toLocaleString()}<button type="button" id="show-more">Show ${Math.min(rest, QUERY_PAGE).toLocaleString()} more</button></td></tr></tfoot>` : ""}</table>`
      : `<p class="empty">No results.</p>`;
    paintSwatches($("query-table"));
  }
  $("export-csv").disabled = !res.flat.length;
}

/** Saves CSV text as a file. The file isn't encrypted: it holds the decrypted data. */
function saveCsv(text, what) {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const safe = (s) => String(s).replace(/[^\w.-]+/g, "_").slice(0, 60);
  a.download = `${safe(state.app?.name ?? "data")}-${what ? `${safe(what)}-` : ""}${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Saves the whole last result, not only the rows shown. */
function exportCsv() {
  if (!state.result) return;
  saveCsv(toCsv(state.result.columns, state.result.flat));
}

/** Forgets the last result and the examples (they're made from the data). The query text stays. */
function clearQuery() {
  state.result = null;
  if (!$("query-table")) return;
  $("query-table").innerHTML = "";
  $("query-summary").textContent = "";
  $("query-meta").textContent = "";
  $("query-note").textContent = "";
  $("query-error").hidden = true;
  $("export-csv").disabled = true;
  $("examples").replaceChildren();
}

// ---------- ending ----------

/** Forgets the key and every decrypted record. */
function lock(_reason) {
  clearTimers();
  state.dataKey = null;
  state.aadPrefix = "";
  state.grant = null;
  state.records.clear();
  state.selected = null;
  state.browse = null;
  clearQuery();
  if (!$("table")) return;
  $("table").innerHTML = "";
  $("tabs").replaceChildren();
  $("summary").textContent = "";
  $("detail").hidden = true;
  $("detail-list").replaceChildren();
  $("detail-title").textContent = "";
  $("qr").innerHTML = "";
  $("session").hidden = true;
  $("modes").hidden = true;
}

async function endLink() {
  const link = state.link;
  if (!link) return;
  state.link = null;
  await fetch(`/api/apps/${state.appId}/links/${link.linkId}/end`, { method: "POST" }).catch(() => {});
}

function lockAndShow(reason) {
  lock(reason);
  void endLink();
  $("locked-text").textContent = `${reason} The key was removed from this page.`;
  show("locked");
}

// ---------- theme: the dashboard's choice, shared through this browser's storage ----------

function savedTheme() {
  try { return localStorage.getItem("heaven.theme") || "system"; } catch { return "system"; }
}

function setTheme(choice) {
  if (choice === "light" || choice === "dark") document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
  try { localStorage.setItem("heaven.theme", choice); } catch { /* applied, not saved */ }
  for (const b of document.querySelectorAll("[data-theme-choice]")) b.setAttribute("aria-pressed", String(b.dataset.themeChoice === choice));
}

// ---------- start ----------

async function start() {
  state.appId = new URLSearchParams(location.search).get("app");
  for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) {
    addEventListener(ev, () => { state.lastInput = Date.now(); }, { capture: true, passive: true });
  }
  // Closing or leaving the page ends the grant on the server too.
  addEventListener("pagehide", () => {
    if (state.link) navigator.sendBeacon(`/api/apps/${state.appId}/links/${state.link.linkId}/end`);
    lock(null);
  });
  $("new-code").addEventListener("click", () => void startLink());
  $("relink").addEventListener("click", () => void startLink());
  $("lock-now").addEventListener("click", () => lockAndShow("You locked it."));
  $("tabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-tab]");
    if (!b) return;
    state.tab = b.dataset.tab;
    state.selected = null;
    render();
  });
  $("table").addEventListener("click", (e) => {
    const tr = e.target.closest("tbody tr[data-key]");
    if (!tr) return;
    state.selected = state.selected === tr.dataset.key ? null : tr.dataset.key;
    for (const row of $("table").querySelectorAll("tr.selected")) row.classList.remove("selected");
    if (state.selected) tr.classList.add("selected");
    renderDetail();
    if (state.selected && innerWidth < 860) $("detail").scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
  $("copy-json").addEventListener("click", () => void copyJson());
  $("export-browse").addEventListener("click", () => exportBrowse());
  $("modes").addEventListener("click", (e) => {
    const b = e.target.closest("[data-mode]");
    if (b) setMode(b.dataset.mode);
  });
  $("run-query").addEventListener("click", () => runQueryNow());
  $("query").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      runQueryNow();
    }
  });
  $("query").addEventListener("input", () => syncEditor());
  $("query").addEventListener("scroll", () => { $("query-hl").scrollLeft = $("query").scrollLeft; });
  $("examples").addEventListener("click", (e) => {
    const b = e.target.closest("[data-query]");
    if (!b) return;
    $("query").value = b.dataset.query;
    syncEditor();
    runQueryNow();
  });
  $("query-table").addEventListener("click", (e) => {
    if (!e.target.closest("#show-more") || !state.result) return;
    state.result.shown += QUERY_PAGE;
    renderResult();
  });
  if (/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)) $("kbd-mod").textContent = "⌘";
  syncEditor();
  $("export-csv").addEventListener("click", () => exportCsv());
  $("search").addEventListener("input", (e) => {
    state.search = e.target.value;
    render();
  });
  setTheme(savedTheme());
  for (const b of document.querySelectorAll("[data-theme-choice]")) {
    // Picking the theme that's on goes back to following the system.
    b.addEventListener("click", () => setTheme(b.getAttribute("aria-pressed") === "true" ? "system" : b.dataset.themeChoice));
  }

  if (!state.appId || !/^[0-9a-f-]{36}$/.test(state.appId)) return problem("Open this page from an app's page in the dashboard.");
  if (!window.isSecureContext || !crypto.subtle) return problem("This page needs a secure connection (HTTPS) for its encryption.");
  try {
    const session = await api("/api/session");
    if (!session.loggedIn) return show("signed-out");
    state.app = await api(`/api/apps/${state.appId}`);
  } catch (err) {
    if (err.status !== undefined) problem(err.status === 404 ? "This app doesn't exist, or your role can't see it." : err.message);
    return;
  }
  document.title = `${state.app.name} · Encrypted data · Heaven`;
  $("app-name").textContent = state.app.name;
  $("back-name").textContent = state.app.name;
  $("back-to-app").href = `/#apps/${state.appId}`;
  await startLink();
}

if (typeof document !== "undefined" && document.getElementById("viewer")) void start();
