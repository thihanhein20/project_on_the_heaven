import assert from "node:assert/strict";
import { createCipheriv, createECDH, createHash, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { checkCode as serverCheckCode, normalizeLinkId, validPublicKey } from "../../src/links.js";
import {
  checkCode, flatten, formatValue, fromBase64, groupField, newBrowserKey, openRecord, openSealedKey, parseQuery, QueryError, queryDocuments,
  resultColumns, runQuery, toBase64, toBase64Url, toCsv,
} from "../../public/viewer/viewer.js";
import { encryptRecord, sealForBrowser } from "../link-phone.js";

// A record in the documented format, made once with Node's own AES-GCM (not WebCrypto), so the viewer is
// checked against an independent implementation: key = bytes 0..31, nonce = twelve 0x07 bytes.
const VECTOR = {
  key: Uint8Array.from({ length: 32 }, (_, i) => i),
  aadPrefix: "yutori-backup-v1:",
  id: "5F0C8A2E-1B7D-4E39-9A61-3C2D4B5E6F70",
  stored: {
    v: 1, kid: "0951314e",
    enc: "BwcHBwcHBwcHBwcHdEjAflV09ZWr8mbu9HPOqpNyuF+qlOBtm9wxiH38CDlkddNSoySV5mfcm8z1Ie0egnqLeeWNI2XynITAV9b2nCnY3BDgrAj7bu5xcKS7UeiBFWNigepmAKoJXnNRZjG647zMn5p/VroKSo4RoOLac8ATtBRALGwKnv3CtvxLqgKYTjliDO3UQ5fwgi5LtBxc",
  },
  plain: { f: { amount: 12.5, category: "C1", date: 1764892800, note: null }, id: "5F0C8A2E-1B7D-4E39-9A61-3C2D4B5E6F70", k: "moneyEntry" },
};

const importKey = (raw: Uint8Array<ArrayBuffer>) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);

describe("encrypted records", () => {
  test("the viewer opens the fixed test vector", async () => {
    assert.deepEqual(await openRecord(await importKey(VECTOR.key), VECTOR.aadPrefix, VECTOR.id, VECTOR.stored), VECTOR.plain);
  });

  test("the record's id is part of the check: a record moved to another id doesn't open", async () => {
    await assert.rejects(openRecord(await importKey(VECTOR.key), VECTOR.aadPrefix, "another-id", VECTOR.stored));
    await assert.rejects(openRecord(await importKey(VECTOR.key), "", VECTOR.id, VECTOR.stored));
  });

  test("the test helper makes the same bytes as the vector", async () => {
    const made = await encryptRecord(VECTOR.key, VECTOR.aadPrefix, VECTOR.id, VECTOR.plain, new Uint8Array(12).fill(7));
    assert.equal(made.enc, VECTOR.stored.enc);
  });
});

describe("link with phone", () => {
  test("the check number is the same on the server and in the browser", async () => {
    const { publicRaw } = await newBrowserKey();
    assert.equal(publicRaw.length, 65);
    assert.equal(await checkCode(publicRaw), serverCheckCode(publicRaw));
    assert.match(await checkCode(publicRaw), /^\d{6}$/);
    assert.ok(validPublicKey(toBase64Url(publicRaw)));
  });

  test("public keys must be points on P-256", () => {
    const bad = new Uint8Array(65).fill(1);
    bad[0] = 4;
    assert.equal(validPublicKey(toBase64(bad)), null);
    assert.equal(validPublicKey("not base64!"), null);
    assert.equal(validPublicKey(toBase64(new Uint8Array(33))), null);
  });

  test("link codes can be typed by hand", () => {
    assert.equal(normalizeLinkId("abcde-fghjk"), "ABCDEFGHJK");
    assert.equal(normalizeLinkId(" 0o1il 23456 "), "0011123456");
    assert.equal(normalizeLinkId("ABCDE"), null);
    assert.equal(normalizeLinkId("ABCDE-FGHJU"), null); // U isn't used
  });

  test("a key sealed by an independent implementation opens in the viewer", async () => {
    // The browser's key pair, made with Node so its private key can be handed to WebCrypto.
    const browser = createECDH("prime256v1");
    browser.generateKeys();
    const pub = browser.getPublicKey();
    const jwk = { kty: "EC", crv: "P-256", d: browser.getPrivateKey().toString("base64url"), x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") };
    const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);

    // The phone, step by step as documented: ECDH, HKDF-SHA256, AES-256-GCM.
    const linkId = "ABCDEFGHJK", app = "notes_app", scope = "read";
    const phone = createECDH("prime256v1");
    phone.generateKeys();
    const shared = phone.computeSecret(pub);
    const aesKey = Buffer.from(hkdfSync("sha256", shared, Buffer.from(linkId), Buffer.from("heaven-link-v1"), 32));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
    cipher.setAAD(Buffer.from(`heaven-link-v1:${linkId}:${app}:${scope}`));
    const payload = JSON.stringify({ v: 1, key: Buffer.from(VECTOR.key).toString("base64"), aadPrefix: VECTOR.aadPrefix });
    const sealed = Buffer.concat([iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()]);

    const opened = await openSealedKey({
      privateKey, linkId, app, scope, ephemeralPublicKey: phone.getPublicKey().toString("base64"), sealedKey: sealed.toString("base64"),
    });
    assert.equal(opened.aadPrefix, VECTOR.aadPrefix);
    assert.deepEqual(await openRecord(opened.dataKey, opened.aadPrefix, VECTOR.id, VECTOR.stored), VECTOR.plain);
    // Not for another link, app or scope.
    for (const other of [{ linkId: "ABCDEFGHJM" }, { app: "other_app" }, { scope: "write" }]) {
      await assert.rejects(openSealedKey({
        privateKey, linkId, app, scope, ...other, ephemeralPublicKey: phone.getPublicKey().toString("base64"), sealedKey: sealed.toString("base64"),
      }));
    }
  });

  test("seal and open round trip, with the browser's key that can't be exported", async () => {
    const browser = await newBrowserKey();
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    const sealed = await sealForBrowser({ browserPublicKey: toBase64Url(browser.publicRaw), linkId: "0123456789", app: "a_app", scope: "read", rawKey, aadPrefix: "x:" });
    const opened = await openSealedKey({ privateKey: browser.privateKey, linkId: "0123456789", app: "a_app", scope: "read", ...sealed });
    const stored = await encryptRecord(rawKey, "x:", "doc1", { hello: "world" });
    assert.deepEqual(await openRecord(opened.dataKey, opened.aadPrefix, "doc1", stored), { hello: "world" });
    await assert.rejects(crypto.subtle.exportKey("raw", opened.dataKey)); // the data key can't be read back out
    assert.deepEqual([...fromBase64(toBase64Url(rawKey))], [...rawKey]);
  });
});

describe("showing records", () => {
  test("groups by a repeating text field and flattens nested fields", () => {
    const values = [
      { f: { amount: 1 }, id: "a", k: "job" }, { f: { amount: 2 }, id: "b", k: "shift" }, { f: { amount: 3 }, id: "c", k: "shift" },
    ];
    assert.equal(groupField(values), "k");
    assert.deepEqual(flatten({ f: { a: 1, b: { c: [1, 2] } }, k: "x" }), { "f.a": 1, "f.b.c": [1, 2], k: "x" });
    assert.equal(groupField([{ id: "a" }, { id: "b" }]), null);
  });

  test("dates stored as seconds since 1970 are shown as dates, other numbers as they are", () => {
    assert.equal(formatValue("f.date", 1764892800), new Date(1764892800 * 1000).toLocaleString());
    assert.equal(formatValue("f.amount", 1764892800), "1764892800");
    assert.equal(formatValue("f.note", null), "—");
    assert.equal(formatValue("f.paid", true), "yes");
  });
});

test("the viewer page pins its script and stylesheet", () => {
  const dir = new URL("../../public/viewer/", import.meta.url);
  const html = readFileSync(new URL("index.html", dir), "utf8");
  for (const file of ["viewer.js", "viewer.css"]) {
    const hash = createHash("sha384").update(readFileSync(new URL(file, dir))).digest("base64");
    assert.ok(html.includes(`"${file}" integrity="sha384-${hash}"`), `Run npm run viewer:pin: ${file} changed (sha384-${hash})`);
  }
  assert.doesNotMatch(html, /<script(?![^>]*src=)/); // no inline scripts
  assert.doesNotMatch(html, /style="/); // no inline styles (the page's CSP blocks them)
});

describe("queries", () => {
  const records = [
    { collection: "records", id: "m1", updatedAt: "2026-12-01T00:00:00Z", value: { k: "moneyEntry", f: { amount: 12.5, category: "food", date: 1764892800, tags: ["a", "b"] } } },
    { collection: "records", id: "m2", updatedAt: "2026-12-02T00:00:00Z", value: { k: "moneyEntry", f: { amount: 40, category: "fuel", date: 1767571200 } } },
    { collection: "records", id: "m3", updatedAt: "2026-12-03T00:00:00Z", value: { k: "moneyEntry", f: { amount: 60, category: "food", date: 1767657600, note: "dinner" } } },
    { collection: "records", id: "j1", updatedAt: "2026-12-03T00:00:00Z", value: { k: "job", f: { name: "Cafe" } } },
    { collection: "settings", id: "s1", updatedAt: "2026-12-03T00:00:00Z", value: { theme: "dark" } },
    { collection: "records", id: "bad", updatedAt: "2026-12-03T00:00:00Z", value: null, error: "locked" },
  ];
  const docs = queryDocuments(records);
  const run = (q: string) => runQuery(parseQuery(q), docs) as { rows?: Record<string, unknown>[]; value?: number; note?: string };
  const ids = (q: string) => run(q).rows!.map((r) => r._id);

  test("records become documents with _id, _collection and _updatedAt; locked ones are left out", () => {
    assert.equal(docs.length, 5);
    assert.deepEqual(Object.keys(docs[0]), ["_id", "k", "f", "_collection", "_updatedAt"]);
    assert.ok(docs[0]._updatedAt instanceof Date);
  });

  test("find with filters, sort, skip, limit and a projection", () => {
    assert.deepEqual(ids(`find({ k: "moneyEntry", "f.amount": { $gt: 20 } }).sort({ "f.date": -1 })`), ["m3", "m2"]);
    assert.deepEqual(ids(`db.records.find().sort({ "f.amount": -1 }).skip(1).limit(2)`), ["m2", "m1"]);
    assert.deepEqual(run(`db.records.find({ k: "moneyEntry" }, { "f.amount": 1, _id: 0 }).limit(1)`).rows, [{ f: { amount: 12.5 } }]);
    assert.deepEqual(run(`find({ k: "job" }, { f: 0, _collection: 0, _updatedAt: 0 })`).rows, [{ _id: "j1", k: "job" }]);
    assert.deepEqual(ids(`db.getCollection("settings").find()`), ["s1"]);
    assert.deepEqual(ids(`db["records"].findOne({ "f.category": "fuel" })`), ["m2"]);
  });

  test("filter operators", () => {
    assert.deepEqual(ids(`find({ "f.category": { $in: ["fuel", "x"] } })`), ["m2"]);
    assert.deepEqual(ids(`find({ k: "moneyEntry", "f.note": { $exists: false } })`), ["m1", "m2"]);
    assert.deepEqual(ids(`find({ "f.note": null, k: /^money/ })`), ["m1", "m2"]);
    assert.deepEqual(ids(`find({ "f.tags": "b" })`), ["m1"]);
    assert.deepEqual(ids(`find({ "f.tags": { $size: 2 } })`), ["m1"]);
    assert.deepEqual(ids(`find({ $or: [{ "f.amount": { $lt: 20 } }, { "f.name": "Cafe" }] })`), ["m1", "j1"]);
    assert.deepEqual(ids(`find({ k: "moneyEntry", "f.amount": { $not: { $gt: 20 } } })`), ["m1"]);
    assert.deepEqual(ids(`find({ "f.category": { $regex: "FO", $options: "i" } })`), ["m1", "m3"]);
    assert.deepEqual(ids(`find({ $expr: { $gt: ["$f.amount", 50] } })`), ["m3"]);
    // Text and numbers don't compare, like MongoDB.
    assert.deepEqual(ids(`find({ "f.amount": { $gt: "1" } })`), []);
  });

  test("dates compare with times stored as seconds since 1970", () => {
    assert.deepEqual(ids(`find({ "f.date": { $gte: ISODate("2026-01-01") } })`), ["m2", "m3"]);
    assert.deepEqual(ids(`find({ "f.date": { $lt: new Date("2026-01-01T00:00:00Z") } })`), ["m1"]);
    assert.deepEqual(ids(`find({ _updatedAt: { $gt: ISODate("2026-12-02T12:00:00Z") } })`), ["m3", "j1", "s1"]);
  });

  test("counting and distinct", () => {
    assert.equal(run(`countDocuments({ k: "moneyEntry" })`).value, 3);
    assert.equal(run(`find({ k: "moneyEntry" }).count()`).value, 3);
    assert.equal(run(`db.settings.countDocuments()`).value, 1);
    assert.deepEqual(run(`distinct("f.category", { k: "moneyEntry" })`).rows, [{ "f.category": "food" }, { "f.category": "fuel" }]);
    assert.deepEqual(run(`show collections`).rows, [{ collection: "records", documents: 4 }, { collection: "settings", documents: 1 }]);
    assert.match(run(`db.nope.find()`).note!, /No collection named nope/);
  });

  test("aggregate: group with totals and averages, by month, unwind, count", () => {
    assert.deepEqual(run(`aggregate([
      { $match: { k: 'moneyEntry' } },
      { $group: { _id: "$f.category", total: { $sum: "$f.amount" }, average: { $avg: "$f.amount" }, n: { $sum: 1 }, most: { $max: "$f.amount" } } },
      { $sort: { total: -1 } },
    ])`).rows, [{ _id: "food", total: 72.5, average: 36.25, n: 2, most: 60 }, { _id: "fuel", total: 40, average: 40, n: 1, most: 40 }]);
    assert.deepEqual(run(`aggregate([
      { $match: { k: "moneyEntry" } },
      { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$f.date" } }, total: { $sum: "$f.amount" } } },
      { $sort: { _id: 1 } }
    ])`).rows, [{ _id: "2025-12", total: 12.5 }, { _id: "2026-01", total: 100 }]);
    // 2025-12-31T23:30:00Z is already January in Sydney.
    const late = queryDocuments([{ collection: "c", id: "x", updatedAt: "2026-01-01T00:00:00Z", value: { at: 1767223800 } }]);
    assert.deepEqual(runQuery(parseQuery(`aggregate([{ $project: { _id: 0, utc: { $month: "$at" }, local: { $month: { date: "$at", timezone: "Australia/Sydney" } } } }])`), late).rows, [{ utc: 12, local: 1 }]);
    assert.deepEqual(run(`aggregate([{ $unwind: "$f.tags" }, { $sortByCount: "$f.tags" }])`).rows, [{ _id: "a", count: 1 }, { _id: "b", count: 1 }]);
    assert.deepEqual(run(`aggregate([{ $match: { k: "moneyEntry" } }, { $count: "entries" }])`).rows, [{ entries: 3 }]);
    assert.deepEqual(run(`aggregate([{ $match: { _id: "m2" } }, { $project: { _id: 0, double: { $multiply: ["$f.amount", 2] }, label: { $concat: ["$k", ":", "$f.category"] } } }])`).rows, [{ double: 80, label: "moneyEntry:fuel" }]);
    assert.deepEqual(run(`aggregate([{ $match: { _id: "m1" } }, { $set: { "f.big": { $gt: ["$f.amount", 50] } } }, { $unset: ["f.tags", "_collection", "_updatedAt"] }])`).rows,
      [{ _id: "m1", k: "moneyEntry", f: { amount: 12.5, category: "food", date: 1764892800, big: false } }]);
  });

  test("the shell's literal syntax", () => {
    const q = parseQuery(`db.records.find({ a: 'x', "b": [1, -2.5e1, 0x10,], c: /x\\/y/i, d: ObjectId("abc"), e: NumberInt(3), f: null, g: true, }) // note`);
    const [filter] = (q as { args: Record<string, unknown>[] }).args;
    assert.deepEqual({ ...filter, c: String(filter.c) }, { a: "x", b: [1, -25, 16], c: "/x\\/y/i", d: "abc", e: 3, f: null, g: true });
    // A "__proto__" key is just a field.
    assert.ok(Object.hasOwn((parseQuery(`find({ __proto__: 1 })`) as { args: object[] }).args[0], "__proto__"));
  });

  test("mistakes get a clear message, and never run anything", () => {
    const err = (q: string, re: RegExp) => assert.throws(() => run(q), (e: Error) => e instanceof QueryError && re.test(e.message));
    err(``, /Type a query/);
    err(`find({ k: "x" )`, /Expected } \(at character 15\)/);
    err(`find({ k: moneyEntry })`, /Unknown name moneyEntry/);
    err(`db.records.drop()`, /Unknown command drop/);
    err(`db.records.deleteMany({})`, /Unknown command deleteMany/);
    err(`find({}).forEach(alert)`, /Unknown cursor method forEach/);
    err(`find({ a: function () {} })`, /Unknown name function/);
    err(`find({ $where: "1" })`, /Unsupported filter \$where/);
    err(`aggregate([{ $lookup: {} }])`, /Unsupported stage \$lookup/);
    err(`find({}, { a: 1, b: 0 })`, /can't both include and leave out/);
    err(`find({ a: { $gt: 1, b: 2 } })`, /Don't mix/);
    err(`aggregate([{ $group: { total: { $sum: 1 } } }])`, /needs an _id/);
    err(`find() extra`, /Unexpected text/);
  });

  test("results export as CSV that spreadsheets won't run as formulas", () => {
    const flat = run(`find({ k: "moneyEntry" }).limit(1)`).rows!.map((r) => flatten(r));
    const columns = resultColumns(flat);
    assert.deepEqual(columns, ["_id", "k", "f.amount", "f.category", "f.date", "f.tags", "_collection", "_updatedAt"]);
    assert.equal(toCsv(columns, flat), `_id,k,f.amount,f.category,f.date,f.tags,_collection,_updatedAt\r\nm1,moneyEntry,12.5,food,1764892800,"[""a"",""b""]",records,2026-12-01T00:00:00.000Z\r\n`);
    assert.equal(toCsv(["a"], [{ a: "=SUM(A1)" }, { a: 'x,"y"' }, { a: -5 }, { a: null }, { a: "line\nbreak" }]), `a\r\n'=SUM(A1)\r\n"x,""y"""\r\n-5\r\n\r\n"line\nbreak"\r\n`);
  });
});

test("the query examples in the docs run", () => {
  const md = readFileSync(new URL("../../docs/encrypted-data.md", import.meta.url), "utf8");
  const block = /## Query the data[\s\S]*?```js\n([\s\S]*?)```/.exec(md)![1];
  const queries = block.split(/^\/\/.*$/m).map((q) => q.trim()).filter(Boolean);
  assert.equal(queries.length, 3);
  const docs = queryDocuments([
    { collection: "records", id: "a", updatedAt: "2026-01-01T00:00:00Z", value: { kind: "expense", data: { amount: 90, category: "rent", date: 1767225600 } } },
    { collection: "records", id: "b", updatedAt: "2026-01-02T00:00:00Z", value: { kind: "expense", data: { amount: 20, category: "food", date: 1769904000 } } },
    { collection: "records", id: "c", updatedAt: "2026-01-03T00:00:00Z", value: { kind: "expense", data: { amount: 60, category: "food", date: 1769990400 } } },
  ]);
  const [find, byCategory, byMonth] = queries.map((q) => runQuery(parseQuery(q), docs).rows!);
  assert.deepEqual(find.map((d) => d._id), ["c", "a"]);
  assert.deepEqual(byCategory, [{ _id: "rent", total: 90, average: 90, count: 1 }, { _id: "food", total: 80, average: 40, count: 2 }]);
  assert.deepEqual(byMonth, [{ _id: "2026-01", total: 90 }, { _id: "2026-02", total: 80 }]);
  // The documented date comparison.
  assert.equal(runQuery(parseQuery(`countDocuments({ "data.date": { $gte: ISODate("2026-02-01") } })`), docs).value, 2);
});
